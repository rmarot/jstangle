import type { NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import type { Transform } from '../ast-utils';
import type { AnalysisContext } from '../context';
import { createExtractedRequest, createResolutionContext, resolveValueSingle } from './extractRequest';
import { getTrackedVariablesMap } from './globalVariableTracking';
import type { ExtractedRequest } from './types';
import { appendExtractedRequest, normalizeTemplateVars, type RequestEmission } from './utils';

/**
 * Discovery hints for addresses that no client call was seen to use: a path kept
 * in a variable, an address assigned to a form or to the page, and links and
 * forms in HTML built as text. Always `low` confidence. The method is GET, like
 * the other fallbacks, unless a form's markup states another one.
 */
const HINT_EXTRACTORS = {
  variable: 'endpoint-variable-hint',
  navigation: 'page-navigation-hint',
  formAction: 'form-action-hint',
  html: 'html-markup-hint',
} as const;

const HINT_EXTRACTOR_NAMES: ReadonlySet<string> = new Set(Object.values(HINT_EXTRACTORS));

export function isEndpointHint(extractor: string | undefined): boolean {
  return extractor !== undefined && HINT_EXTRACTOR_NAMES.has(extractor);
}

// Non-literal operands are kept as a private marker while the text is judged, so
// a decision only ever rests on what the source spells out.
const MARKER = /\uE000(\d+)\uE001/g;
const LEADING_MARKERS = /^(?:\uE000\d+\uE001)+/;

const SERVER_EXTENSION = /\.(?:do|action|aspx?|ashx|asmx|axd|svc|php[345]?|jspx?|jsf|cfm|cfc|cgi|pl|py|rb|nsf)$/i;
// Also ordinary file names, so a bare or relative one proves nothing.
const SCRIPT_FILE_EXTENSION = /\.(?:pl|py|rb)$/i;
const ASSET_EXTENSION = /\.(?:png|jpe?g|gif|svg|ico|webp|avif|bmp|css|less|scss|m?js|map|woff2?|ttf|eot|otf|mp[34]|webm|wasm|pdf)$/i;
const PAGE_EXTENSION = /\.x?html?$/i;
const SYSTEM_PATH = /^\/(?:dev\/(?:null|zero|full|u?random|shm|fd|tty\w*|std(?:in|out|err))|(?:usr|etc|tmp|proc|opt)\/|var\/(?:log|lib|run|www|tmp|cache|folders)\/|lib\/python)/;
const API_PATH = /^\/(?:[^/]+\/)*(?:(?:api|rest|cgi-bin|v\d+)\/[a-z_]|graphql\/?$)/i;
// `/api/v1`, or `/api/v1/` before a variable, is a base and not an endpoint.
const BASE_PATH = /\/(?:api|rest|v\d+)\/?(?:\uE000\d+\uE001)?$/i;
const TWO_LITERAL_SEGMENTS = /^\/[a-z][\w.-]*\/[a-z][\w.-]*/i;
const PATH_CHARACTERS = /^[\w\-./~%;{}\uE000\uE001]+$/;
const QUERY = /^[\w.\-[\]]+=/;
const URL_NAME = /(?:url|uri|endpoint)s?\d*$/i;

/**
 * How much the place where the text was found already says:
 *  - `text`: nothing, so the text alone must look like an endpoint;
 *  - `urlName`: it is stored under a URL-like name;
 *  - `address`: the browser will use it as an address (page, link);
 *  - `form`: the browser will send a request to it.
 */
type Evidence = 'text' | 'urlName' | 'address' | 'form';

function isEndpointText(text: string, evidence: Evidence): boolean {
  const separator = text.indexOf('?');
  let path = separator === -1 ? text : text.slice(0, separator);
  const hasQuery = separator !== -1 && QUERY.test(text.slice(separator + 1));

  // Absolute addresses held in text are mostly documentation and share links.
  const origin = /^(?:https?:)?\/\/[^/]+/i.exec(path);
  if (origin) {
    if (evidence !== 'form') return false;
    path = path.slice(origin[0].length);
  }
  path = path.replace(LEADING_MARKERS, '');

  if (!PATH_CHARACTERS.test(path) || !/[a-z]/i.test(path)) return false;
  if (path.startsWith('./') || path.includes('//')) return false;
  if (ASSET_EXTENSION.test(path) || SYSTEM_PATH.test(path)) return false;

  const anchored = path.startsWith('/');
  const inContext = evidence === 'address' || evidence === 'form';

  if (SERVER_EXTENSION.test(path)) {
    if (inContext || hasQuery || anchored) return true;
    return path.includes('/') && !SCRIPT_FILE_EXTENSION.test(path);
  }
  if (inContext) return anchored || hasQuery;
  if (PAGE_EXTENSION.test(path) || BASE_PATH.test(path)) return false;
  if (API_PATH.test(path)) return true;
  if (anchored && hasQuery) return true;
  return evidence === 'urlName' && TWO_LITERAL_SEGMENTS.test(path);
}

interface FlatText {
  text: string;
  operands: t.Node[];
}

/** Flatten a string, a template or a `+` chain without resolving anything. */
function flatten(node: t.Node): FlatText | null {
  if (t.isStringLiteral(node)) return { text: node.value, operands: [] };
  if (!t.isTemplateLiteral(node) && !t.isBinaryExpression(node, { operator: '+' })) return null;

  const parts: t.Node[] = [];
  let current: t.Node = node;
  // `a + b + c` nests on the left. Iterate: generated code has very long chains.
  while (t.isBinaryExpression(current, { operator: '+' })) {
    parts.push(current.right);
    current = current.left;
  }
  parts.push(current);

  const operands: t.Node[] = [];
  let text = '';
  const addOperand = (operand: t.Node) => {
    text += `\uE000${operands.length}\uE001`;
    operands.push(operand);
  };
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (t.isStringLiteral(part)) {
      text += part.value;
    } else if (t.isTemplateLiteral(part)) {
      part.quasis.forEach((quasi, index) => {
        text += quasi.value.cooked ?? quasi.value.raw;
        if (index < part.expressions.length) addOperand(part.expressions[index]);
      });
    } else {
      addOperand(part);
    }
  }
  return { text, operands };
}

function propertyName(node: t.Node): string {
  if (t.isIdentifier(node)) return node.name;
  if (!t.isMemberExpression(node)) return '';
  if (t.isIdentifier(node.property) && !node.computed) return node.property.name;
  return t.isStringLiteral(node.property) ? node.property.value : '';
}

/** `location`, `window.location`, `parent.frames[0].location`, ... */
function isLocation(path: NodePath, node: t.Node): boolean {
  if (propertyName(node) !== 'location') return false;
  if (t.isIdentifier(node)) return !path.scope.hasBinding('location', true);
  let object: t.Node = (node as t.MemberExpression).object;
  while (t.isMemberExpression(object)) object = object.object;
  return t.isIdentifier(object) && /^(?:window|document|self|top|parent|opener|globalThis)$/.test(object.name);
}

/** `document.forms[0]`, `document.editForm`, `form`, `this.form`, ... */
function isForm(node: t.Node): boolean {
  if (/form$/i.test(propertyName(node))) return true;
  return t.isMemberExpression(node) && propertyName(node.object) === 'forms';
}

function assignmentTarget(path: NodePath<t.AssignmentExpression>): { extractor: string; evidence: Evidence } {
  const left = path.node.left;
  if (isLocation(path, left)) return { extractor: HINT_EXTRACTORS.navigation, evidence: 'address' };
  if (t.isMemberExpression(left)) {
    const name = propertyName(left);
    if (name === 'href' && isLocation(path, left.object)) {
      return { extractor: HINT_EXTRACTORS.navigation, evidence: 'address' };
    }
    if (name === 'action' && isForm(left.object)) {
      return { extractor: HINT_EXTRACTORS.formAction, evidence: 'form' };
    }
  }
  return {
    extractor: HINT_EXTRACTORS.variable,
    evidence: URL_NAME.test(propertyName(left)) ? 'urlName' : 'text',
  };
}

const HTML_TAG = /<(a|area|form)\s([^<>]*)/gi;
const HTML_ADDRESS = /(?:^|["'\s])(href|action)\s*=\s*["']?([^"'\s]*)/i;
const HTML_METHOD = /(?:^|["'\s])method\s*=\s*["']?(get|post)\b/i;

export function createEndpointHintTransform(analysisContext: AnalysisContext): Transform {
  return {
    name: 'endpointHints',
    tags: ['safe'],
    visitor() {
      const trackedVars = getTrackedVariablesMap();

      const queue = (path: NodePath, flat: FlatText, address: string, extractor: string, method = 'GET') => {
        // Leaf literals have no scope in this traversal, and nothing to resolve.
        const resolution = flat.operands.length > 0
          ? createResolutionContext(undefined, { callSiteIndex: 0 }, path)
          : undefined;
        const rendered = address.replace(MARKER, (_marker, index: string) => {
          const value = resolveValueSingle(flat.operands[Number(index)], trackedVars, resolution);
          return !value || /[\s<>"']/.test(value) ? '${X}' : value;
        });
        const separator = rendered.indexOf('?');
        queueEndpointHint(analysisContext, createExtractedRequest({
          url: separator === -1 ? rendered : rendered.slice(0, separator),
          method,
          params: separator === -1 ? '' : rendered.slice(separator + 1),
          body: '',
          headers: [],
          cookies: [],
        }), { extractor, client: 'generic', confidence: 'low', node: path.node });
      };

      const visitValue = (path: NodePath, value: t.Node, extractor: string, evidence: Evidence) => {
        const flat = flatten(value);
        if (flat && isEndpointText(flat.text, evidence)) queue(path, flat, flat.text, extractor);
      };

      const visitMarkup = (path: NodePath) => {
        const flat = flatten(path.node);
        if (!flat || !flat.text.includes('<')) return;
        for (const [, tag, attributes] of flat.text.matchAll(HTML_TAG)) {
          const isFormTag = tag.toLowerCase() === 'form';
          const attribute = HTML_ADDRESS.exec(attributes);
          if (!attribute || (attribute[1].toLowerCase() === 'action') !== isFormTag) continue;
          const address = attribute[2].replace(/&amp;/gi, '&');
          if (!isEndpointText(address, isFormTag ? 'form' : 'address')) continue;
          const method = isFormTag ? HTML_METHOD.exec(attributes)?.[1].toUpperCase() : undefined;
          queue(path, flat, address, HINT_EXTRACTORS.html, method);
        }
      };

      // A chain is read once, from its outermost `+`.
      const isInsideChain = (path: NodePath) =>
        t.isBinaryExpression(path.parent, { operator: '+' }) &&
        !(path.key === 'right' && t.isBinaryExpression(path.node));

      return {
        VariableDeclarator(path) {
          const { id, init } = path.node;
          if (!init || !t.isIdentifier(id)) return;
          visitValue(path, init, HINT_EXTRACTORS.variable, URL_NAME.test(id.name) ? 'urlName' : 'text');
        },
        AssignmentExpression(path) {
          if (path.node.operator !== '=') return;
          const { extractor, evidence } = assignmentTarget(path);
          visitValue(path, path.node.right, extractor, evidence);
        },
        StringLiteral(path) {
          if (path.node.value.includes('<') && !isInsideChain(path)) visitMarkup(path);
        },
        TemplateLiteral(path) {
          if (!isInsideChain(path)) visitMarkup(path);
        },
        BinaryExpression(path) {
          if (path.node.operator === '+' && !isInsideChain(path)) visitMarkup(path);
        },
        noScope: true,
      };
    },
  } satisfies Transform;
}

export function queueEndpointHint(
  context: AnalysisContext,
  request: ExtractedRequest,
  emission: RequestEmission,
): void {
  if (context.pendingEndpointHints.length >= context.limits.maxRequests * 4) return;
  context.pendingEndpointHints.push({ request, emission });
}

/**
 * Emit the hints once every request extractor has run. A hint is dropped when a
 * request to the same address is already known, whatever its method, so it never
 * adds a second GET record, nor takes request budget from a stronger fact.
 */
export function flushEndpointHints(context: AnalysisContext): void {
  const hints = context.pendingEndpointHints.splice(0);
  if (hints.length === 0) return;

  const known = new Set<string>();
  for (const request of context.requests) {
    const url = normalizeTemplateVars(request.url);
    known.add(url);
    known.add(`${url}?${normalizeTemplateVars(request.params)}`);
  }
  for (const { request, emission } of hints) {
    const url = normalizeTemplateVars(request.url);
    if (known.has(request.params ? `${url}?${normalizeTemplateVars(request.params)}` : url)) continue;
    const added = appendExtractedRequest(context, request, emission);
    // The limit has been reported once: do not repeat it for every hint left.
    if (!added && context.requests.length >= context.limits.maxRequests) return;
  }
}
