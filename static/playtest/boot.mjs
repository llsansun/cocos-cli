import { installCocosPlaytest } from './playtest-runtime.mjs';

const response = await fetch('./playtest.build.json', { cache: 'no-store' });
if (!response.ok) throw new Error(`Cannot read playtest build identity: HTTP ${response.status}`);
const build = await response.json();
const complete = (value) => !!(value?.director && value.Director && value.game && value.UITransform && value.Vec3);
const started = performance.now();
let cc;
while (performance.now() - started < 30000) {
    // Creator's legacy window.cc can omit modern exported classes (notably
    // UITransform). Resolve the actual application's module before considering
    // legacy globals; importing its existing module does not create an engine.
    if (typeof globalThis.System?.import === 'function') {
        try {
            const candidate = await globalThis.System.import('cc');
            if (complete(candidate)) cc = candidate;
        } catch {}
    } else if (document.querySelector('script[type="importmap"]')) {
        try {
            const candidate = await import('cc');
            if (complete(candidate)) cc = candidate;
        } catch {}
    }
    if (!cc && complete(globalThis.cc)) cc = globalThis.cc;
    if (!cc && complete(globalThis.ccm)) cc = globalThis.ccm;
    if (cc?.director?.getScene()) break;
    await new Promise((done) => setTimeout(done, 30));
}
if (!complete(cc) || !cc.director.getScene()) throw new Error('Cannot attach generic playtest probe: complete Cocos module/scene did not become ready');
if (globalThis.cc?.director && globalThis.cc.director !== cc.director) throw new Error('Cannot attach generic playtest probe: imported and running Cocos directors differ');
installCocosPlaytest(cc, { buildId: build.buildId, projectId: build.projectId });
globalThis.dispatchEvent?.(new Event('cocos-playtest-ready'));
