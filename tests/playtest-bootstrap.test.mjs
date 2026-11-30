import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
const code = (await readFile(new URL('../static/playtest/boot.mjs',import.meta.url),'utf8')).replace("import { installCocosPlaytest } from './playtest-runtime.mjs';", 'const installCocosPlaytest = globalThis.__install;');
const engine = () => ({director:{getScene:()=>({name:'RealScene'})},Director:class {},game:{},UITransform:class {},Vec3:class {}});
function run(cc, legacy, install) {
  const context = vm.createContext({fetch: async()=>({ok:true,json:async()=>({buildId:'source-hash',projectId:'project-id'})}),performance:{now:()=>0},setTimeout,document:{querySelector:()=>null},System:{import:async name=>{assert.equal(name,'cc');return cc;}},cc:legacy,__install:install});
  return vm.runInContext(`(async()=>{${code}})()`,context);
}
test('uses the complete existing System module when legacy cc omits UITransform',async()=>{const cc=engine();const legacy={...cc,UITransform:undefined};let called=0;await run(cc,legacy,(actual,options)=>{assert.equal(actual,cc);assert.equal(actual.director,legacy.director);assert.equal(options.buildId,'source-hash');called++;});assert.equal(called,1);});
test('rejects a module belonging to a different running director',async()=>{const cc=engine();await assert.rejects(run(cc,engine(),()=>assert.fail('must not install')),/directors differ/);});
test('accepts a complete legacy namespace when System cc unavailable',async()=>{const legacy=engine();let actual;await run({},legacy,(value)=>{actual=value;});assert.equal(actual,legacy);});
