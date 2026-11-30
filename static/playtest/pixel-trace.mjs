// Opt-in synchronous point readback after observed WebGL2 commands. This is
// temporal framebuffer evidence, never component attribution or GPU timing.
const activeContexts = new WeakMap();
const METHODS = Object.freeze({ drawArrays: 'draw', drawElements: 'draw', drawArraysInstanced: 'draw', drawElementsInstanced: 'draw', clear: 'clear', blitFramebuffer: 'blit' });
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const limit = (value, fallback, max, name) => {
    const chosen = value ?? fallback;
    if (!Number.isInteger(chosen) || chosen < 1 || chosen > max) throw new RangeError(`${name} must be an integer from 1 to ${max}`);
    return chosen;
};
const freeze = (value) => {
    if (value && typeof value === 'object') {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
    }
    return value;
};
const sameRGBA = (a, b) => !!a && !!b && a.every((value, index) => value === b[index]);

/**
 * Begins one explicit observation interval on one real context. CSS points are
 * fixed for the interval; call finish() in the same frame's AFTER_DRAW handler.
 * Returns { finish(), dispose() }. No hooks remain after finish/limit/timeout.
 */
export function beginWebGL2PointTrace(options) {
    if (!options || typeof options !== 'object') throw new TypeError('Pixel trace options are required');
    const { gl, canvas = gl?.canvas, frameTag = null } = options;
    const maxEvents = limit(options.maxEvents, 12, 32, 'maxEvents');
    const maxCommands = limit(options.maxCommands, 128, 256, 'maxCommands');
    const timeoutMs = limit(options.timeoutMs, 2000, 5000, 'timeoutMs');
    if (!Array.isArray(options.points) || !options.points.length || options.points.length > 2) throw new RangeError('Pixel trace requires 1 or 2 CSS points');
    const ids = new Set();
    const points = options.points.map((point) => {
        if (!point || typeof point.id !== 'string' || !point.id || point.id.length > 64 || ids.has(point.id) || !finite(point.x) || !finite(point.y)) throw new TypeError('Pixel trace points require unique IDs and finite CSS x/y');
        ids.add(point.id);
        return { id: point.id, cssPx: { x: point.x, y: point.y } };
    });
    // Identity is data only. Do not retain caller-owned mutable objects.
    const tagBytes = JSON.stringify(frameTag);
    if (tagBytes === undefined || tagBytes.length > 2048) throw new RangeError('frameTag must be at most 2048 JSON characters');
    const tag = JSON.parse(tagBytes);
    const state = { active: false, events: [], commandsObserved: 0, eventsDropped: 0, readbacks: 0, restorationConflicts: [], failure: null };
    const installed = [];
    const previous = new Map();
    let report;
    let timer;
    let rect;
    let width = 0, height = 0;

    const restoreHooks = () => {
        for (const { name, wrapper, descriptor } of installed.reverse()) {
            try {
                if (gl[name] !== wrapper) { state.restorationConflicts.push(name); continue; }
                if (descriptor) Object.defineProperty(gl, name, descriptor);
                else delete gl[name];
            } catch { state.restorationConflicts.push(name); }
        }
        if (activeContexts.get(gl) === controller) activeContexts.delete(gl);
    };
    const end = (status = 'complete', reason) => {
        if (report) return report;
        state.active = false;
        clearTimeout(timer);
        restoreHooks();
        if (state.failure || state.restorationConflicts.length) status = 'partial';
        report = freeze({ schemaVersion: 1, source: 'webgl2-command-point-readback', status,
            ...(reason && { reason }), ...(state.failure && { failure: state.failure }), frameTag: tag,
            points, drawingBufferPx: { width, height }, events: state.events,
            commandsObserved: state.commandsObserved, eventsDropped: state.eventsDropped, readbacks: state.readbacks,
            limits: { maxEvents, maxCommands, timeoutMs }, restorationConflicts: state.restorationConflicts,
            coverage: { measured: 'default-framebuffer-RGBA8-at-selected-points-after-observed-command',
                methods: installed.map(({ name }) => name), synchronousReadback: true,
                componentAttribution: false, pixelOwnership: false, gpuTiming: false, glErrorsInspected: false,
                unsupported: ['WEBGL_multi_draw', 'clearBuffer*', 'other-contexts', 'unobserved-cached-method-references', 'commands-outside-requested-interval', 'framebuffer-invalidation'] } });
        return report;
    };
    const controller = Object.freeze({ finish: () => end(), dispose: () => end('aborted', 'disposed') });
    const unsupported = (reason) => { end('unsupported', reason); return controller; };
    if (!gl || typeof gl !== 'object' || !canvas || gl.canvas !== canvas || typeof canvas.getBoundingClientRect !== 'function'
        || typeof gl.readBuffer !== 'function' || typeof gl.blitFramebuffer !== 'function' || gl.READ_FRAMEBUFFER === undefined || gl.PIXEL_PACK_BUFFER === undefined) return unsupported('webgl2-game-canvas-unavailable');
    if (activeContexts.has(gl)) throw new Error('A pixel trace is already active on this WebGL2 context');
    if (gl.isContextLost()) return unsupported('webgl2-context-lost');
    rect = canvas.getBoundingClientRect();
    width = gl.drawingBufferWidth; height = gl.drawingBufferHeight;
    if (![rect.left, rect.top, rect.width, rect.height, width, height].every(finite) || rect.width <= 0 || rect.height <= 0 || width <= 0 || height <= 0) return unsupported('empty-drawing-buffer');
    rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    for (const point of points) {
        const x = Math.floor((point.cssPx.x - rect.left) / rect.width * width);
        const y = height - 1 - Math.floor((point.cssPx.y - rect.top) / rect.height * height);
        point.framebufferPx = { x, y };
        if (x < 0 || x >= width || y < 0 || y >= height) point.unavailable = 'point-outside-canvas';
    }
    if (points.every((point) => point.unavailable)) return unsupported('all-points-outside-canvas');

    function measure() {
        const unavailable = (reason) => points.map((point) => ({ id: point.id, status: 'unavailable', reason: point.unavailable ?? reason }));
        if (gl.isContextLost()) return unavailable('webgl2-context-lost');
        const current = canvas.getBoundingClientRect();
        if (width !== gl.drawingBufferWidth || height !== gl.drawingBufferHeight
            || ['left', 'top', 'width', 'height'].some((key) => rect[key] !== current[key])) return unavailable('canvas-geometry-changed');
        const restore = [];
        let result;
        try {
            const readBinding = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
            const packBuffer = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
            const pack = [[gl.PACK_ALIGNMENT, 1], [gl.PACK_ROW_LENGTH, 0], [gl.PACK_SKIP_ROWS, 0], [gl.PACK_SKIP_PIXELS, 0]]
                .map(([key, value]) => [key, value, gl.getParameter(key)]);
            if (readBinding === undefined || packBuffer === undefined || pack.some(([, , before]) => !Number.isInteger(before))) return unavailable('webgl2-state-unavailable');
            if (readBinding !== null) {
                restore.push(() => gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readBinding));
                gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
            }
            const defaultReadBuffer = gl.getParameter(gl.READ_BUFFER);
            if (defaultReadBuffer === undefined || gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return unavailable('default-framebuffer-unavailable');
            if (defaultReadBuffer !== gl.BACK) {
                restore.push(() => gl.readBuffer(defaultReadBuffer));
                gl.readBuffer(gl.BACK);
            }
            if (packBuffer !== null) {
                restore.push(() => gl.bindBuffer(gl.PIXEL_PACK_BUFFER, packBuffer));
                gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            }
            for (const [key, value, before] of pack) if (before !== value) {
                restore.push(() => gl.pixelStorei(key, before));
                gl.pixelStorei(key, value);
            }
            result = points.map((point) => {
                if (point.unavailable) return { id: point.id, status: 'unavailable', reason: point.unavailable };
                for (const sentinel of [[19, 83, 157, 241], [241, 157, 83, 19]]) {
                    const rgba = Uint8Array.from(sentinel);
                    ++state.readbacks;
                    gl.readPixels(point.framebufferPx.x, point.framebufferPx.y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
                    if (gl.isContextLost()) return { id: point.id, status: 'unavailable', reason: 'webgl2-context-lost' };
                    if (rgba.some((value, index) => value !== sentinel[index])) return { id: point.id, status: 'ok', rgba: Array.from(rgba) };
                }
                return { id: point.id, status: 'unavailable', reason: 'readback-not-confirmed' };
            });
        } catch { result = unavailable('webgl2-readback-failed'); }
        finally {
            for (const operation of restore.reverse()) {
                try { operation(); } catch { state.failure = 'webgl2-read-state-restoration-failed'; }
            }
        }
        return state.failure ? unavailable(state.failure) : result;
    }

    function record(name, kind, args, threw = false) {
        ++state.commandsObserved;
        const event = { sequence: state.commandsObserved, kind, command: name,
            args: args.slice(0, 12).map((value) => finite(value) ? value : null), sourceKind: 'observed-webgl2-command' };
        if (threw) event.samples = points.map((point) => ({ id: point.id, status: 'unavailable', reason: 'command-threw' }));
        else {
            const drawTarget = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
            event.drawTarget = drawTarget === null ? 'default-framebuffer' : drawTarget === undefined ? 'unavailable' : 'offscreen-framebuffer';
            if (drawTarget !== null) event.samples = points.map((point) => ({ id: point.id, status: 'unavailable', reason: drawTarget === undefined ? 'draw-target-unavailable' : 'offscreen-command' }));
            else if ((kind === 'clear' && !finite(args[0])) || (kind === 'blit' && !finite(args[8]))) event.samples = points.map((point) => ({ id: point.id, status: 'unavailable', reason: 'command-arguments-unavailable' }));
            else if (kind === 'clear' && !(args[0] & gl.COLOR_BUFFER_BIT)) event.samples = points.map((point) => ({ id: point.id, status: 'unavailable', reason: 'clear-without-color-buffer' }));
            else if (kind === 'blit' && !(args[8] & gl.COLOR_BUFFER_BIT)) event.samples = points.map((point) => ({ id: point.id, status: 'unavailable', reason: 'blit-without-color-buffer' }));
            else {
                event.samples = measure();
                if (kind === 'draw') event.blend = { enabled: gl.isEnabled(gl.BLEND),
                    srcRGB: gl.getParameter(gl.BLEND_SRC_RGB), dstRGB: gl.getParameter(gl.BLEND_DST_RGB),
                    srcAlpha: gl.getParameter(gl.BLEND_SRC_ALPHA), dstAlpha: gl.getParameter(gl.BLEND_DST_ALPHA) };
                for (const sample of event.samples) if (sample.status === 'ok') {
                    const before = previous.get(sample.id);
                    sample.changed = before ? !sameRGBA(before, sample.rgba) : null;
                    if (before) sample.previousRGBA = before.slice();
                    previous.set(sample.id, sample.rgba.slice());
                }
            }
        }
        state.events.push(event);
        if (state.events.length > maxEvents) { state.events.shift(); ++state.eventsDropped; }
        if (state.commandsObserved >= maxCommands) end('partial', 'command-limit');
        if (state.failure) end('partial', state.failure);
    }

    try {
        for (const [name, kind] of Object.entries(METHODS)) {
            const original = gl[name];
            if (typeof original !== 'function') throw new Error('Required WebGL2 command method unavailable');
            const descriptor = Object.getOwnPropertyDescriptor(gl, name);
            const wrapper = function (...args) {
                let result;
                try { result = Reflect.apply(original, this, args); }
                catch (error) {
                    if (state.active && this === gl) { try { record(name, kind, args, true); } catch { state.failure = 'trace-record-failed'; end('partial', state.failure); } }
                    throw error;
                }
                if (state.active && this === gl) { try { record(name, kind, args); } catch { state.failure = 'trace-record-failed'; end('partial', state.failure); } }
                return result;
            };
            Object.defineProperty(gl, name, descriptor && !descriptor.configurable ? { ...descriptor, value: wrapper }
                : { value: wrapper, configurable: true, writable: true, enumerable: descriptor?.enumerable ?? false });
            installed.push({ name, wrapper, descriptor });
        }
        state.active = true;
        activeContexts.set(gl, controller);
        timer = setTimeout(() => end('partial', 'capture-timeout'), timeoutMs);
    } catch { end('unsupported', 'command-hooks-unavailable'); }
    return controller;
}
