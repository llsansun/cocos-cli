const MAX_REGIONS = 4;
const MAX_FRAMEBUFFER_PIXELS = 65536;
const SOURCE = 'webgl2-default-framebuffer-region';
const byte = (value) => Number.isInteger(value) && value >= 0 && value <= 255;
const unavailable = (reason) => ({ status: 'unavailable', reason });

function framebufferRegion({ x, y, width, height }, rect, drawingWidth, drawingHeight) {
    const right = x + width;
    const bottom = y + height;
    if (x < rect.left || y < rect.top || right > rect.left + rect.width || bottom > rect.top + rect.height) return null;
    // Include exactly the framebuffer pixels whose centers fall within the
    // half-open rectangle in CSS viewport coordinates. WebGL starts at the bottom.
    const edge = (position, origin, cssSize, pixels) => Math.ceil((position - origin) / cssSize * pixels - 0.5);
    const x0 = edge(x, rect.left, rect.width, drawingWidth);
    const x1 = edge(right, rect.left, rect.width, drawingWidth);
    const y0 = edge(y, rect.top, rect.height, drawingHeight);
    const y1 = edge(bottom, rect.top, rect.height, drawingHeight);
    if (x0 < 0 || y0 < 0 || x1 > drawingWidth || y1 > drawingHeight) return null;
    return { x: x0, y: drawingHeight - y1, width: x1 - x0, height: y1 - y0 };
}

function readRegion(gl, region, framebufferPx, totalPixels) {
    const { x, y, width, height } = framebufferPx;
    const data = new Uint8Array(totalPixels * 4).fill(19);
    let readbacks = 1;
    gl.readPixels(x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
    if (gl.isContextLost()) return { ...unavailable('webgl2-context-lost'), readbacks };
    // Confirm every byte without consuming the game's GL error queue. A real
    // color may contain the sentinel, so require agreement with another read.
    if (data.includes(19)) {
        const confirmation = new Uint8Array(data.length).fill(241);
        ++readbacks;
        gl.readPixels(x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, confirmation);
        if (gl.isContextLost()) return { ...unavailable('webgl2-context-lost'), readbacks };
        if (!data.every((value, index) => value === confirmation[index])) return { ...unavailable('readback-not-confirmed'), readbacks };
    }
    let matchedPixels = 0;
    for (let offset = 0; offset < data.length; offset += 4) {
        if (region.rgba.every((value, channel) => Math.abs(value - data[offset + channel]) <= region.tolerance)) ++matchedPixels;
    }
    return {
        status: 'ok', source: SOURCE, cssPx: { x: region.x, y: region.y, width: region.width, height: region.height },
        framebufferPx, totalPixels, matchedPixels, coverage: matchedPixels / totalPixels, readbacks,
        rgba: [...region.rgba], tolerance: region.tolerance, composite: true, nodeIsolated: false,
    };
}

/** Reads a bounded set of full color regions from the current game canvas after rendering. */
export function sampleWebGL2Regions(gl, canvas, regions) {
    const results = Object.create(null);
    if (!Array.isArray(regions) || regions.length === 0) return results;
    const setUnavailable = (reason) => {
        for (const region of regions) if (typeof region?.id === 'string') results[region.id] = unavailable(reason);
        return results;
    };
    if (regions.length > MAX_REGIONS) return setUnavailable('region-count-limit');
    if (!gl || !canvas || gl.canvas !== canvas || typeof gl.readBuffer !== 'function' || typeof canvas.getBoundingClientRect !== 'function') {
        return setUnavailable('webgl2-game-canvas-unavailable');
    }

    const restore = [];
    try {
        if (gl.isContextLost()) return setUnavailable('webgl2-context-lost');
        const rect = canvas.getBoundingClientRect();
        const { drawingBufferWidth, drawingBufferHeight } = gl;
        if (![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0
            || !Number.isSafeInteger(drawingBufferWidth) || drawingBufferWidth <= 0
            || !Number.isSafeInteger(drawingBufferHeight) || drawingBufferHeight <= 0) return setUnavailable('empty-drawing-buffer');

        const valid = new Map();
        const seen = new Set();
        for (const region of regions) {
            if (typeof region?.id !== 'string') continue;
            const { id, x, y, width, height, rgba, tolerance } = region;
            if (seen.has(id)) {
                valid.delete(id);
                results[id] = unavailable('duplicate-region-id');
                continue;
            }
            seen.add(id);
            if (!id || id.length > 128 || ![x, y, width, height, x + width, y + height].every(Number.isFinite)
                || width <= 0 || height <= 0 || !Array.isArray(rgba) || rgba.length !== 4
                || ![rgba[0], rgba[1], rgba[2], rgba[3]].every(byte) || !byte(tolerance)) {
                results[id] = unavailable('invalid-region');
                continue;
            }
            const framebufferPx = framebufferRegion(region, rect, drawingBufferWidth, drawingBufferHeight);
            const totalPixels = framebufferPx && framebufferPx.width * framebufferPx.height;
            if (!framebufferPx) results[id] = unavailable('region-outside-canvas');
            else if (!totalPixels) results[id] = unavailable('empty-framebuffer-region');
            else valid.set(id, { region, framebufferPx, totalPixels });
        }
        if (!valid.size) return results;
        const setValidUnavailable = (reason) => {
            for (const id of valid.keys()) results[id] = unavailable(reason);
            return results;
        };
        const requestedPixels = [...valid.values()].reduce((sum, { totalPixels }) => sum + totalPixels, 0);
        if (requestedPixels > MAX_FRAMEBUFFER_PIXELS) return setValidUnavailable('framebuffer-region-budget-exceeded');

        const readBinding = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
        const packBuffer = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
        const pack = [[gl.PACK_ALIGNMENT, 1], [gl.PACK_ROW_LENGTH, 0], [gl.PACK_SKIP_ROWS, 0], [gl.PACK_SKIP_PIXELS, 0]]
            .map(([key, value]) => [key, value, gl.getParameter(key)]);
        if (readBinding === undefined || packBuffer === undefined || pack.some(([, , before]) => !Number.isInteger(before))) {
            return setValidUnavailable('webgl2-state-unavailable');
        }
        const override = (query, before, value, apply) => {
            if (before === value) return;
            restore.push(() => {
                apply(before);
                if (gl.getParameter(query) !== before) throw new Error('WebGL2 state restore did not take effect');
            });
            apply(value);
            if (gl.getParameter(query) !== value) throw new Error('WebGL2 state setup did not take effect');
        };
        override(gl.READ_FRAMEBUFFER_BINDING, readBinding, null, (value) => gl.bindFramebuffer(gl.READ_FRAMEBUFFER, value));
        const readBuffer = gl.getParameter(gl.READ_BUFFER);
        if (!Number.isInteger(readBuffer) || gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            return setValidUnavailable('default-framebuffer-unavailable');
        }
        override(gl.READ_BUFFER, readBuffer, gl.BACK, (value) => gl.readBuffer(value));
        override(gl.PIXEL_PACK_BUFFER_BINDING, packBuffer, null, (value) => gl.bindBuffer(gl.PIXEL_PACK_BUFFER, value));
        for (const [key, value, before] of pack) override(key, before, value, (next) => gl.pixelStorei(key, next));
        for (const [id, { region, framebufferPx, totalPixels }] of valid) {
            results[id] = readRegion(gl, region, framebufferPx, totalPixels);
            if (gl.isContextLost()) return setValidUnavailable('webgl2-context-lost');
        }
    } catch {
        setUnavailable('webgl2-region-readback-failed');
    } finally {
        let restored = true;
        for (const operation of restore.reverse()) {
            try { operation(); } catch { restored = false; }
        }
        if (!restored) setUnavailable('webgl2-state-restore-failed');
    }
    return results;
}
