import { deepEqual, equal } from 'node:assert/strict';
import test from 'node:test';
import { sampleWebGL2Regions } from '../static/playtest/region-evidence.mjs';

function context({ width = 8, height = 6, rect = { left: 10, top: 20, width: 4, height: 3 } } = {}) {
    const canvas = { getBoundingClientRect: () => rect };
    const initial = new Map([[1, 'game-fbo'], [3, 'game-pbo'], [4, 8], [5, 16], [6, 2], [7, 3]]);
    const state = new Map(initial);
    const readBuffers = new Map([['game-fbo', 42], [null, 0]]);
    const reads = [];
    const gl = {
        canvas, drawingBufferWidth: width, drawingBufferHeight: height,
        READ_FRAMEBUFFER_BINDING: 1, READ_BUFFER: 2, PIXEL_PACK_BUFFER_BINDING: 3, PACK_ALIGNMENT: 4,
        PACK_ROW_LENGTH: 5, PACK_SKIP_ROWS: 6, PACK_SKIP_PIXELS: 7, READ_FRAMEBUFFER: 8,
        PIXEL_PACK_BUFFER: 9, FRAMEBUFFER_COMPLETE: 10, RGBA: 11, UNSIGNED_BYTE: 12, BACK: 13,
        isContextLost: () => false,
        getParameter(key) { return key === this.READ_BUFFER ? readBuffers.get(state.get(this.READ_FRAMEBUFFER_BINDING)) : state.get(key); },
        checkFramebufferStatus(key) { equal(key, this.READ_FRAMEBUFFER); return this.FRAMEBUFFER_COMPLETE; },
        bindFramebuffer(key, value) { equal(key, this.READ_FRAMEBUFFER); state.set(this.READ_FRAMEBUFFER_BINDING, value); },
        bindBuffer(key, value) { equal(key, this.PIXEL_PACK_BUFFER); state.set(this.PIXEL_PACK_BUFFER_BINDING, value); },
        readBuffer(value) { readBuffers.set(state.get(this.READ_FRAMEBUFFER_BINDING), value); },
        pixelStorei(key, value) { state.set(key, value); },
        colorAt(x) { return x < 3 ? [80, 120, 200, 251] : [80, 120, 200, 255]; },
        readPixels(x, y, w, h, format, type, out) {
            equal(this.getParameter(this.READ_FRAMEBUFFER_BINDING), null);
            equal(this.getParameter(this.READ_BUFFER), this.BACK);
            equal(this.getParameter(this.PIXEL_PACK_BUFFER_BINDING), null);
            deepEqual([4, 5, 6, 7].map((field) => this.getParameter(field)), [1, 0, 0, 0]);
            deepEqual([format, type], [this.RGBA, this.UNSIGNED_BYTE]);
            equal(out.length, w * h * 4);
            reads.push({ x, y, w, h });
            for (let row = 0; row < h; ++row) for (let column = 0; column < w; ++column) {
                out.set(this.colorAt(x + column, y + row), (row * w + column) * 4);
            }
        },
    };
    return { gl, canvas, initial, state, readBuffers, reads };
}

function region(id, options = {}) {
    return { id, x: 11, y: 20.5, width: 1, height: 1.5, rgba: [80, 120, 200, 255], tolerance: 0, ...options };
}

test('reads every framebuffer pixel of the CSS region and restores default and game state', () => {
    const { gl, canvas, initial, state, readBuffers, reads } = context();
    const result = sampleWebGL2Regions(gl, canvas, [region('finish'), region('tolerant', { tolerance: 4 })]);
    deepEqual(result.finish.framebufferPx, { x: 2, y: 2, width: 2, height: 3 });
    deepEqual([result.finish.status, result.finish.totalPixels, result.finish.matchedPixels, result.finish.coverage], ['ok', 6, 3, 0.5]);
    deepEqual([result.tolerant.totalPixels, result.tolerant.matchedPixels, result.tolerant.coverage], [6, 6, 1]);
    deepEqual(reads, [{ x: 2, y: 2, w: 2, h: 3 }, { x: 2, y: 2, w: 2, h: 3 }]);
    deepEqual(state, initial);
    deepEqual(readBuffers, new Map([['game-fbo', 42], [null, 0]]));
});

test('uses half-open pixel center inclusion and rejects crossing or pixel-empty regions', () => {
    const { gl, canvas, reads } = context();
    const result = sampleWebGL2Regions(gl, canvas, [
        region('empty', { x: 10, width: 0.24 }),
        region('one-column', { x: 10.25, width: 0.5, y: 20, height: 0.5 }),
        region('outside', { x: 13.9, width: 0.2 }),
        region('bad-data', { rgba: Array(4) }),
    ]);
    deepEqual([result.empty.reason, result.outside.reason, result['bad-data'].reason], ['empty-framebuffer-region', 'region-outside-canvas', 'invalid-region']);
    equal(result['one-column'].totalPixels, 1);
    deepEqual(reads, [{ x: 0, y: 5, w: 1, h: 1 }]);
});

test('enforces the combined budget at framebuffer resolution before calling GL', () => {
    const { gl, canvas, reads } = context({ width: 256, height: 256, rect: { left: 0, top: 0, width: 64, height: 64 } });
    const full = { x: 0, y: 0, width: 64, height: 64 };
    const regions = [region('full', full), region('extra', { x: 0, y: 0, width: 1, height: 1 })];
    const result = sampleWebGL2Regions(gl, canvas, regions);
    equal(result.full.reason, 'framebuffer-region-budget-exceeded');
    equal(result.extra.reason, 'framebuffer-region-budget-exceeded');
    equal(reads.length, 0);
    const allowed = sampleWebGL2Regions(gl, canvas, regions.slice(0, 1));
    equal(allowed.full.totalPixels, 65536);
    equal(reads.length, 1);
});

test('confirms real sentinel-colored pixels on a second read and rejects a partial write', () => {
    const { gl, canvas } = context();
    const rgba = [19, 19, 19, 241];
    gl.colorAt = () => rgba;
    const data = region('part', { rgba });
    const result = sampleWebGL2Regions(gl, canvas, [data]).part;
    equal(result.coverage, 1);
    equal(result.readbacks, 2);

    gl.readPixels = (_x, _y, _w, _h, _format, _type, out) => { out[0] = 19; };
    const failed = sampleWebGL2Regions(gl, canvas, [data]).part;
    deepEqual(failed, { status: 'unavailable', reason: 'readback-not-confirmed', readbacks: 2 });
});

test('fails closed on lost context, unsupported surface and failed GL restoration', () => {
    const { gl, canvas } = context();
    const regions = [region('front')];
    equal(sampleWebGL2Regions(gl, {}, regions).front.reason, 'webgl2-game-canvas-unavailable');
    gl.isContextLost = () => true;
    equal(sampleWebGL2Regions(gl, canvas, regions).front.reason, 'webgl2-context-lost');
    gl.isContextLost = () => false;
    const bindBuffer = gl.bindBuffer;
    gl.bindBuffer = (key, value) => { if (value === null) bindBuffer.call(gl, key, value); };
    equal(sampleWebGL2Regions(gl, canvas, regions).front.reason, 'webgl2-state-restore-failed');
});
