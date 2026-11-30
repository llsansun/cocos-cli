import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { beginWebGL2RhiTrace } from '../static/playtest/rhi-trace.mjs';
import { beginWebGL2PointTrace } from '../static/playtest/pixel-trace.mjs';

// These are command protocol, transparency and cleanup tests. Fake GL values
// do not establish real graphics correctness; the browser pilot does that.
function context() {
    class GL {
        drawArrays(...args) { return this.command('drawArrays', args); }
        drawElements(...args) { return this.command('drawElements', args); }
        drawRangeElements(...args) { return this.command('drawRangeElements', args); }
        drawArraysInstanced(...args) { return this.command('drawArraysInstanced', args); }
        drawElementsInstanced(...args) { return this.command('drawElementsInstanced', args); }
        clear(...args) { return this.command('clear', args); }
        clearBufferfv(...args) { return this.command('clearBufferfv', args); }
        clearBufferiv(...args) { return this.command('clearBufferiv', args); }
        clearBufferuiv(...args) { return this.command('clearBufferuiv', args); }
        clearBufferfi(...args) { return this.command('clearBufferfi', args); }
        blitFramebuffer(...args) { return this.command('blitFramebuffer', args); }
        command(name, args) { this.calls.push({ name, args, receiver: this }); if (this.commandError) throw this.commandError; this.onCommand?.(); return 'native-result'; }
        bindFramebuffer(target, value) {
            this.bindCalls.push([target, value]);
            if (target === this.FRAMEBUFFER || target === this.READ_FRAMEBUFFER) this.state.set(this.READ_FRAMEBUFFER_BINDING, value);
            if (target === this.FRAMEBUFFER || target === this.DRAW_FRAMEBUFFER) this.state.set(this.DRAW_FRAMEBUFFER_BINDING, value);
            return 'bind-result';
        }
        getParameter(key) {
            if (this.throwQueries?.has(key)) throw Error('query failed');
            return key === this.READ_BUFFER ? this.readBuffers.get(this.state.get(this.READ_FRAMEBUFFER_BINDING)) : this.state.get(key);
        }
        isEnabled(key) { return this.enabled.has(key); }
        isContextLost() { return this.lost; }
        bindBuffer(target, value) { assert.equal(target, this.PIXEL_PACK_BUFFER); this.state.set(this.PIXEL_PACK_BUFFER_BINDING, value); }
        pixelStorei(key, value) { this.state.set(key, value); }
        readBuffer(value) { this.readBuffers.set(this.state.get(this.READ_FRAMEBUFFER_BINDING), value); }
        checkFramebufferStatus() { return this.FRAMEBUFFER_COMPLETE; }
        readPixels(x, y, w, h, format, type, out) { ++this.reads; out.set([34, 197, 94, 255]); }
    }
    const gl = new GL(), names = `FRAMEBUFFER READ_FRAMEBUFFER DRAW_FRAMEBUFFER DRAW_FRAMEBUFFER_BINDING READ_FRAMEBUFFER_BINDING CURRENT_PROGRAM VERTEX_ARRAY_BINDING ARRAY_BUFFER_BINDING ELEMENT_ARRAY_BUFFER_BINDING UNIFORM_BUFFER_BINDING ACTIVE_TEXTURE TEXTURE_BINDING_2D TEXTURE_BINDING_CUBE_MAP TEXTURE_BINDING_2D_ARRAY TEXTURE_BINDING_3D SAMPLER_BINDING VIEWPORT SCISSOR_TEST SCISSOR_BOX COLOR_WRITEMASK DEPTH_TEST DEPTH_FUNC DEPTH_WRITEMASK DEPTH_RANGE BLEND BLEND_SRC_RGB BLEND_DST_RGB BLEND_SRC_ALPHA BLEND_DST_ALPHA BLEND_EQUATION_RGB BLEND_EQUATION_ALPHA BLEND_COLOR STENCIL_TEST STENCIL_FUNC STENCIL_REF STENCIL_VALUE_MASK STENCIL_WRITEMASK STENCIL_FAIL STENCIL_PASS_DEPTH_FAIL STENCIL_PASS_DEPTH_PASS STENCIL_BACK_FUNC STENCIL_BACK_REF STENCIL_BACK_VALUE_MASK STENCIL_BACK_WRITEMASK STENCIL_BACK_FAIL STENCIL_BACK_PASS_DEPTH_FAIL STENCIL_BACK_PASS_DEPTH_PASS PIXEL_PACK_BUFFER PIXEL_PACK_BUFFER_BINDING PACK_ALIGNMENT PACK_ROW_LENGTH PACK_SKIP_PIXELS PACK_SKIP_ROWS READ_BUFFER BACK FRAMEBUFFER_COMPLETE RGBA UNSIGNED_BYTE`.split(' ');
    names.forEach((name, i) => { gl[name] = 100 + i; }); gl.COLOR_BUFFER_BIT = 0x4000;
    gl.state = new Map(names.map(name => [gl[name], 1])); gl.enabled = new Set([gl.BLEND, gl.STENCIL_TEST]);
    const read = {}, pack = {}, program = {}, buffer = {};
    for (const name of ['TEXTURE_BINDING_CUBE_MAP', 'TEXTURE_BINDING_2D_ARRAY', 'TEXTURE_BINDING_3D', 'SAMPLER_BINDING']) gl.state.set(gl[name], null);
    gl.state.set(gl.DRAW_FRAMEBUFFER_BINDING, null); gl.state.set(gl.READ_FRAMEBUFFER_BINDING, read);
    gl.state.set(gl.CURRENT_PROGRAM, program); gl.state.set(gl.VERTEX_ARRAY_BINDING, {});
    for (const name of ['ARRAY_BUFFER_BINDING', 'ELEMENT_ARRAY_BUFFER_BINDING', 'UNIFORM_BUFFER_BINDING']) gl.state.set(gl[name], buffer);
    gl.state.set(gl.TEXTURE_BINDING_2D, {}); gl.state.set(gl.VIEWPORT, Int32Array.from([0, 0, 200, 100]));
    gl.state.set(gl.SCISSOR_BOX, [10, 20, 30, 40]); gl.state.set(gl.COLOR_WRITEMASK, [true, false, true, true]);
    gl.state.set(gl.DEPTH_RANGE, Float32Array.from([0, 1])); gl.state.set(gl.BLEND_COLOR, [0, .25, .5, 1]);
    gl.state.set(gl.PIXEL_PACK_BUFFER_BINDING, pack); gl.state.set(gl.PACK_ALIGNMENT, 8);
    gl.state.set(gl.PACK_ROW_LENGTH, 12); gl.state.set(gl.PACK_SKIP_PIXELS, 2); gl.state.set(gl.PACK_SKIP_ROWS, 3);
    gl.readBuffers = new Map([[read, 999], [null, gl.BACK]]);
    gl.canvas = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }) };
    gl.drawingBufferWidth = 200; gl.drawingBufferHeight = 100; gl.calls = []; gl.bindCalls = []; gl.reads = 0; gl.lost = false;
    return { gl, program, buffer };
}
const begin = (h, options = {}) => beginWebGL2RhiTrace({ gl: h.gl, frameTag: { frame: 9 }, ...options });

test('retains ordered real forwarded commands, target segments and before-call state with capture-local bindings', () => {
    const h = context(), original = h.gl.drawElements, capture = begin(h);
    assert.equal(h.gl.drawElements(4, 6, 5123, 0), 'native-result');
    const fbo = {}; assert.equal(h.gl.bindFramebuffer(h.gl.DRAW_FRAMEBUFFER, fbo), 'bind-result');
    h.gl.clear(h.gl.COLOR_BUFFER_BIT); h.gl.drawArrays(4, 0, 3);
    h.gl.bindFramebuffer(h.gl.DRAW_FRAMEBUFFER, null); h.gl.blitFramebuffer(0, 0, 10, 10, 0, 0, 20, 20, h.gl.COLOR_BUFFER_BIT, 9728);
    const report = capture.finish();
    assert.equal(report.status, 'complete'); assert.equal(h.gl.drawElements, original);
    assert.deepEqual(report.commands.map(c => c.kind), ['draw', 'target', 'clear', 'draw', 'target', 'blit']);
    const framebufferId = report.commands[1].targets.draw;
    assert.match(framebufferId, /^framebuffer:/);
    assert.deepEqual(report.segments.map(s => s.drawTarget), ['default-framebuffer', framebufferId, 'default-framebuffer']);
    const state = report.commands[0].state;
    assert.equal(state.bindings.arrayBuffer, state.bindings.elementArrayBuffer);
    assert.equal(state.bindings.program, report.resources.find(r => r.kind === 'program').id);
    assert.deepEqual(state.viewport, [0, 0, 200, 100]); assert.deepEqual(state.colorMask, [true, false, true, true]);
    assert.equal(state.stencil.enabled, true); assert.equal(state.depth.enabled, false); assert.equal(state.blend.enabled, true);
    assert.equal(report.counts.draws, 2); assert.equal(report.counts.blits, 1);
    assert.equal(report.coverage.gpuReplay, false); assert.equal(report.coverage.trueRenderPasses, false);
    assert.equal(report.coverage.componentAttribution, false); assert(Object.isFrozen(state));
    assert.deepEqual(h.gl.calls[0], { name: 'drawElements', args: [4, 6, 5123, 0], receiver: h.gl });
});

test('state precedes the native call and clear array values remain bounded without retaining caller objects', () => {
    const h = context(), capture = begin(h), after = {};
    h.gl.onCommand = () => h.gl.state.set(h.gl.CURRENT_PROGRAM, after);
    h.gl.drawArrays(4, 0, 3); h.gl.onCommand = null;
    const data = Float32Array.from([1, .5, 0, 1, 100]); h.gl.clearBufferfv(1, 0, data); data[0] = 99;
    const r = capture.finish();
    assert.equal(r.commands[0].state.bindings.program, r.resources.find(v => v.kind === 'program').id);
    assert.deepEqual(r.commands[1].args[2], { kind: 'typed-values', length: 5, values: [1, .5, 0, 1], omitted: 1 });
});

test('preserves exception identity, receiver and result without coercing arguments again', () => {
    const h = context(), capture = begin(h), error = new Error('native throw');
    h.gl.commandError = error; assert.throws(() => h.gl.drawElements(4, 6, 5123, 0), value => value === error);
    h.gl.commandError = null; let coercions = 0; h.gl.drawArrays({ valueOf() { ++coercions; return 4; } }, 0, 3);
    const r = capture.finish(); assert.equal(r.commands[0].threw, true); assert.equal(r.counts.commandThrows, 1); assert.equal(coercions, 0);
    assert.equal(r.commands[1].args[0], null);
});

test('queries that fail become unavailable without changing whether the game call succeeds', () => {
    const h = context(); h.gl.throwQueries = new Set([h.gl.DEPTH_FUNC, h.gl.CURRENT_PROGRAM]); const capture = begin(h);
    assert.equal(h.gl.drawArrays(4, 0, 3), 'native-result'); const r = capture.finish();
    assert.equal(r.status, 'partial'); assert.equal(r.commands[0].state.depth.func, null);
    assert.equal(r.commands[0].state.bindings.program, 'unavailable');
    assert(r.coverage.unavailableStateQueries.includes('DEPTH_FUNC'));
});

test('limits stop retention and restore exactly at finish, retaining bounded prefix and explicit truncation', () => {
    const h = context(), original = h.gl.drawArrays, capture = begin(h, { maxCommands: 2 });
    h.gl.drawArrays(4, 0, 3); h.gl.drawArrays(4, 0, 3); h.gl.drawArrays(4, 0, 3);
    const r = capture.finish(); assert.equal(h.gl.calls.length, 3); assert.equal(h.gl.drawArrays, original);
    assert.equal(r.commands.length, 2); assert.equal(r.truncated, true); assert.equal(r.status, 'partial');
    assert.equal(r.reason, 'command-limit'); assert.equal(r.unobservedAfterStop, true);
});

test('exact command cap completes unless a further observed call is omitted; empty intervals are partial', () => {
    const h = context(), capture = begin(h, { maxCommands: 1 }); h.gl.drawArrays(4, 0, 3);
    const r = capture.finish(); assert.equal(r.status, 'complete'); assert.equal(r.truncated, false); assert.equal(r.omittedCommands, 0);
    const empty = begin(h).finish(); assert.equal(empty.status, 'partial'); assert.equal(empty.reason, 'no-commands-observed');
});

test('segment, resource and JSON budgets deny further evidence explicitly', () => {
    let h = context(), capture = begin(h, { maxSegments: 1 }); h.gl.drawArrays(4, 0, 3); h.gl.bindFramebuffer(h.gl.DRAW_FRAMEBUFFER, {});
    assert.equal(capture.finish().reason, 'segment-limit');
    h = context(); capture = begin(h, { maxResources: 1 }); h.gl.drawArrays(4, 0, 3); assert.equal(capture.finish().reason, 'resource-limit');
    h = context(); capture = begin(h, { maxJsonChars: 12288 }); for (let i = 0; i < 30; ++i) h.gl.drawArrays(4, 0, 3);
    const r = capture.finish(); assert.equal(r.reason, 'json-budget'); assert(JSON.stringify(r).length <= r.limits.maxJsonChars); assert.equal(r.truncated, true);
});

test('inherited and nonconfigurable writable methods restore their exact original descriptors', () => {
    const h = context(), native = h.gl.drawArrays;
    Object.defineProperty(h.gl, 'drawArrays', { value: native, configurable: false, writable: true, enumerable: true });
    const descriptor = Object.getOwnPropertyDescriptor(h.gl, 'drawArrays'), capture = begin(h); h.gl.drawArrays(4, 0, 3); capture.finish();
    assert.deepEqual(Object.getOwnPropertyDescriptor(h.gl, 'drawArrays'), descriptor);
    assert.equal(Object.hasOwn(h.gl, 'drawElements'), false);
});

test('hook denial unwinds all previously installed wrappers and does not execute method accessors', () => {
    const h = context(), original = h.gl.bindFramebuffer;
    Object.defineProperty(h.gl, 'drawArrays', { value: h.gl.drawArrays, writable: false, configurable: false });
    const r = begin(h).finish(); assert.equal(r.status, 'unsupported'); assert.equal(h.gl.bindFramebuffer, original); assert.equal(Object.hasOwn(h.gl, 'clear'), false);
    const another = context(); let reads = 0; Object.defineProperty(another.gl, 'drawElements', { get() { ++reads; return () => {}; } });
    assert.equal(begin(another).finish().status, 'unsupported'); assert.equal(reads, 0);
});

test('does not clobber later foreign wrappers; stale wrapper becomes inert', () => {
    const h = context(), capture = begin(h), wrapped = h.gl.drawArrays;
    const foreign = function (...args) { return wrapped.apply(this, args); }; h.gl.drawArrays = foreign;
    const r = capture.finish(); assert.equal(h.gl.drawArrays, foreign); assert(r.restorationConflicts.includes('drawArrays')); assert.equal(r.status, 'partial');
    const count = r.counts.commandsObserved; h.gl.drawArrays(4, 0, 3); assert.equal(r.counts.commandsObserved, count);
});

test('RHI-first point-second stack measures both, ignores temporary read-only FBO binds, and restores all state', () => {
    const h = context(), original = h.gl.drawArrays, state = new Map(h.gl.state), reads = new Map(h.gl.readBuffers);
    const rhi = begin(h), point = beginWebGL2PointTrace({ gl: h.gl, points: [{ id: 'p', x: 30, y: 40 }], frameTag: 9 });
    assert.equal(h.gl.drawArrays(4, 0, 3), 'native-result'); const pixels = point.finish(), commands = rhi.finish();
    assert.equal(pixels.events[0].samples[0].status, 'ok'); assert.equal(h.gl.reads, 1);
    assert.equal(commands.commands.length, 1); assert.equal(commands.commands[0].kind, 'draw');
    assert.deepEqual(commands.restorationConflicts, []); assert.deepEqual(pixels.restorationConflicts, []);
    assert.equal(h.gl.drawArrays, original); assert.deepEqual(h.gl.state, state); assert.deepEqual(h.gl.readBuffers, reads);
});

test('budget stop while point trace is outside still restores cleanly in LIFO order', () => {
    const h = context(), original = h.gl.drawArrays, rhi = begin(h, { maxCommands: 1 });
    const point = beginWebGL2PointTrace({ gl: h.gl, points: [{ id: 'p', x: 30, y: 40 }] });
    h.gl.drawArrays(4, 0, 3); h.gl.drawArrays(4, 0, 3); point.finish();
    const r = rhi.finish(); assert.equal(r.reason, 'command-limit'); assert.deepEqual(r.restorationConflicts, []); assert.equal(h.gl.drawArrays, original);
});

test('timeout and context-loss stop while point trace is outside defer restoration until owner finishes', async () => {
    const h = context(), original = h.gl.drawArrays, rhi = begin(h, { timeoutMs: 1 });
    const point = beginWebGL2PointTrace({ gl: h.gl, points: [{ id: 'p', x: 30, y: 40 }] }), outer = h.gl.drawArrays;
    await delay(10); assert.equal(h.gl.drawArrays, outer);
    h.gl.drawArrays(4, 0, 3); point.finish(); const r = rhi.finish();
    assert.equal(r.reason, 'capture-timeout'); assert.deepEqual(r.restorationConflicts, []); assert.equal(h.gl.drawArrays, original);
    const next = context(), native = next.gl.drawArrays, inner = begin(next);
    const pixels = beginWebGL2PointTrace({ gl: next.gl, points: [{ id: 'p', x: 30, y: 40 }] });
    next.gl.lost = true; next.gl.drawArrays(4, 0, 3); pixels.finish(); const lost = inner.finish();
    assert.equal(lost.reason, 'webgl2-context-lost'); assert.deepEqual(lost.restorationConflicts, []); assert.equal(next.gl.drawArrays, native);
});

test('RHI plus point trace preserve a thrown native command and restore both wrappers', () => {
    const h = context(), original = h.gl.drawElements, rhi = begin(h), point = beginWebGL2PointTrace({ gl: h.gl, points: [{ id: 'p', x: 30, y: 40 }] });
    h.gl.commandError = new Error('native'); assert.throws(() => h.gl.drawElements(4, 6, 5123, 0), v => v === h.gl.commandError);
    const p = point.finish(), r = rhi.finish(); assert.equal(p.events[0].samples[0].reason, 'command-threw'); assert.equal(r.commands[0].threw, true); assert.equal(h.gl.drawElements, original);
});

test('capture lifetime, borrowed receiver, unsupported context, timeout and JSON identity are explicit', async () => {
    const h = context(), tag = { frame: 7 }, original = h.gl.drawArrays, capture = begin(h, { frameTag: tag }); tag.frame = 99;
    assert.throws(() => begin(h), /already active/);
    const other = context(); h.gl.drawArrays.call(other.gl, 4, 0, 3); assert.equal(other.gl.calls.length, 1); assert.equal(capture.finish().commands.length, 0);
    assert.equal(capture.finish().frameTag.frame, 7); assert(Object.isFrozen(capture.finish().frameTag));
    assert.equal(begin(h).dispose().status, 'aborted');
    assert.equal(beginWebGL2RhiTrace({ gl: {} }).finish().status, 'unsupported');
    const timed = begin(h, { timeoutMs: 1 }); await delay(10); assert.equal(timed.finish().reason, 'capture-timeout'); assert.equal(h.gl.drawArrays, original);
    for (const options of [{ maxCommands: 257 }, { maxSegments: 0 }, { maxResources: 257 }, { maxJsonChars: 100 }, { timeoutMs: 0 }, { frameTag: 'x'.repeat(2049) }]) assert.throws(() => begin(h, options));
});
