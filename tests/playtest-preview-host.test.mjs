import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
const source=await readFile(new URL('../static/playtest/build.mjs',import.meta.url),'utf8');
const code=source.slice(source.indexOf('function normalizePreviewHost('),source.indexOf('\ntry {'));
const template=(await readFile(new URL('../static/build-templates/web-desktop/index.ejs',import.meta.url),'utf8')).replace(/<%[\s\S]*?%>/g,'fixture');
function normalize(html){const context=vm.createContext({provenance:{}});vm.runInContext(code,context);return{html:context.normalizePreviewHost(html),provenance:context.provenance};}
test('recognizes official desktop template and adds viewport host before engine starts',()=>{const result=normalize(template);assert.equal(result.provenance.previewHost,'canvas-only-viewport');assert.match(result.html,/<style id="cocos-playtest-viewport">/);assert.match(result.html,/position:fixed!important; inset:0!important/);assert.match(result.html,/cc_exact_fit_screen="true"/);assert.equal(result.html.slice(result.html.indexOf('<canvas'),result.html.indexOf('</canvas>')+9),template.slice(template.indexOf('<canvas'),template.indexOf('</canvas>')+9));assert.ok(result.html.indexOf('cocos-playtest-viewport')<result.html.indexOf('</head>'));});
test('preserves a custom host even when it uses the standard engine element IDs',()=>{const custom='<html><head><title>My game</title></head><body><aside>custom UI</aside><div id="GameDiv"><div id="Cocos3dGameContainer"><canvas id="GameCanvas"></canvas></div></div></body></html>';const result=normalize(custom);assert.equal(result.html,custom);assert.equal(result.provenance.previewHost,'original-page');});
