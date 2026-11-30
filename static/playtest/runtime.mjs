/**
 * Development-only Cocos Web playtest adapter. Import this browser module and
 * pass the project's real `cc` namespace. Scene discovery supplies defaults. Public
 * methods expose plain data and coordinates, never engine objects or callbacks.
 */
const LIMITS = Object.freeze({ nodes: 256, depth: 12, components: 16, regions: 16, targets: 256, events: 60 });
const FULL_CAPTURE = Object.freeze({ scene: true, samples: true, uiTrace: true });
const JSON_LIMITS = Object.freeze({ depth: 8, entries: 512, text: 2048, textTotal: 32768 });
const SAMPLE_SOURCE = 'webgl2-default-framebuffer';
const OBSERVE_TIMEOUT_MS = 5000;
const EVIDENCE_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+@[1-9][0-9]{0,5}$/;
const EVIDENCE_LIMITS = Object.freeze({ providers: 8, providerEntries: 128, providerText: 1024, providerPayloadChars: 1400, envelopeChars: 16384 });
const TARGET_KEY = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const TARGET_SCOPE = /^target:[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const ENTITY_CAPABILITY = 'cocos.scene-entity@1';
const SCOPED_LIMITS = Object.freeze({ queries: 8, fields: 32, nodes: 16384, components: 65536, payloadChars: 2048, markers: 16 });
const isTargetScope = (id) => typeof id === 'string' && id === id.trim() && TARGET_SCOPE.test(id);
const EVIDENCE_PATHS = Object.freeze({
    'cocos.scene@1': '/scene',
    'cocos.gameplay@1': '/gameplay',
    'cocos.interaction@1': '/interaction',
    'cocos.input-events@1': '/events',
    'cocos.ui-submissions@1': '/render/uiTrace',
    'cocos.webgl2-framebuffer-samples@1': '/render/samples',
    'cocos.webgl2-point-trace@1': '/render/pixelTrace',
    'cocos.webgl2-region-color@1': '/render/screenRegions',
    'cocos.webgl2-rhi-trace@1': '/render/rhiTrace',
});
const INTERNAL_COMPONENT_FIELDS = new Set(['node', '_name', '_objFlags', '_enabled', '__prefab', '_sceneGetter', '_id']);
const POINTER_TYPES = new Set(['touch-start', 'touch-end', 'touch-cancel', 'touch-move', 'mouse-down', 'mouse-up', 'mouse-move', 'mouse-wheel']);
const round = (n) => Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
const errorWithCode = (code, message) => Object.assign(new Error(message), { code });
const safeKey = (key) => !['__proto__', 'prototype', 'constructor'].includes(key);

// Reject accessors, engine class instances and cycles instead of accidentally
// invoking project code during serialization. Budgets are shared by the whole
// selected state/event value, including object keys, not reset per child.
function plainJSON(value, { referenceOf, entries = JSON_LIMITS.entries, textTotal = JSON_LIMITS.textTotal, strict = false } = {}) {
    let remaining = entries;
    let textLeft = textTotal;
    let truncated = false;
    const seen = new Set();
    const text = (s) => {
        const keep = Math.min(s.length, JSON_LIMITS.text, textLeft);
        textLeft -= keep;
        if (keep < s.length) truncated = true;
        return s.slice(0, keep);
    };
    function copy(input, depth) {
        if (remaining-- <= 0 || depth > JSON_LIMITS.depth) { truncated = true; return null; }
        if (input == null) { if (strict && input === undefined) truncated = true; return null; }
        if (typeof input === 'string') return text(input);
        if (typeof input === 'boolean') return input;
        if (typeof input === 'number') {
            if (Number.isFinite(input)) return input;
            if (strict) truncated = true;
            return null;
        }
        if (typeof input !== 'object' || seen.has(input)) { truncated = true; return null; }
        const reference = referenceOf?.(input);
        if (reference !== undefined) {
            const cost = JSON.stringify(reference).length;
            if (cost > textLeft || remaining < Object.keys(reference).length) { truncated = true; return null; }
            textLeft -= cost;
            remaining -= Object.keys(reference).length;
            return reference;
        }
        const proto = Object.getPrototypeOf(input);
        if (!Array.isArray(input) && proto !== Object.prototype && proto !== null) { truncated = true; return null; }
        seen.add(input);
        let result;
        if (Array.isArray(input)) {
            result = [];
            const length = Math.min(input.length, Math.max(0, remaining));
            if (length < input.length) truncated = true;
            for (let i = 0; i < length; i++) {
                const descriptor = Object.getOwnPropertyDescriptor(input, String(i));
                if (descriptor && !('value' in descriptor)) { truncated = true; result.push(null); }
                else result.push(copy(descriptor?.value, depth + 1));
            }
        } else {
            result = Object.create(null);
            for (const key of Object.keys(input)) {
                if (remaining <= 0 || textLeft <= 0) { truncated = true; break; }
                const descriptor = Object.getOwnPropertyDescriptor(input, key);
                if (!safeKey(key) || !descriptor || !('value' in descriptor) || key.length > JSON_LIMITS.text || (strict && key.length > textLeft)) {
                    truncated = true;
                    continue;
                }
                textLeft -= key.length;
                result[key] = copy(descriptor.value, depth + 1);
            }
        }
        seen.delete(input);
        return result;
    }
    return { value: copy(value, 0), truncated };
}

/**
 * @param {object} cc The running project's `cc` module, not a second engine copy.
 * @param {object} options Explicit camera, semantic node targets, pixel regions,
 * readState() callback and nonempty buildId. regions: {id: {node, x?, y?}} uses
 * UITransform-local anchor-relative coordinates; target() returns viewport CSS.
 * @returns {{record: Function, dispose: Function, registerEvidenceProvider: Function, registerScenario: Function}}
 */
export function installCocosPlaytest(cc, { camera, targets = new Map(), regions, readState, buildId, projectId } = {}) {
    if (!cc?.director || !cc.Director || !cc.game || !cc.UITransform || !cc.Vec3) {
        throw errorWithCode('invalid-engine', 'Pass the running Cocos cc namespace');
    }
    if (camera !== undefined && (!camera || typeof camera.worldToScreen !== 'function')) {
        throw errorWithCode('invalid-camera', 'camera must be a Cocos Camera component when supplied');
    }
    if (readState !== undefined && typeof readState !== 'function') throw errorWithCode('invalid-state-reader', 'readState must be a function');
    if (typeof buildId !== 'string' || !buildId || buildId.length > 256) {
        throw errorWithCode('invalid-build-id', 'buildId must be a nonempty string of at most 256 characters');
    }
    if (projectId !== undefined && (typeof projectId !== 'string' || projectId.length > 256)) {
        throw errorWithCode('invalid-project-id', 'projectId must be a string of at most 256 characters');
    }
    if (Object.prototype.hasOwnProperty.call(globalThis, '__cocosPlaytest')) {
        throw errorWithCode('already-installed', 'Dispose the existing Cocos playtest adapter before reinstalling');
    }
    const { director, Director, game, UITransform, Label, Button, Camera, Canvas, Graphics, Sprite, UIOpacity, Mask } = cc;
    const runId = crypto.randomUUID();
    const events = [];
    const listeners = [];
    let disposed = false;
    let pending;
    let rendered = false;
    let traceRequest;
    let pixelSession;
    let rhiSession;
    const scenarios = new Map();
    let sceneGeneration = director.getScene() ? 1 : 0;
    let sequence = 0;
    let eventsTruncated = false;
    let discovery;
    const restores = [];
    const moveFrames = new Map();
    const evidenceProviders = new Map();
    let moveEventsOmitted = 0;
    const coverageWarnings = new Set();
    const instrumentation = { nodeDispatch: 'unavailable', nodeEmit: 'unavailable', globalInput: 'unavailable', browserPointer: 'unavailable' };

    const instanceOf = (value, type) => typeof type === 'function' && value instanceof type;
    const valid = (node) => node && node.isValid !== false && typeof node.getComponent === 'function';
    const vec = (v) => v ? [round(v.x), round(v.y), round(v.z)] : null;
    const rgba = (c) => c ? [c.r, c.g, c.b, c.a] : null;
    const sourceUuid = (value) => {
        // Cocos Node/Component.uuid projects its own _id. Read descriptors so a
        // project override of uuid cannot run a custom accessor while observing.
        for (const key of ['uuid', '_id']) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (descriptor && 'value' in descriptor && typeof descriptor.value === 'string') return descriptor.value.slice(0, 256);
        }
        return null;
    };
    function typeName(value) {
        const ctor = dataProperty(value, 'constructor');
        const registered = dataProperty(dataProperty(ctor, 'prototype'), '__classname__') ?? dataProperty(ctor, '__classname__');
        const name = typeof registered === 'string' ? registered : dataProperty(ctor, 'name');
        return typeof name === 'string' ? name.slice(0, 128) : 'UnknownComponent';
    }
    function authoredTargetId(component) {
        if (!component || (typeof cc.Component === 'function' && !instanceOf(component, cc.Component))) return null;
        const descriptor = Object.getOwnPropertyDescriptor(component, 'targetId');
        const key = descriptor?.value;
        if (typeof key !== 'string' || key !== key.trim() || !TARGET_KEY.test(key) || typeName(component) !== 'CocosPlaytestTarget') return null;
        return `target:${key}`;
    }
    function authoredTargetHint(node, requireAttribution = false) {
        const components = node.components ?? [];
        const incomplete = () => {
            if (requireAttribution) coverageWarnings.add('input-authored-target-attribution-incomplete');
            return undefined;
        };
        if (components.length > SCOPED_LIMITS.components) return incomplete();
        let marker;
        for (const component of components) {
            const id = authoredTargetId(component);
            if (!id) continue;
            if (marker) return incomplete();
            marker = id;
        }
        return marker;
    }
    // The index reads identities without collecting any node/component payload.
    // A complete search is required to prove that a requested marker is unique.
    function findStableTargets(root, ids) {
        const requested = new Set(ids);
        const nodes = new Map();
        const cameras = new Set();
        const stack = [{ children: [root], offset: 0 }];
        let visitedNodes = 0;
        let visitedComponents = 0;
        while (stack.length) {
            const cursor = stack.at(-1);
            if (cursor.offset >= cursor.children.length) { stack.pop(); continue; }
            const node = cursor.children[cursor.offset++];
            if (++visitedNodes > SCOPED_LIMITS.nodes) return { reason: 'stable-target-index-limit' };
            if (!valid(node)) continue;
            for (const component of node.components ?? []) {
                if (++visitedComponents > SCOPED_LIMITS.components) return { reason: 'stable-target-index-limit' };
                const id = authoredTargetId(component);
                if (id && requested.has(id)) nodes.set(id, nodes.has(id) ? null : node);
                if (instanceOf(component, Camera)) cameras.add(component);
                if (instanceOf(component, Canvas) && component.cameraComponent) cameras.add(component.cameraComponent);
            }
            if (node.children?.length) stack.push({ children: node.children, offset: 0 });
        }
        return { nodes, cameras };
    }
    function stableTargetLookup(index, id) {
        if (index.reason) return { reason: index.reason };
        if (!index.nodes.has(id)) return { reason: 'stable-target-missing' };
        const node = index.nodes.get(id);
        return node ? { node } : { reason: 'stable-target-ambiguous' };
    }
    function stableTargetRoute(scene, id) {
        const index = findStableTargets(scene, [id]);
        const { node, reason } = stableTargetLookup(index, id);
        if (!node) return { reason };
        if (!node.activeInHierarchy) return { reason: 'stable-target-inactive' };
        const selectedCamera = cameraFor(node, index.cameras);
        if (!isScreenCamera(selectedCamera, node)) return { reason: 'stable-target-camera-unavailable' };
        const button = typeof Button === 'function' ? node.getComponent(Button) : null;
        if (button && (!button.enabledInHierarchy || !button.interactable)) return { reason: 'stable-target-not-interactable' };
        return { node, selectedCamera };
    }
    function namedEntries(source, max) {
        function* objectEntries() {
            for (const id in source ?? {}) {
                const descriptor = Object.getOwnPropertyDescriptor(source, id);
                if (descriptor) yield [id, 'value' in descriptor ? descriptor.value : undefined];
            }
        }
        const entries = [];
        let visited = 0;
        let truncated = false;
        for (const [id, value] of source instanceof Map ? source : objectEntries()) {
            if (++visited > max) { truncated = true; break; }
            if (typeof id !== 'string' || !id || id.length > 128 || !safeKey(id) || value === undefined) {
                truncated = true;
                continue;
            }
            entries.push([id, value]);
        }
        return { entries, truncated };
    }
    // Canonical paths exclude the scene name. Names are URI-escaped; only
    // duplicate sibling names receive [ordinal]. UUIDs are runtime aliases.
    function pathPart(node, siblings = node.parent?.children ?? []) {
        const name = String(node.name ?? '').slice(0, 128);
        let total = 0;
        let ordinal = 0;
        for (const other of siblings.slice(0, LIMITS.nodes)) if (other.name === node.name) { if (other === node) ordinal = total; ++total; }
        return `${encodeURIComponent(name)}${total > 1 ? `[${ordinal}]` : ''}`;
    }
    function identityOf(node) {
        if (!valid(node)) return null;
        const scene = director.getScene();
        if (node === scene) return 'path:/';
        const parts = [];
        let current = node;
        while (current && current !== scene && parts.length <= LIMITS.depth) {
            parts.unshift(pathPart(current));
            current = current.parent;
        }
        return current === scene ? `path:/${parts.join('/')}` : sourceUuid(node) ? `uuid:${sourceUuid(node)}` : null;
    }
    function scanScene(root) {
        const result = { nodes: [], registry: new Map(), aliases: Object.create(null), cameras: [], truncated: false, targetsTruncated: false, nodeIds: new Map(), componentIds: new Map() };
        const seenCameras = new Set();
        function addCamera(candidate) {
            if (candidate && !seenCameras.has(candidate) && typeof candidate.worldToScreen === 'function') {
                seenCameras.add(candidate); result.cameras.push(candidate);
            }
        }
        function scan(node, depth, namePath, indexPath) {
            if (result.nodes.length >= LIMITS.nodes) { result.truncated = true; return; }
            const id = `path:${namePath}`;
            result.nodes.push({ node, id, namePath, indexPath, depth });
            result.nodeIds.set(node, id);
            result.registry.set(id, node);
            const uuid = sourceUuid(node);
            if (uuid) { result.registry.set(`uuid:${uuid}`, node); result.aliases[`uuid:${uuid}`] = id; }
            const components = node.components ?? [];
            if (components.length > LIMITS.components) result.truncated = true;
            for (const component of components.slice(0, LIMITS.components)) {
                if (instanceOf(component, Camera)) addCamera(component);
                if (instanceOf(component, Canvas)) addCamera(component.cameraComponent);
            }
            const children = node.children ?? [];
            if (depth === LIMITS.depth) { result.truncated ||= children.length > 0; return; }
            for (let i = 0; i < children.length; i++) {
                scan(children[i], depth + 1, `${namePath === '/' ? '' : namePath}/${pathPart(children[i], children)}`, `${indexPath === '/' ? '' : indexPath}/${i}`);
                if (result.nodes.length >= LIMITS.nodes) { result.truncated ||= i + 1 < children.length; break; }
            }
        }
        scan(root, 0, '/', '/');
        if (camera) addCamera(camera);
        const explicit = namedEntries(targets, LIMITS.targets);
        result.targetsTruncated = explicit.truncated;
        for (const [id, node] of explicit.entries) {
            if (result.registry.has(id) && result.registry.get(id) !== node) { coverageWarnings.add('explicit-target-id-collision'); continue; }
            result.registry.set(id, node);
        }
        return result;
    }
    function isScreenCamera(candidate, node) {
        const raw = candidate?.camera;
        const window = raw?.window;
        return !!candidate && candidate.enabledInHierarchy !== false && raw?.enabled !== false && !candidate.targetTexture
            && !!window?.swapchain && !!window.cameras?.includes(raw)
            && (!node || !Number.isFinite(candidate.visibility) || !!(candidate.visibility & node.layer));
    }
    function cameraFor(node, stableCameras) {
        if (camera) return camera;
        if (typeof Canvas === 'function') {
            let ancestor = node;
            const maxDepth = stableCameras ? SCOPED_LIMITS.nodes : LIMITS.depth;
            for (let n = 0; ancestor && n <= maxDepth; ++n, ancestor = ancestor.parent) {
                const candidate = ancestor.getComponent?.(Canvas)?.cameraComponent;
                if (isScreenCamera(candidate, node)) return candidate;
            }
        }
        const candidates = stableCameras ? [...stableCameras] : discovery?.cameras;
        return candidates?.filter((candidate) => isScreenCamera(candidate, node))
            .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0] ?? null;
    }
    function project(world, selectedCamera) {
        const window = selectedCamera?.camera?.window;
        const surface = game.canvas;
        if (!window?.width || !window.height || !surface?.getBoundingClientRect) return null;
        const rect = surface.getBoundingClientRect();
        const p = selectedCamera.worldToScreen(world);
        if (!rect.width || !rect.height || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
        return { x: round(rect.left + p.x / window.width * rect.width), y: round(rect.top + (1 - p.y / window.height) * rect.height) };
    }
    function point(node, x = 0, y = 0, selectedCamera) {
        if (!valid(node) || !Number.isFinite(x) || !Number.isFinite(y)) return null;
        const tr = node.getComponent(UITransform);
        return tr ? project(tr.convertToWorldSpaceAR(new cc.Vec3(x, y, 0)), selectedCamera ?? cameraFor(node)) : null;
    }
    function quadFor(node, tr, camera) {
        const x = -tr.anchorX * tr.width, y = -tr.anchorY * tr.height;
        const corners = [[x, y], [x + tr.width, y], [x + tr.width, y + tr.height], [x, y + tr.height]];
        const quad = corners.map(([x, y]) => project(tr.convertToWorldSpaceAR(new cc.Vec3(x, y, 0)), camera));
        return quad.every(Boolean) ? quad : null;
    }
    function boundsOf(points) {
        return { left: Math.min(...points.map(({ x }) => x)), top: Math.min(...points.map(({ y }) => y)),
            right: Math.max(...points.map(({ x }) => x)), bottom: Math.max(...points.map(({ y }) => y)) };
    }
    function areaOf(points) {
        if (points.length < 3) return 0;
        const origin = points[0];
        let twiceArea = 0;
        for (let i = 1; i + 1 < points.length; ++i) {
            const a = points[i], b = points[i + 1];
            twiceArea += (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
        }
        return Math.abs(twiceArea) / 2;
    }
    function clipEdge(points, axis, edge, lowerBound) {
        const clipped = [];
        const inside = (point) => lowerBound ? point[axis] >= edge : point[axis] <= edge;
        let prev = points.at(-1);
        for (const next of points) {
            const fromInside = inside(prev), toInside = inside(next);
            if (fromInside !== toInside) {
                const t = (edge - prev[axis]) / (next[axis] - prev[axis]);
                const other = axis === 'x' ? 'y' : 'x';
                clipped.push({ [axis]: edge, [other]: prev[other] + t * (next[other] - prev[other]) });
            }
            if (toInside) clipped.push(next);
            prev = next;
        }
        return clipped;
    }
    function viewportClip(quad, camera) {
        const unavailable = (reason) => ({ status: 'unavailable', reason, bounds: null, coverage: null });
        if (!quad || !isScreenCamera(camera)) return unavailable('screen-projection-unavailable');
        if (Camera?.ProjectionType?.ORTHO === undefined || camera.projection !== Camera.ProjectionType.ORTHO) {
            return unavailable('orthographic-projection-required');
        }
        const projectedArea = areaOf(quad);
        if (!projectedArea || !Number.isFinite(projectedArea)) return unavailable('degenerate-projection');
        const canvas = game.canvas?.getBoundingClientRect?.();
        const width = globalThis.innerWidth, height = globalThis.innerHeight;
        if (!canvas || ![canvas.left, canvas.top, canvas.width, canvas.height, width, height].every(Number.isFinite)
            || width <= 0 || height <= 0 || canvas.width <= 0 || canvas.height <= 0) return unavailable('viewport-unavailable');
        const left = Math.max(0, canvas.left), top = Math.max(0, canvas.top);
        const right = Math.min(width, canvas.left + canvas.width), bottom = Math.min(height, canvas.top + canvas.height);
        if (left >= right || top >= bottom) return { status: 'outside', bounds: null, coverage: 0 };
        if (quad.every(({ x, y }) => x >= left && x <= right && y >= top && y <= bottom)) {
            return { status: 'inside', bounds: boundsOf(quad), coverage: 1 };
        }
        let clipped = clipEdge(quad, 'x', left, true);
        clipped = clipEdge(clipped, 'x', right, false);
        clipped = clipEdge(clipped, 'y', top, true);
        clipped = clipEdge(clipped, 'y', bottom, false);
        const within = areaOf(clipped);
        if (!within) return { status: 'outside', bounds: null, coverage: 0 };
        const bounds = Object.fromEntries(Object.entries(boundsOf(clipped)).map(([key, value]) => [key, round(value)]));
        return { status: 'partial', bounds, coverage: Math.min(1, within / projectedArea) };
    }
    function masksFor(node, includeSelf = false) {
        const masks = [];
        if (typeof Mask !== 'function') return masks;
        for (let parent = includeSelf ? node : node.parent; parent; parent = parent.parent) {
            const mask = parent.getComponent(Mask);
            if (mask?.enabledInHierarchy) masks.push(mask);
        }
        return masks;
    }
    function maskShape(mask) {
        const read = Mask?.prototype?.getHitTestShape;
        return typeof read === 'function' ? Reflect.apply(read, mask, []) : null;
    }
    function screenGeometry(node, quad, camera) {
        const maskAncestors = typeof Mask === 'function' ? masksFor(node).map(({ node }) => identityOf(node)) : null;
        return { quadCss: quad, viewportClip: viewportClip(quad, camera), maskAncestors };
    }
    function maskPointChecks(node, coords, camera) {
        const unavailable = (reason) => ({ status: 'unavailable', reason });
        if (typeof Mask !== 'function') return unavailable('mask-module-unavailable');
        const masks = masksFor(node, true);
        if (!masks.length) return { status: 'available', masks: [] };
        const raw = camera?.camera;
        const window = raw?.window;
        const canvas = game.canvas?.getBoundingClientRect?.();
        if (!canvas?.width || !canvas.height || !window?.width || !window.height || typeof raw?.screenToWorld !== 'function'
            || typeof cc.Vec2 !== 'function') return unavailable('camera-point-conversion-unavailable');
        const screen = new cc.Vec3((coords.x - canvas.left) / canvas.width * window.width,
            (1 - (coords.y - canvas.top) / canvas.height) * window.height, 0);
        // Match UITransform.hitTest's screen-to-world convention for this camera.
        raw.screenToWorld(screen, screen);
        const world = new cc.Vec2(screen.x, screen.y);
        if (!Number.isFinite(world.x) || !Number.isFinite(world.y)) return unavailable('camera-point-conversion-invalid');
        return { status: 'available', space: 'selected-camera-world-xy', masks: masks.map((mask) => {
            const shape = maskShape(mask);
            return { nodeId: identityOf(mask.node), shape: shape?.kind ?? null,
                engineInputHit: Reflect.apply(Mask.prototype.isHit, mask, [world]),
                stencilCoverage: shape?.kind === 'rect-fallback' ? 'unavailable' : 'not-measured' };
        }) };
    }
    function dataProperty(value, name) {
        for (let owner = value, depth = 0; owner && depth < 10; owner = Object.getPrototypeOf(owner), ++depth) {
            const property = Object.getOwnPropertyDescriptor(owner, name);
            if (property) return 'value' in property ? property.value : undefined;
        }
        return undefined;
    }
    function customFields(component) {
        const fields = Object.create(null), omitted = [];
        const ctor = dataProperty(component, 'constructor');
        const metadata = dataProperty(ctor, '__values__');
        const serializedFields = Array.isArray(metadata) ? metadata.slice(0, 64).filter((name) => typeof name === 'string' && !INTERNAL_COMPONENT_FIELDS.has(name)) : [];
        let count = 0;
        const names = new Set([...serializedFields, ...Object.keys(component)]);
        for (const key of names) {
            if (INTERNAL_COMPONENT_FIELDS.has(key)) continue;
            if (++count > 64) { omitted.push('field-budget'); break; }
            const descriptor = Object.getOwnPropertyDescriptor(component, key);
            if (!safeKey(key) || key.length > 128 || !descriptor || !('value' in descriptor) || typeof descriptor.value === 'function') {
                omitted.push(key.slice(0, 128)); continue;
            }
            fields[key] = descriptor.value;
        }
        return { fields, serializedFields, omittedFields: omitted, metadata: Array.isArray(metadata) ? 'cocos-constructor-values' : 'unavailable' };
    }
    function componentFields(c) {
        if (instanceOf(c, UITransform)) return { width: c.width, height: c.height, anchor: [c.anchorX, c.anchorY] };
        if (instanceOf(c, Button)) return { interactable: c.interactable, transition: c.transition ?? null, normalColor: rgba(c.normalColor), hoverColor: rgba(c.hoverColor), pressedColor: rgba(c.pressedColor) };
        if (instanceOf(c, Sprite)) return { color: rgba(c.color), spriteFrameUuid: c.spriteFrame?.uuid ?? null, material: c.getSharedMaterial(0)?.effectName ?? null };
        if (instanceOf(c, UIOpacity)) return { opacity: c.opacity };
        if (instanceOf(c, Mask)) return { maskType: c.type, inverted: c.inverted, radius: c.radius ?? null, inputHitShape: maskShape(c) };
        if (instanceOf(c, Label)) return { text: String(c.string).slice(0, 512), color: rgba(c.color), fontSize: c.fontSize ?? null, lineHeight: c.lineHeight ?? null,
            actualFontSize: Number.isFinite(c.actualFontSize) ? c.actualFontSize : null,
            overflow: c.overflow ?? null, enableWrapText: c.enableWrapText ?? null,
            fontFamily: typeof c.fontFamily === 'string' ? c.fontFamily.slice(0, 128) : null, horizontalAlign: c.horizontalAlign ?? null, verticalAlign: c.verticalAlign ?? null,
            material: typeof c.getSharedMaterial === 'function' ? c.getSharedMaterial(0)?.effectName ?? null : null };
        if (instanceOf(c, Graphics)) return { lastFillStyle: rgba(c.fillColor), strokeColor: rgba(c.strokeColor), lineWidth: c.lineWidth ?? null, material: c.getSharedMaterial(0)?.effectName ?? null };
        if (instanceOf(c, Camera)) return { priority: c.priority ?? null, visibility: c.visibility ?? null, orthoHeight: c.orthoHeight ?? null };
        return {};
    }
    function readLabelMeshes(uiTrace) {
        const labelMeshes = new Map();
        if (uiTrace.status === 'complete') for (const submission of uiTrace.submissions) {
            if (submission.labelMesh && submission.batchIds.length) {
                labelMeshes.set(submission.componentUuid, { ...submission.labelMesh,
                    space: 'node-local-assembler-vertices', submissionId: submission.id, batchIds: submission.batchIds });
            }
        }
        return labelMeshes;
    }
    function nodeFields(node, id, tr, selectedCamera) {
        const quad = selectedCamera ? quadFor(node, tr, selectedCamera) : null;
        return { name: String(node.name).slice(0, 256), id, sourceUuid: sourceUuid(node),
            active: node.activeInHierarchy === true, layer: node.layer, position: vec(node.position), scale: vec(node.scale),
            rotationEuler: vec(node.eulerAngles), worldPosition: vec(node.worldPosition),
            screenBounds: quad ? boundsOf(quad) : null,
            ...(tr && { screenGeometry: screenGeometry(node, quad, selectedCamera) }) };
    }
    function componentRecord(c, node, nodeId, index, labelMeshes) {
        const type = typeName(c);
        const componentId = `${nodeId}::${encodeURIComponent(type)}[${index}]`;
        const builtIn = type.startsWith('cc.') || [UITransform, Button, Label, Graphics, Sprite, UIOpacity, Camera, Canvas, Mask].some((T) => instanceOf(c, T));
        const record = { componentId, sourceUuid: sourceUuid(c), type,
            enabled: builtIn ? c.enabledInHierarchy ?? null : dataProperty(c, '_enabled') !== false && node.activeInHierarchy === true, ...componentFields(c) };
        if (labelMeshes && instanceOf(c, Label)) record.meshGeometry = labelMeshes.get(record.sourceUuid) ?? null;
        return { record, builtIn };
    }
    function addNodeControlFields(record) {
        const label = record.components.find((c) => c.text !== undefined);
        const button = record.components.find((c) => c.interactable !== undefined);
        if (label) record.text = label.text;
        if (button) record.interactable = button.interactable;
        return { label, button };
    }
    function walk(root, labelMeshes) {
        discovery = scanScene(root);
        const byId = Object.create(null), components = Object.create(null), byType = Object.create(null);
        let componentsVisited = 0;
        const rawStates = Object.create(null), componentRecords = new Map();
        const records = new Map();
        const interactions = [];
        for (const entry of discovery.nodes) {
            const { node, id, namePath, indexPath } = entry;
            const tr = node.getComponent(UITransform);
            const selectedCamera = tr && node.activeInHierarchy ? cameraFor(node) : null;
            const record = { ...nodeFields(node, id, tr, selectedCamera), path: indexPath, namePath,
                components: (node.components ?? []).slice(0, LIMITS.components).map((c, index) => {
                    const { record: result, builtIn } = componentRecord(c, node, id, index, labelMeshes);
                    const { componentId, type } = result;
                    ++componentsVisited;
                    discovery.componentIds.set(c, { componentId, nodeId: id, type });
                    if (!builtIn) {
                        rawStates[componentId] = customFields(c);
                        components[componentId] = { nodeId: id, type, sourceUuid: sourceUuid(c) };
                        (byType[type] ??= []).push(componentId);
                        componentRecords.set(componentId, result);
                    }
                    return result;
                }), children: [],
            };
            const { label, button } = addNodeControlFields(record);
            const { children: ignored, ...flat } = record;
            byId[id] = flat;
            records.set(node, record);
            if (tr) interactions.push({ id, sourceUuid: record.sourceUuid, namePath, text: label?.text ?? null,
                kind: button ? 'button' : 'ui-node', active: record.active, interactable: button?.interactable ?? null,
                screenBounds: record.screenBounds, point: record.active ? point(node) : null });
        }
        for (const entry of discovery.nodes) {
            const record = records.get(entry.node);
            for (const child of entry.node.children ?? []) if (records.has(child)) record.children.push(records.get(child));
        }
        const explicit = namedEntries(targets, LIMITS.targets);
        for (const [id, node] of explicit.entries) if (records.has(node)) {
            const { children, ...flat } = records.get(node);
            byId[id] = { ...flat, id };
        }
        const referenceOf = (value) => discovery.componentIds.get(value) ?? (discovery.nodeIds.has(value) ? { nodeId: discovery.nodeIds.get(value) } : undefined);
        const selected = plainJSON(rawStates, { referenceOf, entries: 4096, textTotal: 65536 });
        for (const [id, component] of Object.entries(components)) {
            const fields = selected.value?.[id];
            Object.assign(component, fields ?? { fields: {}, omittedFields: ['state-budget'], metadata: 'unavailable' });
            Object.assign(componentRecords.get(id), { fields: component.fields, serializedFields: component.serializedFields ?? [], omittedFields: component.omittedFields });
        }
        const scene = { generation: sceneGeneration, tree: records.get(root), byId, aliases: discovery.aliases,
            truncated: discovery.truncated, targetsTruncated: discovery.targetsTruncated };
        return { scene, gameplay: { components, byType }, gameplayTruncated: selected.truncated,
            interaction: { targets: interactions, truncated: discovery.truncated },
            metrics: { nodesVisited: discovery.nodes.length, componentsVisited, customComponents: Object.keys(components).length,
                camerasDiscovered: discovery.cameras.length, stateTruncated: selected.truncated } };
    }
    let autoSelectionCount = 0;
    function autoRegions() {
        const candidates = discovery.nodes.filter(({ node }) => node.activeInHierarchy && node.getComponent(UITransform)
            && (node.components ?? []).some((c) => [Sprite, Graphics, Label, Button].some((T) => instanceOf(c, T)) && c.enabledInHierarchy !== false));
        autoSelectionCount = candidates.length;
        // Real controls and custom-component renderers precede static backgrounds.
        // Interior samples avoid common centered labels but cannot isolate nodes.
        candidates.sort((a, b) => {
            const rank = (entry) => {
                const comps = entry.node.components ?? [];
                if (comps.some((c) => instanceOf(c, Button) && c.interactable)) return 0;
                if (comps.some((c) => [Sprite, Graphics].some((T) => instanceOf(c, T)))) {
                    return comps.some((c) => discovery.componentIds.has(c) && !typeName(c).startsWith('cc.')
                        && ![Sprite, Graphics, UITransform, UIOpacity, Label, Camera, Canvas, Button].some((T) => instanceOf(c, T))) ? 1 : 2;
                }
                return 3;
            };
            const area = (entry) => { const t = entry.node.getComponent(UITransform); return Math.abs(t.width * t.height); };
            return rank(a) - rank(b) || area(a) - area(b) || a.id.localeCompare(b.id);
        });
        return { entries: candidates.slice(0, LIMITS.regions).map(({ node, id }) => {
            const t = node.getComponent(UITransform);
            const isLabel = (node.components ?? []).some((c) => instanceOf(c, Label));
            return [`${id}::${isLabel ? 'center' : 'interior'}`, { node,
                x: isLabel ? (0.5 - t.anchorX) * t.width : (0.25 - t.anchorX) * t.width,
                y: isLabel ? (0.5 - t.anchorY) * t.height : (0.25 - t.anchorY) * t.height, owner: id }];
        }), truncated: candidates.length > LIMITS.regions };
    }

    // Real, post-render default framebuffer samples. No render target substitution,
    // shader author values, screenshots or getError() calls are used as evidence.
    function sampleRegions(dev, canvas, entries, points, frame, fixedScreenPoints = false, captureReport) {
        const receipt = { source: SAMPLE_SOURCE, frame, sceneGeneration, phase: 'after-draw' };
        const unavailable = (reason, detail = {}) => ({ status: 'unavailable', ...receipt, reason, ...detail });
        const unavailableAll = (reason) => Object.fromEntries(entries.map(([id]) => [id, unavailable(reason)]));
        if (!entries.length) return {};
        const gl = dev?.gfxAPI === cc.gfx?.API.WEBGL2 ? dev.gl : null;
        if (!gl || gl.canvas !== canvas) return unavailableAll('webgl2-game-canvas-unavailable');
        if (gl.isContextLost()) return unavailableAll('webgl2-context-lost');
        const rect = canvas.getBoundingClientRect();
        const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
        if (!rect.width || !rect.height || !width || !height) return unavailableAll('empty-drawing-buffer');
        const restore = [];
        let result;
        try {
            const readBinding = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
            const packBuffer = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
            const packValues = [[gl.PACK_ALIGNMENT, 1], [gl.PACK_ROW_LENGTH, 0], [gl.PACK_SKIP_ROWS, 0], [gl.PACK_SKIP_PIXELS, 0]]
                .map(([key, value]) => [key, value, gl.getParameter(key)]);
            if (readBinding === undefined || packBuffer === undefined || packValues.some(([, , old]) => !Number.isInteger(old))) {
                return unavailableAll('webgl2-state-unavailable');
            }
            if (readBinding !== null) {
                restore.push(() => gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readBinding));
                gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
            }
            if (gl.getParameter(gl.READ_BUFFER) !== gl.BACK
                || gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
                result = unavailableAll('default-back-buffer-unavailable');
            } else {
                if (packBuffer !== null) {
                    restore.push(() => gl.bindBuffer(gl.PIXEL_PACK_BUFFER, packBuffer));
                    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
                }
                for (const [key, value, old] of packValues) if (old !== value) {
                    restore.push(() => gl.pixelStorei(key, old));
                    gl.pixelStorei(key, value);
                }
                result = Object.fromEntries(entries.map(([id, region]) => {
                    const { node } = region ?? {};
                    const cssPx = points[id];
                    if (!fixedScreenPoints && !isScreenCamera(cameraFor(node), node)) return [id, unavailable('camera-not-rendering-to-game-canvas')];
                    if (!cssPx || (!fixedScreenPoints && (!valid(node) || !node.activeInHierarchy))) return [id, unavailable('region-not-projectable')];
                    const x = Math.floor((cssPx.x - rect.left) / rect.width * width);
                    const y = height - 1 - Math.floor((cssPx.y - rect.top) / rect.height * height);
                    const detail = { cssPx, framebufferPx: { x, y }, ...(!fixedScreenPoints && { owner: region.owner ?? identityOf(node) }), composite: true, nodeIsolated: false };
                    if (x < 0 || x >= width || y < 0 || y >= height) return [id, unavailable('region-outside-canvas', detail)];
                    // A silent failed read leaves either sentinel unchanged. A real
                    // pixel matching sentinel one is confirmed with sentinel two.
                    for (const sentinel of [[19, 83, 157, 241], [241, 157, 83, 19]]) {
                        const data = Uint8Array.from(sentinel);
                        if (captureReport) ++captureReport.pixelReadbacks;
                        gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, data);
                        if (gl.isContextLost()) break;
                        if (data.some((value, i) => value !== sentinel[i])) {
                            return [id, { status: 'ok', ...receipt, rgba: Array.from(data), ...detail }];
                        }
                    }
                    return [id, unavailable('readback-not-confirmed', detail)];
                }));
            }
        } catch {
            result = unavailableAll('webgl2-readback-failed');
        } finally {
            let restorationFailed = false;
            for (const restoreState of restore.reverse()) {
                try { restoreState(); } catch { restorationFailed = true; }
            }
            if (restorationFailed) result = unavailableAll('webgl2-state-restore-failed');
        }
        return result;
    }
    function enforceSnapshotBudget(snapshot) {
        // UTF-8 is at most three bytes per UTF-16 code unit. This char ceiling
        // stays below the driver's 1 MiB packet budget even with CJK UI text.
        const maxChars = 240000;
        const size = () => JSON.stringify(snapshot).length;
        const mark = (reason) => { snapshot.coverage.warnings.push(reason); snapshot.scene.truncated = true; };
        if (size() > maxChars) {
            const root = snapshot.scene.tree;
            snapshot.scene.tree = root ? { id: root.id, name: root.name, sourceUuid: root.sourceUuid, children: [], omitted: 'snapshot-budget' } : null;
            mark('snapshot-tree-budget');
        }
        if (size() > maxChars) {
            for (const record of Object.values(snapshot.scene.byId)) record.components = [];
            mark('snapshot-component-budget');
        }
        if (size() > maxChars) {
            snapshot.scene.byId = {};
            snapshot.scene.aliases = {};
            snapshot.interaction.targets = [];
            snapshot.interaction.truncated = true;
            mark('snapshot-node-budget');
        }
        if (size() > maxChars && snapshot.render.uiTrace.status === 'complete') {
            snapshot.render.uiTrace = { status: 'unavailable', reason: 'snapshot-budget' };
            mark('snapshot-ui-trace-budget');
        }
        if (size() > maxChars && snapshot.render.rhiTrace) {
            snapshot.render.rhiTrace = { status: 'unavailable', reason: 'snapshot-budget' };
            mark('snapshot-rhi-trace-budget');
        }
        if (size() > maxChars && snapshot.render.pixelTrace) {
            snapshot.render.pixelTrace = { status: 'unavailable', reason: 'snapshot-budget' };
            mark('snapshot-pixel-trace-budget');
        }
        if (size() > maxChars) {
            snapshot.gameplay = {};
            snapshot.gameplayTruncated = true;
            mark('snapshot-state-budget');
        }
        snapshot.coverage.metrics.snapshotTruncated = snapshot.coverage.warnings.some((warning) => warning.startsWith('snapshot-'));
        snapshot.coverage.metrics.snapshotChars = size();
        return snapshot;
    }
    function registerScenario(id, prepare) {
        if (disposed || typeof id !== 'string' || !TARGET_KEY.test(id) || typeof prepare !== 'function'
            || scenarios.size >= 32 || scenarios.has(id)) {
            throw errorWithCode('invalid-whitebox-scenario', 'Register a unique whitebox scenario with a synchronous handler');
        }
        scenarios.set(id, prepare);
        return () => { if (scenarios.get(id) === prepare) scenarios.delete(id); };
    }
    function prepareScenario(scenario) {
        const prepare = scenarios.get(scenario);
        if (disposed || pending || !prepare) {
            return { status: 'unavailable', scenario, reason: pending ? 'observation-in-progress' : 'whitebox-scenario-unregistered' };
        }
        try {
            const result = prepare();
            if (result && typeof result.then === 'function') {
                Promise.resolve(result).catch(() => {});
                return { status: 'unavailable', scenario, reason: 'whitebox-scenario-must-be-synchronous' };
            }
            record('whitebox-setup', { scenario });
            return { status: 'ready', scenario, runId, frame: director.getTotalFrames(), sceneGeneration };
        } catch {
            return { status: 'unavailable', scenario, reason: 'whitebox-scenario-failed' };
        }
    }
    function registerEvidenceProvider(id, read) {
        if (disposed) throw errorWithCode('disposed', 'Cocos playtest adapter was disposed');
        if (typeof id !== 'string' || id.length > 80 || !EVIDENCE_ID.test(id) || typeof read !== 'function') {
            throw errorWithCode('invalid-evidence-provider', 'Evidence needs a namespaced versioned ID and a synchronous reader');
        }
        if (Object.hasOwn(EVIDENCE_PATHS, id) || evidenceProviders.has(id)) {
            throw errorWithCode('duplicate-evidence-provider', `Evidence already registered: ${id}`);
        }
        if (evidenceProviders.size >= EVIDENCE_LIMITS.providers) {
            throw errorWithCode('evidence-provider-limit', 'Evidence provider limit reached');
        }
        const registration = { read };
        evidenceProviders.set(id, registration);
        return () => {
            if (evidenceProviders.get(id) === registration) evidenceProviders.delete(id);
        };
    }
    function readTargetMarkers() {
        const entries = [];
        for (const { node, id: nodeId } of discovery.nodes) {
            for (const component of (node.components ?? []).slice(0, LIMITS.components)) {
                const id = authoredTargetId(component);
                if (!id) continue;
                if (entries.length === SCOPED_LIMITS.markers) return { entries, truncated: true };
                // A diagnostic path can be much larger than the authored key.
                entries.push({ id, ...(nodeId.length <= 128 && { nodeId }) });
            }
        }
        return entries.length ? { entries, truncated: discovery.truncated } : undefined;
    }
    function readScopedNode(node, id, cameras, fields) {
        const wants = (key) => !fields || fields.includes(key);
        const value = Object.create(null);
        let reason;
        const scalarReaders = {
            id: () => id,
            sourceUuid: () => sourceUuid(node),
            active: () => node.activeInHierarchy === true,
            layer: () => node.layer,
            position: () => vec(node.position),
            scale: () => vec(node.scale),
            rotationEuler: () => vec(node.eulerAngles),
            worldPosition: () => vec(node.worldPosition),
        };
        for (const [key, read] of Object.entries(scalarReaders)) if (wants(key)) value[key] = read();
        if (wants('name')) {
            const name = String(node.name);
            value.name = name.slice(0, 256);
            if (name.length > 256) reason = 'scope-fields-truncated';
        }
        if (wants('screenBounds') || wants('screenGeometry')) {
            const tr = node.getComponent(UITransform);
            const camera = tr && node.activeInHierarchy ? cameraFor(node, cameras) : null;
            const quad = camera ? quadFor(node, tr, camera) : null;
            if (wants('screenBounds')) value.screenBounds = quad ? boundsOf(quad) : null;
            if (tr && wants('screenGeometry')) value.screenGeometry = screenGeometry(node, quad, camera);
        }
        if (wants('components')) {
            const components = node.components ?? [];
            if (components.length > LIMITS.components) reason = 'scope-components-truncated';
            value.components = components.slice(0, LIMITS.components).map((component, index) => {
                if (instanceOf(component, Label) && String(component.string).length > 512) reason ??= 'scope-fields-truncated';
                return componentRecord(component, node, id, index).record;
            });
        }
        if (wants('text') && typeof Label === 'function') {
            const label = node.getComponent(Label);
            if (label) {
                const text = String(label.string);
                value.text = text.slice(0, 512);
                if (text.length > 512) reason ??= 'scope-fields-truncated';
            }
        }
        if (wants('interactable') || fields?.includes('activationKind')) {
            const button = typeof Button === 'function' ? node.getComponent(Button) : null;
            if (button && wants('interactable')) value.interactable = button.interactable;
            if (fields?.includes('activationKind')) value.activationKind = button ? 'button-click' : null;
        }
        return { value, reason };
    }
    function addScopedEvidence(evidence, scene, queries) {
        if (!queries?.length) return;
        const scopes = Object.create(null);
        const scopedData = Object.create(null);
        const entityQueries = queries.filter(({ capability }) => capability === ENTITY_CAPABILITY);
        const index = entityQueries.length ? findStableTargets(scene, entityQueries.map(({ scope }) => scope)) : null;
        for (const { capability, scope, fields } of queries) {
            const descriptors = scopes[scope] ??= Object.create(null);
            const unavailable = (reason) => { descriptors[capability] = { status: 'unavailable', reason }; };
            if (capability !== ENTITY_CAPABILITY) { unavailable('unknown-scoped-capability'); continue; }
            const { node, reason } = stableTargetLookup(index, scope);
            if (!node) { unavailable(reason); continue; }
            try {
                // Keep independent entity data independent of the frame-wide
                // render trace; its diagnostics have their own capability.
                const { value, reason: partialReason } = readScopedNode(node, scope, index.cameras, fields);
                if (JSON.stringify(value).length > SCOPED_LIMITS.payloadChars) { unavailable('scope-payload-budget'); continue; }
                (scopedData[scope] ??= Object.create(null))[capability] = value;
                descriptors[capability] = { status: partialReason ? 'partial' : 'available',
                    dataPath: `/evidence/scopedData/${scope}/${capability}`,
                    ...(partialReason && { reason: partialReason }) };
            } catch { unavailable('scope-read-failed'); }
        }
        evidence.scopes = scopes;
        evidence.scopedData = scopedData;
    }
    function scopeQueries(options) {
        if (!options || !Array.isArray(options.queries) || options.queries.length < 1 || options.queries.length > SCOPED_LIMITS.queries) {
            throw errorWithCode('invalid-scoped-queries', 'Provide between one and eight scoped evidence queries');
        }
        const queries = new Map();
        for (const query of options.queries) {
            const { capability, scope, fields } = query ?? {};
            if (typeof capability !== 'string' || capability.length > 80 || capability !== capability.trim() || !EVIDENCE_ID.test(capability) || !isTargetScope(scope)) {
                throw errorWithCode('invalid-scoped-query', 'Scoped evidence needs a versioned capability and an authored target ID');
            }
            const invalidFields = () => errorWithCode('invalid-scoped-fields', 'Scoped evidence fields must be 1–32 distinct own top-level JSON keys');
            if (fields !== undefined && (!Array.isArray(fields) || fields.length < 1 || fields.length > SCOPED_LIMITS.fields
                || new Set(fields).size !== fields.length || Array.from(fields).some((field) => typeof field !== 'string' || !field.trim() || field.length > 300 || !safeKey(field)))) {
                throw invalidFields();
            }
            const key = `${scope}/${capability}`;
            const previous = queries.get(key);
            const merged = previous ? (previous.fields && fields ? [...new Set([...previous.fields, ...fields])] : undefined) : fields?.slice();
            if (merged?.length > SCOPED_LIMITS.fields) throw invalidFields();
            queries.set(key, { capability, scope, fields: merged });
        }
        return [...queries.values()];
    }
    function screenPointsFor(options) {
        const points = options?.screenPoints;
        if (points === undefined) return undefined;
        if (!Array.isArray(points) || points.length < 1 || points.length > 4) {
            throw errorWithCode('invalid-screen-points', 'Provide between one and four screen points');
        }
        const seen = new Set();
        return Array.from(points, (point) => {
            const { id, x, y } = point ?? {};
            if (typeof id !== 'string' || !id.trim() || id.length > 64 || !safeKey(id) || seen.has(id)
                || !Number.isFinite(x) || !Number.isFinite(y)) throw errorWithCode('invalid-screen-point', 'Screen points require unique IDs and finite CSS coordinates');
            seen.add(id);
            return { id, x, y };
        });
    }
    function addEvidence(snapshot, discoveryTruncated, capture) {
        const capabilities = Object.create(null);
        const data = Object.create(null);
        const envelope = { schemaVersion: 1, capabilities, data };
        const describe = (id, status, reason) => {
            capabilities[id] = { status, ...(status !== 'unavailable' && { dataPath: EVIDENCE_PATHS[id] ?? `/evidence/data/${id}` }),
                ...(typeof reason === 'string' && reason && { reason: reason.slice(0, 128) }) };
        };
        const available = (id, partialReason) => describe(id, partialReason ? 'partial' : 'available', partialReason);
        const unavailable = (id, reason) => describe(id, 'unavailable', reason);
        if (snapshot.render.screenRegions) {
            const regions = Object.values(snapshot.render.screenRegions);
            if (regions.some(({ status }) => status === 'ok')) {
                available('cocos.webgl2-region-color@1', regions.some(({ status }) => status !== 'ok') && 'region-coverage-incomplete');
            } else unavailable('cocos.webgl2-region-color@1', regions[0]?.reason ?? 'screen-regions-unavailable');
        }
        const rhi = snapshot.render.rhiTrace;
        if (rhi?.status === 'complete') available('cocos.webgl2-rhi-trace@1');
        else if (rhi?.status === 'partial') available('cocos.webgl2-rhi-trace@1', rhi.reason ?? 'rhi-trace-incomplete');
        else if (rhi) unavailable('cocos.webgl2-rhi-trace@1', rhi.reason ?? 'rhi-trace-unavailable');
        if (capture.scene) {
            available('cocos.scene@1', (snapshot.scene.truncated || snapshot.scene.targetsTruncated) && 'scene-discovery-or-snapshot-truncated');
            const gameplayPartial = snapshot.gameplayTruncated || (!readState && (discoveryTruncated
                || Object.values(snapshot.gameplay?.components ?? {}).some((component) => component.omittedFields?.length)));
            available('cocos.gameplay@1', gameplayPartial && 'gameplay-state-truncated');
            available('cocos.interaction@1', snapshot.interaction.truncated && 'interaction-targets-truncated');
        } else {
            for (const id of ['cocos.scene@1', 'cocos.gameplay@1', 'cocos.interaction@1']) unavailable(id, 'not-requested');
        }

        const input = snapshot.coverage.input;
        const inputSources = [input.nodeDispatch, input.nodeEmit, input.globalInput, input.browserPointer];
        if (inputSources.every((status) => status === 'unavailable')) unavailable('cocos.input-events@1', 'input-observers-unavailable');
        else available('cocos.input-events@1', (inputSources.includes('unavailable') && 'input-observer-unavailable')
            || (snapshot.coverage.warnings.some((warning) => ['browser-pointer-record-failed', 'node-ui-event-record-failed', 'node-input-record-failed', 'global-input-record-failed', 'input-authored-target-attribution-incomplete'].includes(warning)) && 'input-observation-failed')
            || (snapshot.events.some((event) => event.detailTruncated) && 'input-event-detail-truncated')
            || (input.moveEventsOmitted > 0 && 'input-moves-coalesced')
            || (snapshot.eventsTruncated && 'input-event-history-truncated'));

        const { uiTrace, pixelTrace, samples, regionsTruncated } = snapshot.render;
        if (uiTrace.status !== 'complete') unavailable('cocos.ui-submissions@1', uiTrace.reason ?? 'ui-submissions-unavailable');
        else available('cocos.ui-submissions@1', (uiTrace.truncated && 'ui-submissions-truncated')
            || (uiTrace.submissions.some((submission) => ['unsupported', 'unlinked'].includes(submission.coverage)) && 'ui-submissions-incomplete'));

        const measured = Object.values(samples);
        const successful = measured.filter((sample) => sample.status === 'ok').length;
        if (!capture.samples) unavailable('cocos.webgl2-framebuffer-samples@1', 'not-requested');
        else if (!successful) unavailable('cocos.webgl2-framebuffer-samples@1', measured[0]?.reason ?? 'no-framebuffer-samples');
        else available('cocos.webgl2-framebuffer-samples@1', (regionsTruncated && 'framebuffer-regions-truncated')
            || (successful < measured.length && 'framebuffer-samples-unavailable'));

        if (!pixelTrace || ['unsupported', 'unavailable', 'aborted'].includes(pixelTrace.status)) {
            unavailable('cocos.webgl2-point-trace@1', pixelTrace?.reason ?? 'pixel-trace-not-requested');
        } else {
            const missingPoints = pixelTrace.points.some((point) => point.unavailable);
            const missingSamples = pixelTrace.events.some((event) => event.samples.some((sample) => sample.status === 'unavailable'
                && !['offscreen-command', 'clear-without-color-buffer', 'blit-without-color-buffer'].includes(sample.reason)));
            available('cocos.webgl2-point-trace@1', (pixelTrace.status === 'partial' && (pixelTrace.reason ?? 'pixel-trace-incomplete'))
                || (pixelTrace.eventsDropped > 0 && 'pixel-trace-events-dropped')
                || ((missingPoints || missingSamples) && 'pixel-trace-samples-unavailable'));
        }

        // Apply the extension budget after core observation trimming. A new
        // provider cannot consume the budget of existing observation fields.
        snapshot.evidence = envelope;
        if (!capture.scene) {
            for (const id of evidenceProviders.keys()) unavailable(id, 'not-requested');
            return snapshot;
        }
        const frameContext = Object.freeze({ frame: snapshot.frame, sceneGeneration: snapshot.scene.generation });
        const registered = [...evidenceProviders];
        for (const [id] of registered) unavailable(id, 'evidence-budget');
        for (const [id, { read }] of registered) {
            try {
                const value = read(frameContext);
                if (value instanceof Promise) {
                    // Reject async readers without turning their rejection into
                    // a browser-wide replay error after this frame returns.
                    void Promise.prototype.then.call(value, undefined, () => {});
                    unavailable(id, 'provider-returned-unsupported-value');
                    continue;
                }
                const type = typeof value;
                if (value !== null && type !== 'string' && type !== 'boolean' && !Number.isFinite(value)
                    && !(type === 'object' && (Array.isArray(value) || [null, Object.prototype].includes(Object.getPrototypeOf(value))))) {
                    unavailable(id, 'provider-returned-unsupported-value');
                    continue;
                }
                const selected = plainJSON(value, { entries: EVIDENCE_LIMITS.providerEntries, textTotal: EVIDENCE_LIMITS.providerText, strict: true });
                // Each extension gets the same independent allowance after
                // escaping. A new provider cannot starve earlier ones.
                if (JSON.stringify(selected.value).length > EVIDENCE_LIMITS.providerPayloadChars) {
                    unavailable(id, 'provider-payload-budget');
                    continue;
                }
                data[id] = selected.value;
                available(id, selected.truncated && 'provider-data-truncated');
                if (JSON.stringify(envelope).length > EVIDENCE_LIMITS.envelopeChars) {
                    delete data[id];
                    unavailable(id, 'evidence-budget');
                }
            } catch {
                unavailable(id, 'provider-read-failed');
            }
        }
        return snapshot;
    }
    function record(kind, detail = {}) {
        if (disposed) return;
        if (typeof kind !== 'string' || !kind || kind.length > 128) throw errorWithCode('invalid-event-kind', 'Event kind must be a nonempty string of at most 128 characters');
        const selected = plainJSON(detail);
        events.push({ detail: selected.value, detailTruncated: selected.truncated,
            seq: ++sequence, frame: director.getTotalFrames(), sceneGeneration, kind });
        if (events.length > LIMITS.events) { events.shift(); eventsTruncated = true; }
    }
    function disposeFrameTraces() {
        // RHI is installed first; unwind the point trace before the RHI wrappers.
        pixelSession?.dispose();
        pixelSession = undefined;
        rhiSession?.dispose();
        rhiSession = undefined;
    }
    function rejectPending(error) {
        if (!pending) return;
        disposeFrameTraces();
        const { reject, timer } = pending;
        pending = undefined;
        clearTimeout(timer);
        reject(error);
    }
    function onScene(scene) {
        ++sceneGeneration;
        discovery = undefined;
        record('scene-launched', { name: scene?.name ?? null });
    }
    function lifecycleStatus() {
        const canvas = game.canvas;
        const document = canvas?.ownerDocument;
        return { gamePaused: dataProperty(game, '_paused') ?? null, directorPaused: dataProperty(director, '_paused') ?? null,
            visibility: document?.visibilityState ?? null,
            documentFocused: typeof document?.hasFocus === 'function' ? document.hasFocus() : null,
            canvasFocused: document ? document.activeElement === canvas : null };
    }
    function profilerStatus() {
        return typeof cc.profiler?.isShowingStats === 'function' ? cc.profiler.isShowingStats() : null;
    }
    function beforeDraw() {
        rendered = false;
        traceRequest = undefined;
        disposeFrameTraces();
        if (!pending || disposed) return;
        const device = director.root?.device;
        const gl = device?.gfxAPI === cc.gfx?.API.WEBGL2 ? device.gl : null;
        if (pending.rhi || pending.denseRegions) pending.visualFrame = { frame: director.getTotalFrames(), sceneGeneration };
        if (pending.rhi?.begin) {
            if (!gl || gl.canvas !== game.canvas) pending.rhi.reason = 'webgl2-game-canvas-unavailable';
            else try {
                rhiSession = pending.rhi.begin({ gl, frameTag: director.getTotalFrames() });
            } catch { pending.rhi.reason = 'rhi-trace-start-failed'; }
        }
        if (pending.pixel?.begin) {
            try {
                pixelSession = pending.pixel.begin({ gl, canvas: game.canvas,
                    points: pending.pixel.points, frameTag: director.getTotalFrames(), maxEvents: 12, maxCommands: 128 });
            } catch { pending.pixel.reason = 'pixel-trace-start-failed'; }
        }
        if (!pending.capture.uiTrace) return;
        const batcher = director.root?.batcher2D;
        if (typeof batcher?.requestRenderTrace !== 'function' || typeof batcher.readRenderTrace !== 'function') return;
        try {
            const requestId = batcher.requestRenderTrace({ maxSubmissions: 64, maxBatches: 64 });
            traceRequest = { batcher, requestId };
        } catch { coverageWarnings.add('ui-trace-request-failed'); }
    }
    function readUiTrace(frame) {
        if (!traceRequest) return { status: 'unavailable', reason: 'batcher-trace-not-requested' };
        try {
            const result = traceRequest.batcher.readRenderTrace(traceRequest.requestId);
            if (!result || result.frame !== frame) return { status: 'unavailable', reason: 'batcher-trace-not-from-observed-frame' };
            return result;
        } catch { return { status: 'unavailable', reason: 'batcher-trace-read-failed' }; }
    }
    const observationTime = () => globalThis.performance?.now() ?? Date.now();
    function afterDraw() {
        if (!pending || !rendered || disposed) return;
        const scene = director.getScene();
        if (!scene) return;
        try {
            const { capture, pixel, queries, screenPoints, denseRegions, rhi } = pending;
            const captureReport = capture === FULL_CAPTURE ? undefined : {
                ...capture, traversalMs: 0, samplesMs: 0, screenPointsMs: 0, scopedMs: 0, pixelReadbacks: 0,
            };
            const frame = director.getTotalFrames();
            const dev = director.root?.device;
            const canvas = game.canvas;
            const pixelTrace = pixelSession?.finish();
            pixelSession = undefined;
            const rhiTrace = rhiSession?.finish();
            rhiSession = undefined;
            const sameVisualFrame = pending.visualFrame?.frame === frame && pending.visualFrame.sceneGeneration === sceneGeneration;
            const rhiEvidence = rhi && (sameVisualFrame && rhiTrace?.frameTag === frame ? { ...rhiTrace, sceneGeneration }
                : { status: 'unavailable', reason: rhi.reason ?? 'rhi-trace-not-from-observed-frame', frameTag: frame, sceneGeneration });
            let regionEvidence;
            if (denseRegions) {
                const gl = dev?.gfxAPI === cc.gfx?.API.WEBGL2 ? dev.gl : null;
                const values = sameVisualFrame ? denseRegions.read?.(gl, canvas, denseRegions.regions) : undefined;
                const reason = sameVisualFrame ? 'region-evidence-module-unavailable' : 'screen-region-frame-or-scene-changed';
                regionEvidence = Object.fromEntries(denseRegions.regions.map(({ id }) => [id, {
                    ...(values?.[id] ?? { status: 'unavailable', reason }),
                    frame, sceneGeneration,
                }]));
                if (captureReport) captureReport.regionPixelReadbacks = Object.values(regionEvidence)
                    .reduce((sum, entry) => sum + (entry.readbacks ?? 0), 0);
            }
            const pixelEvidence = pixel && (pixelTrace?.frameTag === frame ? pixelTrace
                : { status: 'unavailable', reason: pixel.reason ?? 'pixel-trace-not-from-observed-frame' });
            const uiTrace = capture.uiTrace ? readUiTrace(frame) : { status: 'unavailable', reason: 'not-requested' };
            if (!capture.scene) discovery = undefined;
            let started = captureReport && observationTime();
            const observed = capture.scene ? walk(scene, readLabelMeshes(uiTrace)) : {
                scene: { generation: sceneGeneration, tree: null, byId: {}, aliases: {}, truncated: false, targetsTruncated: false },
                gameplay: {}, gameplayTruncated: false,
                interaction: { targets: [], truncated: false },
                metrics: { nodesVisited: 0, componentsVisited: 0, customComponents: 0, camerasDiscovered: 0 },
            };
            if (captureReport && capture.scene) captureReport.traversalMs = round(observationTime() - started);
            started = captureReport && observationTime();
            const { entries, truncated: regionsTruncated } = capture.samples
                ? (regions === undefined ? autoRegions() : namedEntries(regions, LIMITS.regions))
                : { entries: [], truncated: false };
            const points = Object.fromEntries(entries.map(([id, region]) => [id, point(region?.node, region?.x ?? 0, region?.y ?? 0)]));
            const samples = capture.samples ? sampleRegions(dev, canvas, entries, points, frame, false, captureReport) : {};
            if (captureReport && capture.samples) captureReport.samplesMs = round(observationTime() - started);
            const state = capture.scene && readState ? plainJSON(readState()) : { value: observed.gameplay, truncated: observed.gameplayTruncated };
            const snapshot = {
                schemaVersion: 1, runId, frame, engineVersion: cc.VERSION,
                build: { buildId }, ...(projectId !== undefined && { projectId }),
                lifecycle: lifecycleStatus(), scene: observed.scene, gameplay: state.value, gameplayTruncated: state.truncated,
                interaction: observed.interaction, events: events.slice(), eventsTruncated,
                render: { backend: cc.gfx?.API[dev?.gfxAPI] ?? Object.keys(cc.gfx?.API ?? {}).find((name) => cc.gfx.API[name] === dev?.gfxAPI) ?? 'unavailable', canvasPx: [canvas?.width ?? 0, canvas?.height ?? 0],
                    viewportCssPx: [globalThis.innerWidth ?? 0, globalThis.innerHeight ?? 0], dpr: globalThis.devicePixelRatio ?? 1,
                    diagnosticOverlays: { profilerStats: profilerStatus(), sceneGraphOwned: false },
                    drawCalls: dev?.numDrawCalls ?? null, triangles: dev?.numTris ?? null, regions: points, samples, regionsTruncated, uiTrace,
                    ...(pixelEvidence && { pixelTrace: pixelEvidence }),
                    ...(regionEvidence && { screenRegions: regionEvidence }),
                    ...(rhiEvidence && { rhiTrace: rhiEvidence }),
                    sampleSelection: { mode: !capture.samples ? 'not-requested' : regions === undefined ? 'auto-buttons-custom-renderers-other-renderers-labels' : 'explicit',
                        selected: entries.length, candidateCount: capture.samples && regions === undefined ? autoSelectionCount : null } },
                coverage: {
                    ...(captureReport && { capture: captureReport }),
                    discovery: capture.scene ? 'bounded-scene-tree' : 'not-requested',
                    viewportClip: 'orthographic-layout-quad-intersected-with-canvas-and-browser-viewport', camera: camera ? 'explicit' : 'nearest-Canvas-or-active-screen-Camera',
                    state: !capture.scene ? 'not-requested' : readState ? 'project-readState' : 'custom-component-own-data',
                    serializedMetadata: capture.scene ? 'constructor.__values__-when-present' : 'not-requested',
                    input: { ...instrumentation, movePolicy: 'at-most-one-per-event-type-per-scope-per-frame', moveEventsOmitted },
                    pixels: capture.samples || screenPoints ? 'WebGL2-default-framebuffer-composited-point-samples' : 'not-requested',
                    unsupported: ['closures', 'ECMAScript-private-fields', 'custom-getters', 'custom-class-instances', '3D-depth-or-occlusion', 'exact-mask-or-glyph-pixel-coverage', 'DOM-overlay-pixels', 'node-isolated-pixels', 'global-pointer-events-swallowed-before-cc.input'],
                    pathIdentity: 'names-and-duplicate-sibling-ordinals-can-change-on-reparent-or-reorder',
                    uuidAliases: 'runtime-identities-not-stable-across-rebuild', warnings: [...coverageWarnings], limits: LIMITS, metrics: observed.metrics,
                },
            };
            const discoveryTruncated = snapshot.scene.truncated;
            const result = addEvidence(enforceSnapshotBudget(snapshot), discoveryTruncated, capture);
            if (screenPoints) {
                started = captureReport && observationTime();
                const pointsById = Object.fromEntries(screenPoints.map(({ id, x, y }) => [id, { x, y }]));
                result.render.screenSamples = sampleRegions(dev, canvas, Object.entries(pointsById), pointsById, frame, true, captureReport);
                if (captureReport) captureReport.screenPointsMs = round(observationTime() - started);
            }
            const targetMarkers = capture.scene && readTargetMarkers();
            if (targetMarkers) result.evidence.targetMarkers = targetMarkers;
            if (queries) {
                started = captureReport && observationTime();
                addScopedEvidence(result.evidence, scene, queries);
                if (captureReport) captureReport.scopedMs = round(observationTime() - started);
            }
            const { resolve, timer } = pending;
            pending = undefined;
            clearTimeout(timer);
            resolve(result);
        } catch (error) {
            rejectPending(errorWithCode('observation-failed', `Unable to observe the current Cocos frame: ${String(error.message ?? error).slice(0, 256)}`));
        }
    }
    function observeFrame(pixel, queries, screenPoints, capture = FULL_CAPTURE, { denseRegions, rhi } = {}) {
        if (disposed) return Promise.reject(errorWithCode('disposed', 'Cocos playtest adapter was disposed'));
        if (pending && (pixel || queries || screenPoints || denseRegions || rhi || pending.denseRegions || pending.rhi
            || capture !== FULL_CAPTURE || pending.capture !== FULL_CAPTURE)) {
            return pending.promise.then(() => observeFrame(pixel, queries, screenPoints, capture, { denseRegions, rhi }));
        }
        if (!pending) {
            let resolve;
            let reject;
            const promise = new Promise((finish, fail) => { resolve = finish; reject = fail; });
            const timer = setTimeout(() => rejectPending(errorWithCode('render-timeout',
                'Timed out waiting for a rendered Cocos frame; check the running scene, camera and game pause state')), OBSERVE_TIMEOUT_MS);
            pending = { promise, resolve, reject, timer, pixel, queries, screenPoints, capture, denseRegions, rhi };
        }
        return pending.promise.then((snapshot) => structuredClone(snapshot));
    }
    async function preparePixelTrace(points) {
        const pixel = { points: structuredClone(points) };
        try { pixel.begin = (await import('./pixel-trace.mjs')).beginWebGL2PointTrace; }
        catch { pixel.reason = 'pixel-trace-module-unavailable'; }
        return pixel;
    }
    async function prepareRegionEvidence(regions) {
        if (!Array.isArray(regions) || regions.length < 1 || regions.length > 4
            || regions.some((region) => typeof region?.id !== 'string' || !safeKey(region.id))) {
            throw errorWithCode('invalid-screen-regions', 'Provide 1-4 named region specifications');
        }
        const result = { regions: structuredClone(regions) };
        try { result.read = (await import('./region-evidence.mjs')).sampleWebGL2Regions; } catch { /* Report unavailable on the observed frame. */ }
        return result;
    }
    async function prepareRhiTrace() {
        try { return { begin: (await import('./rhi-trace.mjs')).beginWebGL2RhiTrace }; }
        catch { return { reason: 'rhi-trace-module-unavailable' }; }
    }
    const api = Object.freeze({
        status() {
            return { schemaVersion: 1, runId, frame: director.getTotalFrames(), sceneGeneration,
                buildId, disposed, pendingObservation: !!pending,
                lifecycle: lifecycleStatus(), diagnosticOverlays: { profilerStats: profilerStatus(), sceneGraphOwned: false } };
        },
        inputSurface() {
            const canvas = game.canvas;
            const document = canvas?.ownerDocument;
            if (disposed || !document || typeof document.querySelectorAll !== 'function') return null;
            const canvasIndex = Array.from(document.querySelectorAll('canvas')).indexOf(canvas);
            if (canvasIndex < 0 || !canvas.isConnected) return null;
            return { runId, frame: director.getTotalFrames(), sceneGeneration, canvasIndex,
                id: String(canvas.id ?? '').slice(0, 256), tagName: 'CANVAS' };
        },
        observe() { return observeFrame(); },
        registerEvidenceProvider,
        registerScenario,
        prepareScenario,
        async observeWithPixelTrace(points) {
            return observeFrame(await preparePixelTrace(points));
        },
        observeScoped(options) {
            const screenPoints = screenPointsFor(options);
            const queries = screenPoints && Array.isArray(options.queries) && options.queries.length === 0 ? undefined : scopeQueries(options);
            if (options.pixelTrace === undefined) return observeFrame(undefined, queries, screenPoints);
            return preparePixelTrace(options.pixelTrace).then((pixel) => observeFrame(pixel, queries, screenPoints));
        },
        async observeSelected(options) {
            const { scene, samples, uiTrace } = options ?? {};
            if (typeof scene !== 'boolean' || typeof samples !== 'boolean' || typeof uiTrace !== 'boolean') {
                throw errorWithCode('invalid-capture-selection', 'Select scene, samples, and uiTrace with boolean values');
            }
            const capture = { scene: scene || samples, samples, uiTrace };
            const screenPoints = screenPointsFor(options);
            const noQueries = options.queries === undefined || (Array.isArray(options.queries) && options.queries.length === 0);
            const queries = noQueries ? undefined : scopeQueries(options);
            if (options.pixelTrace === undefined && options.screenRegions === undefined && options.captureRhi !== true) {
                return observeFrame(undefined, queries, screenPoints, capture);
            }
            const [pixel, denseRegions, rhi] = await Promise.all([
                options.pixelTrace === undefined ? undefined : preparePixelTrace(options.pixelTrace),
                options.screenRegions === undefined ? undefined : prepareRegionEvidence(options.screenRegions),
                options.captureRhi === true ? prepareRhiTrace() : undefined,
            ]);
            return observeFrame(pixel, queries, screenPoints, capture, { denseRegions, rhi });
        },
        stableTargetStatus(id) {
            const unavailable = (reason) => ({ status: 'unavailable', reason });
            const scene = !disposed && director.getScene();
            if (!scene) return unavailable('stable-target-scene-unavailable');
            if (!isTargetScope(id)) return unavailable('invalid-stable-target');
            const { node, selectedCamera, reason } = stableTargetRoute(scene, id);
            if (!node) return unavailable(reason);
            if (!point(node, 0, 0, selectedCamera)) return unavailable('stable-target-projection-unavailable');
            return { status: 'available' };
        },
        target(id, localPoint) {
            if (disposed || typeof id !== 'string') return null;
            const scene = director.getScene();
            if (!scene) return null;
            if (localPoint !== undefined && ![localPoint?.x, localPoint?.y].every(Number.isFinite)) return null;
            const stable = isTargetScope(id);
            if (stable) {
                const { node, selectedCamera, reason } = stableTargetRoute(scene, id);
                if (node) {
                    const coords = point(node, localPoint?.x ?? 0, localPoint?.y ?? 0, selectedCamera);
                    if (!coords) return null;
                    return { ...coords, stableTarget: id, runId, frame: director.getTotalFrames(), sceneGeneration,
                        ...(localPoint !== undefined && { localPoint: { x: localPoint.x, y: localPoint.y }, inputMaskChecks: maskPointChecks(node, coords, selectedCamera) }) };
                }
                // Older previews may explicitly configure this exact alias.
                // It supplies legacy coordinates only, never an authored receipt.
                if (reason !== 'stable-target-missing') return null;
            }
            discovery = scanScene(scene);
            const node = discovery.registry.get(id);
            if (!valid(node) || !node.activeInHierarchy) return null;
            const selectedCamera = cameraFor(node);
            if (!isScreenCamera(selectedCamera, node)) return null;
            const button = typeof Button === 'function' ? node.getComponent(Button) : null;
            if (button && (!button.enabledInHierarchy || !button.interactable)) return null;
            const coords = point(node, localPoint?.x ?? 0, localPoint?.y ?? 0);
            if (!coords) return null;
            const result = { ...coords, runId, frame: director.getTotalFrames(), sceneGeneration };
            if (localPoint !== undefined) {
                result.localPoint = { x: localPoint.x, y: localPoint.y };
                result.inputMaskChecks = maskPointChecks(node, coords, selectedCamera);
            }
            return result;
        },
    });
    function allowInputRecord(type, scope) {
        if (type !== 'touch-move' && type !== 'mouse-move') return true;
        const key = `${scope}:${type}`;
        const frame = director.getTotalFrames();
        if (moveFrames.get(key) === frame) { ++moveEventsOmitted; return false; }
        moveFrames.set(key, frame);
        return true;
    }
    function eventFacts(event, type) {
        const result = { eventType: type, keyCode: Number.isFinite(event?.keyCode) ? event.keyCode : null,
            windowId: Number.isFinite(event?.windowId) ? event.windowId : null };
        if (!POINTER_TYPES.has(type)) return result;
        result.location = { status: 'unavailable', reason: 'engine-event-location-api-unavailable' };
        result.touchId = null;
        const Type = instanceOf(event, cc.EventTouch) ? cc.EventTouch : instanceOf(event, cc.EventMouse) ? cc.EventMouse : null;
        if (!Type) return result;
        if (Type === cc.EventTouch && !event.touch) {
            result.location.reason = 'touch-point-unavailable';
            return result;
        }
        try {
            // Call only the known engine Event prototype, not a project override
            // attached to an event instance. Missing APIs stay explicitly unknown.
            const prototype = dataProperty(Type, 'prototype');
            const getLocation = dataProperty(prototype, 'getLocation');
            if (typeof getLocation === 'function') {
                const p = Reflect.apply(getLocation, event, []);
                result.location = p && Number.isFinite(p.x) && Number.isFinite(p.y)
                    ? { status: 'ok', x: round(p.x), y: round(p.y), space: 'cocos-window-bottom-left' }
                    : { status: 'unavailable', reason: 'engine-event-location-invalid' };
            }
            const getID = dataProperty(prototype, 'getID');
            if (Type === cc.EventTouch && typeof getID === 'function') {
                const id = Reflect.apply(getID, event, []);
                result.touchId = Number.isFinite(id) ? id : null;
            }
        } catch { result.location = { status: 'unavailable', reason: 'engine-event-location-failed' }; }
        return result;
    }
    function observeBrowserPointer() {
        const view = game.canvas?.ownerDocument?.defaultView;
        if (!view || typeof view.PointerEvent !== 'function') return;
        const observe = (event) => {
            if (!event.isTrusted || disposed) return;
            try {
                const target = event.composedPath()[0] ?? event.target;
                record('browser-pointer', { eventType: event.type, trusted: true, onGameCanvas: target === game.canvas,
                    targetTag: typeof target?.tagName === 'string' ? target.tagName.slice(0, 32) : null,
                    targetId: typeof target?.id === 'string' ? target.id.slice(0, 128) : null,
                    pointerType: event.pointerType, x: round(event.clientX), y: round(event.clientY) });
            } catch { coverageWarnings.add('browser-pointer-record-failed'); }
        };
        for (const type of ['pointerdown', 'pointerup', 'pointercancel']) {
            view.addEventListener(type, observe, { capture: true, passive: true });
            restores.push(() => view.removeEventListener(type, observe, true));
        }
        instrumentation.browserPointer = 'window-trusted-pointer-capture';
    }
    function installInputObservers() {
        const proto = cc.Node?.prototype;
        const descriptor = proto && Object.getOwnPropertyDescriptor(proto, 'dispatchEvent');
        if (descriptor && typeof descriptor.value === 'function' && descriptor.writable) {
            const original = descriptor.value;
            function dispatch(event, ...args) {
                const kind = event?.type;
                const wanted = POINTER_TYPES.has(kind);
                let thrown = false;
                try { return Reflect.apply(original, this, [event, ...args]); }
                catch (error) { thrown = true; throw error; }
                finally {
                    if (wanted && !disposed && allowInputRecord(kind, 'ui')) try {
                        const authoredTargetId = authoredTargetHint(this);
                        record('ui-input', { ...eventFacts(event, kind), nodeId: identityOf(this), sourceUuid: sourceUuid(this),
                            ...(authoredTargetId && { authoredTargetId }),
                            eventPhase: event.eventPhase ?? null, targetId: identityOf(event.target), currentTargetId: identityOf(event.currentTarget), bubbles: event.bubbles === true,
                            propagationStopped: event.propagationStopped === true, dispatchThrew: thrown });
                    } catch { coverageWarnings.add('node-input-record-failed'); }
                }
            }
            Object.defineProperty(proto, 'dispatchEvent', { ...descriptor, value: dispatch });
            restores.push(() => { if (Object.getOwnPropertyDescriptor(proto, 'dispatchEvent')?.value === dispatch) Object.defineProperty(proto, 'dispatchEvent', descriptor); });
            instrumentation.nodeDispatch = 'existing-Node.dispatchEvent-transparent-wrapper';
        }
        const emitDescriptor = proto && Object.getOwnPropertyDescriptor(proto, 'emit');
        if (emitDescriptor && typeof emitDescriptor.value === 'function' && emitDescriptor.writable) {
            const original = emitDescriptor.value;
            function emit(type, ...args) {
                try { return Reflect.apply(original, this, [type, ...args]); }
                finally { if (!disposed && ['click', 'toggle', 'slide'].includes(type)) try {
                    const authoredTargetId = authoredTargetHint(this, type === 'click');
                    record('ui-event', { eventType: type, nodeId: identityOf(this), sourceUuid: sourceUuid(this),
                        ...(authoredTargetId && { authoredTargetId }),
                        scope: 'node-emit-not-browser-input-proof' });
                } catch { coverageWarnings.add('node-ui-event-record-failed'); } }
            }
            Object.defineProperty(proto, 'emit', { ...emitDescriptor, value: emit });
            restores.push(() => { if (Object.getOwnPropertyDescriptor(proto, 'emit')?.value === emit) Object.defineProperty(proto, 'emit', emitDescriptor); });
            instrumentation.nodeEmit = 'existing-Node.emit-known-UI-events-wrapper';
        }
        if (typeof cc.input?.on === 'function' && typeof cc.input?.off === 'function') {
            for (const type of ['keydown', 'keyup', 'touch-start', 'touch-end', 'touch-cancel', 'touch-move', 'mouse-down', 'mouse-up', 'mouse-move', 'mouse-wheel']) {
                const listener = (event) => {
                    try { if (allowInputRecord(type, 'global')) record('input', { ...eventFacts(event, type),
                        scope: 'global-input-dispatch-not-UI-target' }); }
                    catch { coverageWarnings.add('global-input-record-failed'); }
                };
                cc.input.on(type, listener);
                restores.push(() => cc.input.off(type, listener));
            }
            instrumentation.globalInput = 'cc.input-subscription';
        }
    }
    const addListener = (event, callback) => {
        if (!event) throw errorWithCode('missing-render-events', 'This Cocos runtime does not expose the required render events');
        director.on(event, callback);
        listeners.push([event, callback]);
    };
    function dispose() {
        if (disposed) return;
        disposed = true;
        for (const [event, callback] of listeners) director.off(event, callback);
        listeners.length = 0;
        for (const restore of restores.reverse()) restore();
        restores.length = 0;
        discovery = undefined;
        moveFrames.clear();
        evidenceProviders.clear();
        scenarios.clear();
        rejectPending(errorWithCode('disposed', 'Cocos playtest adapter was disposed'));
        if (globalThis.__cocosPlaytest === api) delete globalThis.__cocosPlaytest;
        events.length = 0;
    }
    try {
        installInputObservers();
        observeBrowserPointer();
        addListener(Director.EVENT_AFTER_SCENE_LAUNCH, onScene);
        addListener(Director.EVENT_BEFORE_DRAW, beforeDraw);
        addListener(Director.EVENT_AFTER_RENDER, () => { rendered = true; });
        addListener(Director.EVENT_AFTER_DRAW, afterDraw);
        Object.defineProperty(globalThis, '__cocosPlaytest', { value: api, configurable: true, writable: false });
    } catch (error) {
        dispose();
        throw error;
    }
    return { record, dispose, registerEvidenceProvider, registerScenario };
}
