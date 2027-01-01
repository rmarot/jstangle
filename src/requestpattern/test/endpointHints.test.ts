import { describe, expect, test } from 'vitest';
import { jstangle, type Options } from '../../index';

async function records(code: string, options: Options = {}) {
  const result = await jstangle(code, { profile: 'endpoints', ...options });
  expect(result.diagnostics.map((diagnostic) => diagnostic.code)).not.toContain('internal_analysis_error');
  return result.extractedRequests.map((request, index) => {
    const { provenance } = result.analysisContext.requestOrigins[index];
    return {
      method: request.method,
      address: request.params ? `${request.url}?${request.params}` : request.url,
      extractor: provenance.extractor,
      confidence: provenance.confidence,
      modulePath: provenance.modulePath,
    };
  });
}

const hint = (extractor: string, address: string, method = 'GET') =>
  ({ method, address, extractor, confidence: 'low', modulePath: undefined });

describe('endpoint hints', () => {
  test.each([
    ['unused', `const cgiPath = "/cgi-bin/live/Data.py";`],
    ['passed to an unknown helper', `const cgiPath = "/cgi-bin/live/Data.py"; function go() { callServer(cgiPath, 1); }`],
  ])('path held in a constant, %s', async (_name, code) => {
    expect(await records(code)).toEqual([hint('endpoint-variable-hint', '/cgi-bin/live/Data.py')]);
  });

  test.each([
    [`var u = "/app/EnableToken.do?action=enable&" + q;`, '/app/EnableToken.do?action=enable&${q}'],
    [`var usersPath = "/api/v1/users";`, '/api/v1/users'],
    [`var loginUrl = "/account/login";`, '/account/login'],
  ])('address held in a variable: %s', async (code, address) => {
    expect(await records(code)).toEqual([hint('endpoint-variable-hint', address)]);
  });

  test.each([
    [`document.forms[0].action = "ChangeLocale.do";`, 'form-action-hint', 'ChangeLocale.do'],
    [`document.editForm.action = "/app/Save";`, 'form-action-hint', '/app/Save'],
    [`this.form.action = ctx + "/Edit.do";`, 'form-action-hint', '${ctx}/Edit.do'],
    [`location.href = "GetMenu.do?dateCheck=" + d;`, 'page-navigation-hint', 'GetMenu.do?dateCheck=${d}'],
    [`window.location = "/app/Home";`, 'page-navigation-hint', '/app/Home'],
  ])('address assigned to a form or to the page: %s', async (code, extractor, address) => {
    expect(await records(code)).toEqual([hint(extractor, address)]);
  });

  test('links and forms in HTML built as text', async () => {
    expect(await records(`
      var link = '<a href="EditMenu.do?action=delete&menuName=' + id + '">Delete</a>';
      var two = "<a href='A.do'>" + label + "</a><a href='B.do'>b</a>";
      var tpl = \`<a class="x" href="/x/Show.do?id=\${id}&amp;mode=1">\`;
      var form = '<form action="/app/Save.do" method="post"><input name="a"></form>';
    `)).toEqual([
      hint('html-markup-hint', 'EditMenu.do?action=delete&menuName=${id}'),
      hint('html-markup-hint', 'A.do'),
      hint('html-markup-hint', 'B.do'),
      hint('html-markup-hint', '/x/Show.do?id=${id}&mode=1'),
      hint('html-markup-hint', '/app/Save.do', 'POST'),
    ]);
  });

  test('path after a computed prefix', async () => {
    expect(await records(`
      function init() {
        url = (a = base(), b = moduleName, cut(a, 0, a.length - b.length - 2)) + '/svc/directoryService';
      }
    `)).toEqual([hint('endpoint-variable-hint', '${unknown}/svc/directoryService')]);
  });

  test('a known request to the same address wins over the hint', async () => {
    const found = await records(`
      const cgiPath = "/cgi-bin/live/Data.py";
      const xhr = new XMLHttpRequest();
      xhr.open("POST", cgiPath);
      xhr.send();
    `);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ method: 'POST', extractor: 'xhr', confidence: 'high' });
  });

  test('hints never take the request budget of real requests', async () => {
    const found = await records(`const a = "/api/v1/hint"; fetch("/api/v1/real");`, { limits: { maxRequests: 1 } });
    expect(found.map((record) => record.address)).toEqual(['/api/v1/real']);
  });

  test('a hint stays low when the bundle module holding it is scanned again', async () => {
    const bundle =
      '(()=>{"use strict";var e={100:(e,t,r)=>{const n=r(200);' +
      't.save=function(id){document.forms[0].action="/app/Save.do?id="+id};' +
      't.list=function(){return fetch(n.base+"/users",{method:"GET"}).then(x=>x.json())}},' +
      '200:(e,t)=>{t.base="/api/v3";t.timeout=3e4;t.headers={"X-Api":"1"}},' +
      '300:(e,t,r)=>{const n=r(200);t.posts=function(p){return fetch(n.base+"/posts?page="+p)}}},t={};' +
      'function r(n){var a=t[n];if(void 0!==a)return a.exports;var o=t[n]={exports:{}};' +
      'return e[n](o,o.exports,r),o.exports}r.n=e=>e;var n=r(100);console.log(n)})();';
    // Over the node budget, so that only the per-module scan runs.
    const found = await records(bundle, { limits: { maxAstNodes: 100 } });
    expect(found.find((record) => record.address.startsWith('/app/Save.do'))).toMatchObject({
      extractor: 'bundle-module', confidence: 'low', modulePath: expect.any(String),
    });
    expect(found.find((record) => record.address.includes('/users'))).toMatchObject({ confidence: 'medium' });
  });

  test.each([
    ['system paths', `var a = "/dev/null", b = "/usr/share/tool/run.py", c = "/tmp/run.php"; url = root + "/usr/share/data"; location.href = "/dev/null";`],
    ['MIME types', `var a = "application/json", b = "text/html"; url = "application/vnd.api+json";`],
    ['module names', `var a = "./x", b = "../lib/y", c = "lodash/fp/get", d = "src/main.py", e = "main.py";`],
    ['XML namespaces', `var ns = "http://www.w3.org/2000/svg"; nsUri = "http://www.w3.org/1999/xhtml";`],
    ['assets', `var a = "/img/logo.png", b = "/fonts/a.woff2?v=1", c = "/css/site.css?v=" + v; imageUrl = base() + "/img/logo.svg"; var h = '<a href="/img/big.jpg">x</a>';`],
    ['action names', `var a = "UI/OPEN", b = "menu.file.action", c = "submit.action"; store.action = "UI/OPEN"; form.action = "UI/OPEN"; url = "UI/OPEN";`],
    ['external links', `var a = "https://social.example/share.php?u=" + u, h = '<a href="https://docs.example/x?y=1">d</a>';`],
    ['base paths', `var a = "/api/v1", baseUrl = "/api/v1/"; var apiUrl = "/api/" + name;`],
    ['other schemes', `var h = '<a href="#">a</a><a href="javascript:go(1)">b</a><a href="mailto:a@b.example?subject=x">c</a>';`],
    ['sentences and patterns', `var a = "See /app/x.do for a=b", b = "^/api/v1/(.*)$", c = "MM/dd/yyyy";`],
    ['a local variable named location', `function f(location) { location.href = "/nope"; }`],
  ])('ignores %s', async (_name, code) => {
    expect(await records(code)).toEqual([]);
  });
});
