import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
const source = await readFile(new URL('../static/playtest/build.mjs', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('function normalizeGeneratedApplication('), source.indexOf('\ntry {'));
const fixture = JSON.parse(await readFile(new URL('./fixtures/playtest/generated-launcher.json', import.meta.url), 'utf8'));
const digest = (value) => createHash('sha256').update(value).digest('hex');
function normalize(index, application) {
    const context = vm.createContext({ provenance: {}, digest });
    vm.runInContext(code, context);
    return { application: context.normalizeGeneratedApplication(index, application), provenance: context.provenance };
}
test('disables only the known generated launcher profiler option and records byte provenance', () => {
    const result = normalize(fixture.indexSource, fixture.applicationSource);
    assert.equal(result.application, fixture.applicationSource.replace('this.showFPS = true;', 'this.showFPS = false;'));
    assert.equal(result.provenance.diagnosticOverlays.profilerStats, false);
    assert.equal(result.provenance.diagnosticOverlays.originalDebugShowFPS, true);
    assert.equal(result.provenance.diagnosticOverlays.originalSha256, digest(fixture.applicationSource));
    assert.equal(result.provenance.diagnosticOverlays.sha256, digest(result.application));
    assert.match(result.application, /debugMode: true/);
});
test('already disabled generated launchers remain byte-identical', () => {
    const application = fixture.applicationSource.replace('this.showFPS = true;', 'this.showFPS = false;');
    const result = normalize(fixture.indexSource, application);
    assert.equal(result.application, application);
    assert.equal(result.provenance.diagnosticOverlays.originalDebugShowFPS, false);
});
test('rejects a custom application instead of rewriting a similarly named field', () => {
    assert.throws(() => normalize(fixture.indexSource, 'export class Application { constructor() { this.showFPS = true; } }'), /Unsupported or ambiguous/);
});
test('rejects an absent assignment or an entry importing another application', () => {
    assert.throws(() => normalize(fixture.indexSource, fixture.applicationSource.replace('this.showFPS = true;', '')), /Unsupported or ambiguous/);
    assert.throws(() => normalize(fixture.indexSource.replace('./application.js', './my-game.js'), fixture.applicationSource), /Unsupported or ambiguous/);
});
test('rejects ambiguous assignments without touching custom logic', () => {
    assert.throws(() => normalize(fixture.indexSource, fixture.applicationSource + '\nthis.showFPS = true;'), /Unsupported or ambiguous/);
});
