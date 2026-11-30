// Explicit one-frame WebGL2 command evidence. This is a bounded observation of
// selected calls, not a GPU replay, a render-pass model, or component ownership.
const active = new WeakMap();
const METHODS = Object.freeze({ bindFramebuffer: 'target', clear: 'clear', clearBufferfv: 'clear', clearBufferiv: 'clear',
    clearBufferuiv: 'clear', clearBufferfi: 'clear', drawArrays: 'draw', drawElements: 'draw', drawRangeElements: 'draw',
    drawArraysInstanced: 'draw', drawElementsInstanced: 'draw', blitFramebuffer: 'blit' });
const REQUIRED = new Set(['bindFramebuffer', 'clear', 'drawArrays', 'drawElements', 'blitFramebuffer']);
const typedLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length').get;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const cap = (value, fallback, max, name, min = 1) => {
    value ??= fallback;
    if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${name} must be an integer in [${min}, ${max}]`);
    return value;
};
function freeze(value) {
    if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
    return value;
}
function method(object, name) {
    for (let current = object, depth = 0; current && depth < 12; current = Object.getPrototypeOf(current), ++depth) {
        const descriptor = Object.getOwnPropertyDescriptor(current, name);
        if (descriptor) return 'value' in descriptor && typeof descriptor.value === 'function' ? descriptor.value : null;
    }
    return null;
}

/** Arm RHI before point trace, then finish point trace before RHI (LIFO).
 * No GL state is changed or errors consumed. Draw state is sampled immediately
 * before forwarding the observed call. Resource IDs are local to this capture.
 * Budgets/timeouts stop retention; the owner must finish()/dispose() even on
 * failure, after any outer trace, to restore hooks in the correct order.
 */
export function beginWebGL2RhiTrace(options) {
    if (!options || typeof options !== 'object') throw new TypeError('RHI trace options are required');
    const { gl, frameTag = null } = options;
    const limits = {
        maxCommands: cap(options.maxCommands, 96, 256, 'maxCommands'),
        maxSegments: cap(options.maxSegments, 24, 64, 'maxSegments'),
        maxResources: cap(options.maxResources, 96, 256, 'maxResources'),
        maxJsonChars: cap(options.maxJsonChars, 196608, 262144, 'maxJsonChars', 12288),
        timeoutMs: cap(options.timeoutMs, 2000, 5000, 'timeoutMs'),
    };
    let tag;
    try { const bytes = JSON.stringify(frameTag); if (bytes === undefined || bytes.length > 2048) throw Error(); tag = JSON.parse(bytes); }
    catch { throw new TypeError('frameTag must be JSON data of at most 2048 characters'); }
    const commands = [], segments = [], resources = [], installed = [], conflicts = [], missingMethods = [], missingQueries = new Set();
    const ids = new WeakMap();
    const counts = { commandsObserved: 0, commandsRetained: 0, draws: 0, clears: 0, blits: 0, framebufferBinds: 0, commandThrows: 0 };
    let enabled = false, report, timer, omittedCommands = 0, truncated = false, failure, bytesUsed = 0, stoppedReason;
    let getParameter, isEnabled, isContextLost;
    const unavailable = name => { missingQueries.add(name); return null; };
    function query(name) {
        try { if (gl[name] === undefined) return unavailable(name); const result = Reflect.apply(getParameter, gl, [gl[name]]); return result === undefined ? unavailable(name) : result; }
        catch { return unavailable(name); }
    }
    function scalar(name) {
        const value = query(name);
        return value === null || finite(value) || typeof value === 'boolean' ? value : unavailable(name);
    }
    function vector(name, length) {
        const value = query(name);
        if (!value || (!Array.isArray(value) && !ArrayBuffer.isView(value))) return unavailable(name);
        const out = [];
        try {
            const size = ArrayBuffer.isView(value) ? Reflect.apply(typedLength, value, []) : Object.getOwnPropertyDescriptor(value, 'length')?.value;
            if (size !== length) return unavailable(name);
            for (let i = 0; i < length; ++i) {
                const part = Object.getOwnPropertyDescriptor(value, String(i));
                if (!part || !('value' in part) || (!finite(part.value) && typeof part.value !== 'boolean')) return unavailable(name);
                out.push(part.value);
            }
            return out;
        } catch { return unavailable(name); }
    }
    function flag(name) {
        try { if (gl[name] === undefined) return unavailable(name); const value = Reflect.apply(isEnabled, gl, [gl[name]]); return typeof value === 'boolean' ? value : unavailable(name); }
        catch { return unavailable(name); }
    }
    function resource(value, kind, defaultFramebuffer = false) {
        if (value === null) return defaultFramebuffer ? 'default-framebuffer' : null;
        if (!value || (typeof value !== 'object' && typeof value !== 'function')) return 'unavailable';
        if (ids.has(value)) return ids.get(value);
        if (resources.length >= limits.maxResources) { failure = 'resource-limit'; truncated = true; return 'unavailable'; }
        const id = `${kind}:${resources.length + 1}`, row = { id, kind };
        ids.set(value, id); resources.push(row); bytesUsed += JSON.stringify(row).length + 1;
        return id;
    }
    const binding = (name, kind) => { const value = query(name); return value === null && missingQueries.has(name) ? 'unavailable' : resource(value, kind); };
    function target(name) { const value = query(name); return missingQueries.has(name) && value === null ? 'unavailable' : resource(value, 'framebuffer', true); }
    function targets() { return { draw: target('DRAW_FRAMEBUFFER_BINDING'), read: target('READ_FRAMEBUFFER_BINDING') }; }
    function drawState() {
        const stencil = prefix => ({ func: scalar(`${prefix}FUNC`), ref: scalar(`${prefix}REF`), valueMask: scalar(`${prefix}VALUE_MASK`),
            writeMask: scalar(`${prefix}WRITEMASK`), fail: scalar(`${prefix}FAIL`), depthFail: scalar(`${prefix}PASS_DEPTH_FAIL`), depthPass: scalar(`${prefix}PASS_DEPTH_PASS`) });
        return {
            bindings: { program: binding('CURRENT_PROGRAM', 'program'), vertexArray: binding('VERTEX_ARRAY_BINDING', 'vertex-array'),
                arrayBuffer: binding('ARRAY_BUFFER_BINDING', 'buffer'), elementArrayBuffer: binding('ELEMENT_ARRAY_BUFFER_BINDING', 'buffer'),
                uniformBuffer: binding('UNIFORM_BUFFER_BINDING', 'buffer'), activeTexture: scalar('ACTIVE_TEXTURE'),
                texture2D: binding('TEXTURE_BINDING_2D', 'texture'), textureCube: binding('TEXTURE_BINDING_CUBE_MAP', 'texture'),
                texture2DArray: binding('TEXTURE_BINDING_2D_ARRAY', 'texture'), texture3D: binding('TEXTURE_BINDING_3D', 'texture'), sampler: binding('SAMPLER_BINDING', 'sampler') },
            viewport: vector('VIEWPORT', 4), scissor: { enabled: flag('SCISSOR_TEST'), box: vector('SCISSOR_BOX', 4) },
            colorMask: vector('COLOR_WRITEMASK', 4),
            depth: { enabled: flag('DEPTH_TEST'), func: scalar('DEPTH_FUNC'), writeMask: scalar('DEPTH_WRITEMASK'), range: vector('DEPTH_RANGE', 2) },
            blend: { enabled: flag('BLEND'), srcRGB: scalar('BLEND_SRC_RGB'), dstRGB: scalar('BLEND_DST_RGB'),
                srcAlpha: scalar('BLEND_SRC_ALPHA'), dstAlpha: scalar('BLEND_DST_ALPHA'), equationRGB: scalar('BLEND_EQUATION_RGB'),
                equationAlpha: scalar('BLEND_EQUATION_ALPHA'), color: vector('BLEND_COLOR', 4) },
            stencil: { enabled: flag('STENCIL_TEST'), front: stencil('STENCIL_'), back: stencil('STENCIL_BACK_') },
        };
    }
    function argsOf(name, args) {
        return args.slice(0, 12).map((value, index) => {
            if (value === null || finite(value) || typeof value === 'boolean') return value;
            if (name === 'bindFramebuffer' && index === 1) return resource(value, 'framebuffer', true);
            if (ArrayBuffer.isView(value)) try {
                const length = Reflect.apply(typedLength, value, []), values = [];
                for (let i = 0; i < Math.min(length, 4); ++i) values.push(finite(value[i]) ? value[i] : null);
                return { kind: 'typed-values', length, values, omitted: Math.max(0, length - 4) };
            } catch { return null; }
            return null; // Never repeat WebIDL argument coercion or walk project objects.
        });
    }
    function restore() {
        for (const row of installed.slice().reverse()) try {
            if (Object.getOwnPropertyDescriptor(gl, row.name)?.value !== row.wrapper) { conflicts.push(row.name); continue; }
            if (row.descriptor) Object.defineProperty(gl, row.name, row.descriptor); else delete gl[row.name];
        } catch { conflicts.push(row.name); }
        if (active.get(gl) === controller) active.delete(gl);
    }
    function end(status = 'complete', reason) {
        if (report) return report;
        reason ??= stoppedReason;
        if (status === 'complete' && counts.commandsObserved === 0) { status = 'partial'; reason ??= 'no-commands-observed'; }
        enabled = false; clearTimeout(timer); restore();
        if (status === 'complete' && (truncated || conflicts.length || missingMethods.length || missingQueries.size || failure)) status = 'partial';
        const value = { schemaVersion: 1, source: 'webgl2-observed-command-stream', status, frameTag: tag,
            ...(reason && { reason }), ...(failure && { failure }), commands, segments, resources, counts,
            limits, truncated, omittedCommands, unobservedAfterStop: !!stoppedReason, ...(stoppedReason && { stopReason: stoppedReason }), restorationConflicts: conflicts,
            coverage: { interval: 'caller-selected-frame', statePhase: 'before-forwarding-draw-call',
                methods: installed.map(row => row.name), missingMethods, unavailableStateQueries: [...missingQueries],
                targetSegments: 'consecutive-observed-draw-framebuffer-bindings-not-render-passes',
                resourceBindings: 'current-program-vao-generic-buffers-and-active-texture-unit-only',
                gpuReplay: false, gpuTiming: false, trueRenderPasses: false, componentAttribution: false, glErrorsInspected: false,
                unsupported: ['WEBGL_multi_draw', 'cached-method-references', 'other-contexts', 'read-only-framebuffer-bind-journal',
                    'resource-contents', 'all-texture-units', 'indexed-buffer-bindings', 'shader-source', 'GPU-execution', 'pixel-ownership'] } };
        if (JSON.stringify(value).length > limits.maxJsonChars) {
            value.status = 'partial'; value.reason = 'json-budget'; value.truncated = true;
            value.omittedCommands += value.commands.length; value.commands = []; value.segments = []; value.resources = [];
            value.counts.commandsRetained = 0;
        }
        report = freeze(value);
        return report;
    }
    const controller = Object.freeze({ finish: () => end(), dispose: () => end('aborted', 'disposed') });
    if (!gl || typeof gl !== 'object' || gl.DRAW_FRAMEBUFFER === undefined || gl.READ_FRAMEBUFFER === undefined
        || !(getParameter = method(gl, 'getParameter')) || !(isEnabled = method(gl, 'isEnabled'))
        || !(isContextLost = method(gl, 'isContextLost')) || !method(gl, 'blitFramebuffer')) {
        end('unsupported', 'webgl2-context-unavailable'); return controller;
    }
    if (active.has(gl)) throw new Error('An RHI trace is already active on this WebGL2 context');
    try { if (Reflect.apply(isContextLost, gl, [])) { end('unsupported', 'webgl2-context-lost'); return controller; } }
    catch { end('unsupported', 'webgl2-context-state-unavailable'); return controller; }
    // Stop observing at a budget without tearing down an inner wrapper while
    // point trace is still installed outside it. finish()/timeout restore it.
    function stop(reason) { enabled = false; truncated = true; stoppedReason ??= reason; clearTimeout(timer); }
    function record(name, kind, args, before, threw) {
        ++counts.commandsObserved; if (threw) ++counts.commandThrows;
        const key = { draw: 'draws', clear: 'clears', blit: 'blits', target: 'framebufferBinds' }[kind]; ++counts[key];
        if (commands.length >= limits.maxCommands) { ++omittedCommands; stop('command-limit'); return; }
        if (Reflect.apply(isContextLost, gl, [])) { stop('webgl2-context-lost'); return; }
        const selectedTargets = kind === 'target' ? targets() : before.targets;
        let segment = segments.at(-1);
        if (!segment || segment.drawTarget !== selectedTargets.draw) {
            if (segments.length >= limits.maxSegments) { ++omittedCommands; stop('segment-limit'); return; }
            segment = { id: segments.length + 1, drawTarget: selectedTargets.draw, firstSequence: counts.commandsObserved,
                lastSequence: counts.commandsObserved, draws: 0, clears: 0, blits: 0 };
            segments.push(segment); bytesUsed += JSON.stringify(segment).length + 1;
        }
        const row = { sequence: counts.commandsObserved, kind, command: name, args: argsOf(name, args), threw,
            segmentId: segment.id, targets: selectedTargets, ...(before?.state && { state: before.state }) };
        const size = JSON.stringify(row).length + 1;
        if (failure || bytesUsed + size > limits.maxJsonChars - 8192) {
            ++omittedCommands; stop(failure || 'json-budget'); return;
        }
        bytesUsed += size; commands.push(row); ++counts.commandsRetained; segment.lastSequence = row.sequence;
        if (kind !== 'target') ++segment[key];
    }
    try {
        for (const [name, kind] of Object.entries(METHODS)) {
            const original = method(gl, name);
            if (!original) { if (REQUIRED.has(name)) throw Error('required hook unavailable'); missingMethods.push(name); continue; }
            const descriptor = Object.getOwnPropertyDescriptor(gl, name);
            const wrapper = function (...args) {
                // Point tracing temporarily changes READ_FRAMEBUFFER for readback.
                // Read targets are still observed with every draw/clear/blit.
                const observe = enabled && this === gl && !(name === 'bindFramebuffer' && args[0] === gl.READ_FRAMEBUFFER);
                let before;
                if (observe && kind !== 'target') try { before = { targets: targets(), ...(kind === 'draw' && { state: drawState() }) }; }
                catch { failure = 'state-capture-failed'; }
                let result;
                try { result = Reflect.apply(original, this, args); }
                catch (error) {
                    if (observe) try { record(name, kind, args, before ?? { targets: { draw: 'unavailable', read: 'unavailable' } }, true); }
                    catch { failure = 'trace-record-failed'; stop(failure); }
                    throw error;
                }
                if (observe) try { record(name, kind, args, before ?? { targets: { draw: 'unavailable', read: 'unavailable' } }, false); }
                catch { failure = 'trace-record-failed'; stop(failure); }
                return result;
            };
            Object.defineProperty(gl, name, descriptor && !descriptor.configurable ? { ...descriptor, value: wrapper }
                : { value: wrapper, configurable: true, writable: true, enumerable: descriptor?.enumerable ?? false });
            installed.push({ name, wrapper, descriptor });
        }
        enabled = true; active.set(gl, controller); timer = setTimeout(() => stop('capture-timeout'), limits.timeoutMs);
    } catch { end('unsupported', 'command-hooks-unavailable'); }
    return controller;
}
