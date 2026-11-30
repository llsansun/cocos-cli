import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { deserialize, serialize } from 'node:v8';

// These tests verify discovery/protocol contracts, not fake-rendered visual
// correctness. Actual AssetDB build + Cocos + browser acceptance is separate.
describe('automatic Cocos playtest runtime', () => {
    let source: string;
    beforeAll(async () => {
        source = await readFile(process.env.COCOS_PLAYTEST_TEST_RUNTIME || join(dirname(require.resolve('../src/lib/playtest')), '../../../static/playtest/runtime.mjs'), 'utf8');
    });
    function harness(browserPointer = false) {
        let seq = 0, frame = 0;
        class Vec3 { constructor(public x = 0, public y = 0, public z = 0) {} }
        class Node {
            uuid = `node-${++seq}`; parent: Node | null = null; children: Node[] = []; components: any[] = [];
            layer = 1; activeInHierarchy = true; isValid = true;
            position = new Vec3(); scale = new Vec3(1, 1, 1); eulerAngles = new Vec3(); worldPosition = new Vec3();
            calls: string[] = [];
            constructor(public name: string) {}
            add(node: Node) { node.parent = this; this.children.push(node); return node; }
            addComponent<T extends { node?: Node }>(component: T): T { component.node = this; this.components.push(component); return component; }
            getComponent(Type: any) { return this.components.find((component) => component instanceof Type); }
            dispatchEvent(event: any) { this.calls.push(event.type); if (event.throw) throw event.throw; return 'original-dispatch-result'; }
            emit(type: string) { this.calls.push(type); return 'original-emit-result'; }
            on = jest.fn(); off = jest.fn();
        }
        class UITransform {
            static __classname__ = 'cc.UITransform'; node!: Node; anchorX = .5; anchorY = .5; width = 20; height = 20;
            convertToWorldSpaceAR(p: Vec3) { return new Vec3(p.x + this.node.worldPosition.x, p.y + this.node.worldPosition.y, p.z); }
        }
        class Sprite {
            static __classname__ = 'cc.Sprite'; node!: Node; enabledInHierarchy = true;
            color = { r: 20, g: 40, b: 60, a: 255 }; spriteFrame = { uuid: 'sprite-frame' };
            getSharedMaterial() { return { effectName: 'builtin-sprite' }; }
        }
        class Label {
            static __classname__ = 'cc.Label'; node!: Node; enabledInHierarchy = true; string = '0';
            color = { r: 255, g: 255, b: 255, a: 255 }; fontSize = 24; actualFontSize = 18; lineHeight = 28; fontFamily = 'Arial'; horizontalAlign = 1; verticalAlign = 1;
            overflow = 2; enableWrapText = true;
            getSharedMaterial() { return { effectName: 'builtin-sprite' }; }
        }
        class Button { static __classname__ = 'cc.Button'; node!: Node; enabledInHierarchy = true; interactable = true; transition = 0; }
        class Canvas { static __classname__ = 'cc.Canvas'; node!: Node; cameraComponent: any; }
        class Mask { static __classname__ = 'cc.Mask'; node!: Node; enabledInHierarchy = true; type = 0; inverted = false; alphaThreshold = .1; }
        class Camera {
            static __classname__ = 'cc.Camera'; static ProjectionType = { ORTHO: 0, PERSPECTIVE: 1 };
            node!: Node; enabledInHierarchy = true; priority = 0; visibility = 1; targetTexture = null; projection = Camera.ProjectionType.ORTHO;
            camera: any = { enabled: true, window: { width: 200, height: 100, swapchain: {}, cameras: [] } };
            constructor() { this.camera.window.cameras.push(this.camera); }
            worldToScreen(p: Vec3) { return { x: p.x + 100, y: p.y + 50 }; }
        }
        class EventTouch {
            touch = {}; bubbles = true; fail = false;
            constructor(public x: number, public y: number, public id: number, public type = 'touch-start') {}
            getLocation() { if (this.fail) throw new Error('read-location-failed'); return { x: this.x, y: this.y }; }
            getID() { return this.id; }
        }
        class EventMouse { constructor(public x: number, public y: number) {} getLocation() { return { x: this.x, y: this.y }; } }
        let getterCalls = 0;
        class Tile {
            static __values__ = ['text']; node!: Node; uuid = 'tile-comp'; _value = 2; hasMerged = false; text: Node | null = null;
            get value() { ++getterCalls; return this._value; }
        }
        class Game {
            static __values__ = ['numberMatrix']; node!: Node; uuid = 'game-comp'; score = 10; phase = 'playing';
            numberMatrix: any[][] = []; get secretComputed() { ++getterCalls; return 5; }
        }
        const scene = new Node('OldScene');
        const canvasNode = scene.add(new Node('Canvas')); canvasNode.addComponent(new UITransform());
        const screenCamera = canvasNode.add(new Node('Camera')).addComponent(new Camera());
        const canvasComp = canvasNode.addComponent(new Canvas()); canvasComp.cameraComponent = screenCamera;
        const board = canvasNode.add(new Node('Board'));
        const tileNode = board.add(new Node('Tile')); tileNode.addComponent(new UITransform()); tileNode.addComponent(new Sprite());
        const tile = tileNode.addComponent(new Tile());
        const textNode = tileNode.add(new Node('Text')); textNode.addComponent(new UITransform()); textNode.addComponent(new Label()); tile.text = textNode;
        const buttonNode = canvasNode.add(new Node('Reset')); buttonNode.addComponent(new UITransform()); const button = buttonNode.addComponent(new Button());
        const game = canvasNode.addComponent(new Game()); game.numberMatrix = [[tile, null]];
        const canvas = { width: 200, height: 100, getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }),
            ...(browserPointer && { ownerDocument: { defaultView: { PointerEvent: class {}, addEventListener: jest.fn(), removeEventListener: jest.fn() } } }) };
        const gpuState = new Map<string, unknown>([['READ_FRAMEBUFFER_BINDING', null], ['PIXEL_PACK_BUFFER_BINDING', null],
            ['PACK_ALIGNMENT', 4], ['PACK_ROW_LENGTH', 0], ['PACK_SKIP_ROWS', 0], ['PACK_SKIP_PIXELS', 0], ['READ_BUFFER', 'BACK']]);
        const gl: any = { canvas, drawingBufferWidth: 200, drawingBufferHeight: 100, isContextLost: () => false,
            getParameter: (key: string) => gpuState.get(key), checkFramebufferStatus: () => 'FRAMEBUFFER_COMPLETE',
            bindFramebuffer: (target: string, value: unknown) => gpuState.set('READ_FRAMEBUFFER_BINDING', value),
            bindBuffer: (target: string, value: unknown) => gpuState.set('PIXEL_PACK_BUFFER_BINDING', value),
            pixelStorei: (key: string, value: number) => gpuState.set(key, value),
            readPixels: jest.fn((x: number, y: number, w: number, h: number, f: unknown, t: unknown, out: Uint8Array) => out.set([20, 40, 60, 255])),
        };
        for (const key of ['READ_FRAMEBUFFER_BINDING', 'PIXEL_PACK_BUFFER_BINDING', 'READ_FRAMEBUFFER', 'PIXEL_PACK_BUFFER',
            'PACK_ALIGNMENT', 'PACK_ROW_LENGTH', 'PACK_SKIP_ROWS', 'PACK_SKIP_PIXELS', 'READ_BUFFER', 'BACK', 'FRAMEBUFFER_COMPLETE', 'RGBA', 'UNSIGNED_BYTE']) gl[key] = key;
        const listeners = new Map<string, Function>();
        const inputs = new Map<string, Function>();
        const input = { on: (event: string, callback: Function) => inputs.set(event, callback), off: (event: string, callback: Function) => { expect(inputs.get(event)).toBe(callback); inputs.delete(event); } };
        let currentScene = scene;
        const director = { getScene: () => currentScene, getTotalFrames: () => frame, root: { device: { gfxAPI: 1, gl, numDrawCalls: 3, numTris: 6 } },
            on: (event: string, callback: Function) => listeners.set(event, callback), off: (event: string) => listeners.delete(event) };
        const kinds = ['AFTER_SCENE_LAUNCH', 'BEFORE_DRAW', 'AFTER_RENDER', 'AFTER_DRAW'];
        const cc = { director, Director: Object.fromEntries(kinds.map(k => [`EVENT_${k}`, k])), game: { canvas }, Node,
            UITransform, Sprite, Label, Button, Canvas, Camera, Mask, Vec3, input, EventTouch, EventMouse,
            gfx: { API: { WEBGL2: 1, 1: 'WEBGL2' } }, VERSION: 'auto-test', js: { getClassName: (c: any) => c.constructor.__classname__ ?? c.constructor.name } };
        const sandbox: any = { crypto: { randomUUID }, Map, Set, Array, Uint8Array, setTimeout, clearTimeout,
            structuredClone: (v: unknown) => deserialize(serialize(v)), innerWidth: 200, innerHeight: 100, devicePixelRatio: 1 };
        const install = runInNewContext(source.replace(/^export /gm, '') + '\ninstallCocosPlaytest;', sandbox);
        const originalDispatch = Node.prototype.dispatchEvent;
        const originalEmit = Node.prototype.emit;
        const controller = install(cc, { buildId: 'auto-build' });
        const api = sandbox.__cocosPlaytest;
        function draw(render = true) { ++frame; listeners.get('BEFORE_DRAW')?.(); if (render) listeners.get('AFTER_RENDER')?.(); listeners.get('AFTER_DRAW')?.(); }
        async function observe() { const value = api.observe(); draw(); return value; }
        async function observeSelected(options: Record<string, unknown>) { const value = api.observeSelected(options); draw(); return value; }
        return { cc, api, sandbox, controller, observe, observeSelected, draw, inputs, listeners, scene, canvasNode, tileNode, tile, game, textNode, button, buttonNode,
            Node, Camera, Canvas, Mask, Sprite, Label, UITransform, EventTouch, EventMouse, gl, screenCamera, originalDispatch, originalEmit,
            get getterCalls() { return getterCalls; },
            replaceScene(next: Node) { currentScene = next; listeners.get('AFTER_SCENE_LAUNCH')?.(next); } };
    }

    it('reports an orthographic layout quad wholly inside the viewport without claiming unclipped glyph geometry', async () => {
        const h = harness();
        try {
            expect(h.screenCamera.projection).toBe(0);
            expect(h.cc.Camera.ProjectionType.ORTHO).toBe(0);
            const record = (await h.observe()).scene.byId['path:/Canvas/Board/Tile'];
            expect(record.screenGeometry.viewportClip).toMatchObject({ status: 'inside',
                bounds: { left: 90, top: 40, right: 110, bottom: 60 }, coverage: 1 });
            expect(record.screenBounds).toEqual({ left: 90, top: 40, right: 110, bottom: 60 });
        } finally { h.controller.dispose(); }
    });

    it('clips a partially offscreen orthographic node and measures the retained projected area', async () => {
        const h = harness();
        try {
            h.tileNode.worldPosition.x = 100;
            const record = (await h.observe()).scene.byId['path:/Canvas/Board/Tile'];
            expect(record.screenBounds).toEqual({ left: 190, top: 40, right: 210, bottom: 60 });
            expect(record.screenGeometry.viewportClip).toMatchObject({ status: 'partial',
                bounds: { left: 190, top: 40, right: 200, bottom: 60 }, coverage: .5 });
        } finally { h.controller.dispose(); }
    });

    it('clips the rotated quad area rather than its axis-aligned bounds', async () => {
        const h = harness();
        try {
            const transform = h.tileNode.getComponent(h.UITransform);
            transform.convertToWorldSpaceAR = (p: { x: number; y: number; z: number }) => ({
                x: 95 + (p.x - p.y) * Math.SQRT1_2,
                y: (p.x + p.y) * Math.SQRT1_2,
                z: p.z,
            });
            const clip = (await h.observe()).scene.byId['path:/Canvas/Board/Tile'].screenGeometry.viewportClip;
            expect(clip).toMatchObject({ status: 'partial', bounds: { right: 200 } });
            expect(clip.coverage).toBeCloseTo(1 - (10 * Math.SQRT2 - 5) ** 2 / 400, 3);
        } finally { h.controller.dispose(); }
    });

    it('reports a wholly outside layout without inventing a visible clipped bound', async () => {
        const h = harness();
        try {
            h.tileNode.worldPosition.x = 130;
            const clip = (await h.observe()).scene.byId['path:/Canvas/Board/Tile'].screenGeometry.viewportClip;
            expect(clip).toMatchObject({ status: 'outside', bounds: null, coverage: 0 });
        } finally { h.controller.dispose(); }
    });

    it('fails closed on perspective cameras instead of certifying viewport visibility from a 2D AABB', async () => {
        const h = harness();
        try {
            h.screenCamera.projection = h.cc.Camera.ProjectionType.PERSPECTIVE;
            const clip = (await h.observe()).scene.byId['path:/Canvas/Board/Tile'].screenGeometry.viewportClip;
            expect(clip).toMatchObject({ status: 'unavailable', bounds: null, coverage: null });
        } finally { h.controller.dispose(); }
    });

    it('marks failed projection unavailable rather than inside or outside', async () => {
        const h = harness();
        try {
            h.screenCamera.worldToScreen = () => ({ x: Number.NaN, y: 50 });
            const clip = (await h.observe()).scene.byId['path:/Canvas/Board/Tile'].screenGeometry.viewportClip;
            expect(clip).toMatchObject({ status: 'unavailable', bounds: null, coverage: null });
        } finally { h.controller.dispose(); }
    });

    it('reports mask ancestor identities without treating the node own mask as clipping itself', async () => {
        const h = harness();
        try {
            h.canvasNode.addComponent(new h.Mask());
            h.tileNode.parent!.addComponent(new h.UITransform());
            h.tileNode.parent!.addComponent(new h.Mask());
            h.tileNode.addComponent(new h.Mask());
            const byId = (await h.observe()).scene.byId;
            const ancestors = byId['path:/Canvas/Board/Tile'].screenGeometry.maskAncestors;
            expect(ancestors).toEqual(expect.arrayContaining(['path:/Canvas', 'path:/Canvas/Board']));
            expect(ancestors).toHaveLength(2);
            expect(ancestors).not.toContain('path:/Canvas/Board/Tile');
            expect(byId['path:/Canvas/Board/Tile/Text'].screenGeometry.maskAncestors).toEqual(
                expect.arrayContaining(['path:/Canvas', 'path:/Canvas/Board', 'path:/Canvas/Board/Tile']));
        } finally { h.controller.dispose(); }
    });

    it('discovers camera, paths, UUID aliases, own state and same-snapshot Component/Node references without game hooks', async () => {
        const h = harness();
        try {
            let getterCalled = false;
            Object.defineProperty(h.game, 'dangerous', { enumerable: true, get() { getterCalled = true; throw new Error('must not run'); } });
            (h.game.constructor as any).__values__.push('hiddenScore');
            Object.defineProperty(h.game, 'hiddenScore', { value: 42, enumerable: false });
            const snap = await h.observe();
            expect(getterCalled).toBe(false);
            expect(snap.scene.byId['path:/Canvas/Board/Tile']).toMatchObject({ namePath: '/Canvas/Board/Tile', sourceUuid: h.tileNode.uuid });
            expect(snap.scene.aliases[`uuid:${h.tileNode.uuid}`]).toBe('path:/Canvas/Board/Tile');
            expect(h.api.target('path:/Canvas/Reset')).toMatchObject({ runId: snap.runId, sceneGeneration: snap.scene.generation, x: 100, y: 50 });
            expect(h.api.target(`uuid:${h.buttonNode.uuid}`)).toMatchObject({ x: 100, y: 50 });
            const gameId = snap.gameplay.byType.Game[0], tileId = snap.gameplay.byType.Tile[0];
            expect(snap.gameplay.components[gameId].fields).toMatchObject({ score: 10, hiddenScore: 42, phase: 'playing', numberMatrix: [[{ componentId: tileId, nodeId: 'path:/Canvas/Board/Tile', type: 'Tile' }, null]] });
            expect(snap.gameplay.components[tileId].fields).toMatchObject({ _value: 2, text: { nodeId: 'path:/Canvas/Board/Tile/Text' } });
            expect(snap.gameplay.components[tileId].serializedFields).toContain('text');
            expect(h.getterCalls).toBe(0);
            expect(snap.coverage.state).toBe('custom-component-own-data');
            expect(snap.scene.byId['path:/Canvas']).not.toHaveProperty('children');
        } finally { h.controller.dispose(); }
    });

    it('samples automatically selected controls and dynamic renderers and exposes Label typography', async () => {
        const h = harness();
        try {
            const snap = await h.observe();
            const keys = Object.keys(snap.render.samples);
            expect(keys[0]).toBe('path:/Canvas/Reset::interior');
            expect(keys[1]).toBe('path:/Canvas/Board/Tile::interior');
            expect(snap.render.samples[keys[1]]).toMatchObject({ status: 'ok', owner: 'path:/Canvas/Board/Tile', composite: true, nodeIsolated: false });
            const label = snap.scene.byId['path:/Canvas/Board/Tile/Text'].components.find((c: any) => c.type === 'cc.Label');
            expect(label).toMatchObject({ text: '0', fontSize: 24, actualFontSize: 18, lineHeight: 28, fontFamily: 'Arial', horizontalAlign: 1, verticalAlign: 1, overflow: 2, enableWrapText: true });
        } finally { h.controller.dispose(); }
    });

    it('collects structural evidence without implicit pixel reads or UI tracing and preserves the legacy full observation', async () => {
        const h = harness(true);
        const batcher = {
            requestRenderTrace: jest.fn(() => 19),
            readRenderTrace: jest.fn(() => ({ status: 'complete', frame: h.cc.director.getTotalFrames(), submissions: [], truncated: false })),
        };
        Object.assign(h.cc.director.root, { batcher2D: batcher });
        try {
            h.inputs.get('keydown')?.({ keyCode: 37 });
            const structured = await h.observeSelected({ scene: true, samples: false, uiTrace: false });
            expect(structured).toMatchObject({ schemaVersion: 1, frame: 1, build: { buildId: 'auto-build' },
                scene: { byId: { 'path:/Canvas/Board/Tile/Text': { text: '0' } } },
                render: { backend: 'WEBGL2', samples: {}, uiTrace: { status: 'unavailable' } },
                coverage: { capture: { scene: true, samples: false, uiTrace: false, pixelReadbacks: 0 } },
            });
            expect(structured.events).toEqual(expect.arrayContaining([
                expect.objectContaining({ kind: 'input', detail: expect.objectContaining({ keyCode: 37 }) }),
            ]));
            expect(structured.evidence.capabilities).toMatchObject({
                'cocos.scene@1': { status: 'available' },
                'cocos.webgl2-framebuffer-samples@1': { status: 'unavailable', reason: 'not-requested' },
                'cocos.ui-submissions@1': { status: 'unavailable', reason: 'not-requested' },
            });
            expect(h.gl.readPixels).not.toHaveBeenCalled();
            expect(batcher.requestRenderTrace).not.toHaveBeenCalled();

            const full = await h.observe();
            expect(full).toMatchObject({ runId: structured.runId, frame: 2, build: structured.build,
                scene: { generation: structured.scene.generation }, render: { uiTrace: { status: 'complete', frame: 2 } },
            });
            expect(full.render.samples['path:/Canvas/Reset::interior']).toMatchObject({ status: 'ok' });
            expect(h.gl.readPixels).toHaveBeenCalled();
            expect(batcher.requestRenderTrace).toHaveBeenCalledTimes(1);
            expect(batcher.readRenderTrace).toHaveBeenCalledWith(19);
        } finally { h.controller.dispose(); }
    });

    it('reads explicit screen points independently of automatic samples and scene discovery', async () => {
        const h = harness();
        try {
            const observed = await h.observeSelected({ scene: false, samples: false, uiTrace: false,
                screenPoints: [{ id: 'background', x: 25, y: 30 }],
            });
            expect(observed.scene.tree).toBeNull();
            expect(observed.render.samples).toEqual({});
            expect(observed.render.screenSamples).toEqual({ background: expect.objectContaining({ status: 'ok',
                frame: observed.frame, sceneGeneration: observed.scene.generation, rgba: [20, 40, 60, 255],
                framebufferPx: { x: 25, y: 69 }, composite: true, nodeIsolated: false,
            }) });
            expect(h.gl.readPixels).toHaveBeenCalledTimes(1);
            expect(h.gl.readPixels).toHaveBeenCalledWith(25, 69, 1, 1, 'RGBA', 'UNSIGNED_BYTE', expect.any(Uint8Array));
            expect(observed.coverage.capture.pixelReadbacks).toBe(1);
        } finally { h.controller.dispose(); }
    });

    it('keeps a queued full observation independent of a selected observation', async () => {
        const h = harness();
        try {
            const lean = h.api.observeSelected({ scene: false, samples: false, uiTrace: false });
            const legacy = h.api.observe();
            h.draw();
            const selected = await lean;
            expect(selected.scene.tree).toBeNull();
            expect(h.gl.readPixels).not.toHaveBeenCalled();

            h.draw();
            const full = await legacy;
            expect(full.frame).toBeGreaterThan(selected.frame);
            expect(full.scene.tree).toMatchObject({ name: 'OldScene' });
            expect(full.render.samples['path:/Canvas/Reset::interior'].status).toBe('ok');
        } finally { h.controller.dispose(); }
    });

    it('records opt-in UI batches without requiring the scene snapshot or pixels', async () => {
        const h = harness();
        const batcher = {
            requestRenderTrace: jest.fn(() => 20),
            readRenderTrace: jest.fn(() => ({ status: 'complete', frame: h.cc.director.getTotalFrames(), submissions: [], truncated: false })),
        };
        Object.assign(h.cc.director.root, { batcher2D: batcher });
        try {
            const observed = await h.observeSelected({ scene: false, samples: false, uiTrace: true });
            expect(observed.scene.tree).toBeNull();
            expect(observed.render.uiTrace).toMatchObject({ status: 'complete', frame: observed.frame });
            expect(observed.evidence.capabilities['cocos.ui-submissions@1']).toEqual({ status: 'available', dataPath: '/render/uiTrace' });
            expect(batcher.requestRenderTrace).toHaveBeenCalledTimes(1);
            expect(batcher.readRenderTrace).toHaveBeenCalledWith(20);
            expect(h.gl.readPixels).not.toHaveBeenCalled();
        } finally { h.controller.dispose(); }
    });

    it('observes actual engine dispatch without adding UI listeners and retains return values and thrown exceptions', async () => {
        const h = harness();
        try {
            expect(h.buttonNode.on).not.toHaveBeenCalled();
            expect(h.buttonNode.dispatchEvent({ type: 'touch-end', bubbles: true })).toBe('original-dispatch-result');
            const originalError = new Error('original-handler-error');
            expect(() => h.buttonNode.dispatchEvent({ type: 'touch-start', throw: originalError })).toThrow(originalError);
            expect(h.buttonNode.emit('click')).toBe('original-emit-result');
            h.inputs.get('keydown')?.({ keyCode: 37, windowId: 0 });
            const snap = await h.observe();
            expect(snap.events).toEqual(expect.arrayContaining([
                expect.objectContaining({ kind: 'ui-input', detail: expect.objectContaining({ eventType: 'touch-end', nodeId: 'path:/Canvas/Reset', dispatchThrew: false }) }),
                expect.objectContaining({ kind: 'ui-input', detail: expect.objectContaining({ dispatchThrew: true }) }),
                expect.objectContaining({ kind: 'ui-event', detail: expect.objectContaining({ eventType: 'click' }) }),
                expect.objectContaining({ kind: 'input', detail: expect.objectContaining({ eventType: 'keydown', keyCode: 37 }) }),
            ]));
        } finally { h.controller.dispose(); }
        expect(h.Node.prototype.dispatchEvent).toBe(h.originalDispatch);
        expect(h.Node.prototype.emit).toBe(h.originalEmit);
        expect(h.inputs.size).toBe(0);
        expect(h.listeners.size).toBe(0);
    });

    it('reports lifecycle and engine overlays without claiming a fresh rendered frame', () => {
        const h = harness();
        try {
            (h.cc.game as any)._paused = true;
            (h.cc.director as any)._paused = false;
            (h.cc as any).profiler = { isShowingStats: () => true };
            const canvas: any = h.cc.game.canvas;
            canvas.ownerDocument = { visibilityState: 'hidden', hasFocus: () => false, activeElement: null };
            const status = h.api.status();
            expect(status.frame).toBe(0);
            expect(status.lifecycle).toEqual({ gamePaused: true, directorPaused: false, visibility: 'hidden', documentFocused: false, canvasFocused: false });
            expect(status.diagnosticOverlays).toEqual({ profilerStats: true, sceneGraphOwned: false });
            expect(status.pendingObservation).toBe(false);
            expect(h.cc.director.getTotalFrames()).toBe(0);
        } finally { h.controller.dispose(); }
    });

    it('identifies the actual connected keyboard canvas without focusing or mutating it', () => {
        const h = harness();
        try {
            const canvas: any = h.cc.game.canvas;
            canvas.id = 'RunningCanvas'; canvas.isConnected = true; canvas.focus = jest.fn();
            canvas.ownerDocument = { querySelectorAll: jest.fn(() => [{ id: 'OtherCanvas' }, canvas]) };
            expect(h.api.inputSurface()).toMatchObject({ id: 'RunningCanvas', canvasIndex: 1, tagName: 'CANVAS', frame: 0, runId: expect.any(String) });
            expect(canvas.focus).not.toHaveBeenCalled();
            canvas.isConnected = false;
            expect(h.api.inputSurface()).toBeNull();
        } finally { h.controller.dispose(); }
    });

    it('labels a production engine backend whose enum has forward mappings only', async () => {
        const h = harness();
        try {
            delete (h.cc.gfx.API as Record<string, unknown>)['1'];
            const snapshot = await h.observe();
            expect(snapshot.render.backend).toBe('WEBGL2');
            expect(snapshot.render.samples['path:/Canvas/Reset::interior'].status).toBe('ok');
        } finally { h.controller.dispose(); }
    });

    it('keeps canonical paths stable across scene rename and disambiguates duplicate siblings without caching old instances', async () => {
        const h = harness();
        try {
            const original = await h.observe();
            h.scene.name = 'Renamed';
            expect((await h.observe()).scene.byId['path:/Canvas/Reset']).toBeDefined();
            const duplicate = h.canvasNode.add(new h.Node('Reset')); duplicate.addComponent(new h.UITransform());
            const next = await h.observe();
            expect(next.scene.byId['path:/Canvas/Reset[0]']).toBeDefined();
            expect(next.scene.byId['path:/Canvas/Reset[1]']).toBeDefined();
            expect(h.api.target('path:/Canvas/Reset')).toBeNull();
            const newScene = new h.Node('Replacement');
            h.replaceScene(newScene);
            const replacement = await h.observe();
            expect(replacement.scene.generation).toBeGreaterThan(original.scene.generation);
            expect(h.api.target(`uuid:${h.buttonNode.uuid}`)).toBeNull();
        } finally { h.controller.dispose(); }
    });

    it('returns unavailable pixels and coordinates when no screen camera can project a discovered UI node', async () => {
        const h = harness();
        try {
            h.screenCamera.enabledInHierarchy = false;
            const snap = await h.observe();
            expect(h.api.target('path:/Canvas/Reset')).toBeNull();
            expect(snap.render.samples['path:/Canvas/Reset::interior']).toMatchObject({ status: 'unavailable', reason: 'camera-not-rendering-to-game-canvas' });
            expect(snap.render.samples['path:/Canvas/Reset::interior']).not.toHaveProperty('rgba');
        } finally { h.controller.dispose(); }
    });

    it('limits discovery and sample count while prioritizing a dynamic tile above many static renderers', async () => {
        const h = harness();
        try {
            for (let i = 0; i < 300; i++) { const n = h.canvasNode.add(new h.Node(`Background${i}`)); n.addComponent(new h.UITransform()); n.addComponent(new h.Sprite()); }
            const snap = await h.observe();
            expect(snap.scene.truncated).toBe(true);
            expect(snap.coverage.metrics.nodesVisited).toBeLessThanOrEqual(256);
            expect(Object.keys(snap.render.samples)).toHaveLength(16);
            expect(Object.keys(snap.render.samples)[1]).toBe('path:/Canvas/Board/Tile::interior');
            expect(snap.render.regionsTruncated).toBe(true);
            expect(snap.render.sampleSelection.candidateCount).toBeGreaterThan(16);
            expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThan(1024 * 1024);
        } finally { h.controller.dispose(); }
    });

    it('selects each node nearest Canvas camera and does not replace a later instrumentation wrapper during cleanup', async () => {
        const h = harness();
        try {
            const otherCanvas = h.scene.add(new h.Node('SecondCanvas'));
            const otherCamera = otherCanvas.add(new h.Node('Camera')).addComponent(new h.Camera());
            otherCamera.worldToScreen = () => ({ x: 125, y: 40 });
            const canvas = otherCanvas.addComponent(new h.Canvas()); canvas.cameraComponent = otherCamera;
            const control = otherCanvas.add(new h.Node('Control')); control.addComponent(new h.UITransform());
            await h.observe();
            expect(h.api.target('path:/SecondCanvas/Control')).toMatchObject({ x: 125, y: 60 });
            expect(h.api.target('path:/Canvas/Reset')).toMatchObject({ x: 100, y: 50 });
            const wrapper = function () { return 'later-owner-wrapper'; };
            h.Node.prototype.dispatchEvent = wrapper;
            h.controller.dispose();
            expect(h.Node.prototype.dispatchEvent).toBe(wrapper);
        } finally { h.controller.dispose(); }
    });

    it('enforces aggregate observation size without discarding selected own-data gameplay first', async () => {
        const h = harness();
        try {
            for (let i = 0; i < 90; i++) {
                const node = h.canvasNode.add(new h.Node(`LargeText${i}`)); node.addComponent(new h.UITransform());
                for (let j = 0; j < 12; j++) { const label = node.addComponent(new h.Label()); label.string = '界'.repeat(512); }
            }
            const snap = await h.observe();
            expect(snap.coverage.metrics.snapshotTruncated).toBe(true);
            expect(snap.scene.truncated).toBe(true);
            expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThan(1024 * 1024);
            const gameId = snap.gameplay.byType.Game[0];
            expect(snap.gameplay.components[gameId].fields.score).toBe(10);
        } finally { h.controller.dispose(); }
    });


    it('records global-only touch coordinates and IDs, samples moves, and treats engine location failures as unavailable', async () => {
        const h = harness();
        try {
            const start = new h.EventTouch(11, 22, 7);
            // An instance override is project code; only the known engine method
            // is used while observing trusted EventTouch coordinates.
            start.getLocation = () => { throw new Error('project override must not execute'); };
            h.inputs.get('touch-start')?.(start);
            for (let i = 0; i < 3; i++) h.inputs.get('touch-move')?.(new h.EventTouch(20 + i, 30, 7, 'touch-move'));
            h.draw();
            h.inputs.get('touch-move')?.(new h.EventTouch(42, 50, 7, 'touch-move'));
            h.inputs.get('touch-end')?.(new h.EventTouch(45, 55, 7, 'touch-end'));
            const invalid = new h.EventTouch(0, 0, 7, 'touch-cancel'); invalid.fail = true;
            expect(() => h.inputs.get('touch-cancel')?.(invalid)).not.toThrow();
            const snap = await h.observe();
            expect(snap.events).toEqual(expect.arrayContaining([
                expect.objectContaining({ kind: 'input', detail: expect.objectContaining({ eventType: 'touch-start', touchId: 7, location: { status: 'ok', x: 11, y: 22, space: 'cocos-window-bottom-left' } }) }),
                expect.objectContaining({ kind: 'input', detail: expect.objectContaining({ eventType: 'touch-end', touchId: 7 }) }),
                expect.objectContaining({ kind: 'input', detail: expect.objectContaining({ eventType: 'touch-cancel', location: { status: 'unavailable', reason: 'engine-event-location-failed' } }) }),
            ]));
            expect(snap.events.filter((e: any) => e.detail.eventType === 'touch-move')).toHaveLength(2);
            expect(snap.coverage.input.moveEventsOmitted).toBe(2);
        } finally { h.controller.dispose(); }
    });

    it('registers independent major versions and uses same-frame metadata without copying built-in data', async () => {
        const h = harness();
        try {
            const read = jest.fn((context) => {
                expect(Object.isFrozen(context)).toBe(true);
                return Object.assign(Object.create(null), context, { spacing: 16 });
            });
            const unregister = h.api.registerEvidenceProvider('example.layout@1', read);
            h.controller.registerEvidenceProvider('example.layout@2', () => [16, 20]);
            expect(read).not.toHaveBeenCalled();
            const first = await h.observe();
            expect(first.evidence).toMatchObject({ schemaVersion: 1, capabilities: {
                'cocos.scene@1': { status: 'available', dataPath: '/scene' },
                'cocos.gameplay@1': { status: 'available', dataPath: '/gameplay' },
                'cocos.webgl2-framebuffer-samples@1': { status: 'available', dataPath: '/render/samples' },
                'cocos.ui-submissions@1': { status: 'unavailable' },
                'cocos.webgl2-point-trace@1': { status: 'unavailable', reason: 'pixel-trace-not-requested' },
                'example.layout@1': { status: 'available', dataPath: '/evidence/data/example.layout@1' },
                'example.layout@2': { status: 'available', dataPath: '/evidence/data/example.layout@2' },
            } });
            expect(first.evidence.data).toEqual({ 'example.layout@1': { frame: first.frame, sceneGeneration: first.scene.generation, spacing: 16 }, 'example.layout@2': [16, 20] });
            expect(read).toHaveBeenCalledTimes(1);
            unregister();
            expect((await h.observe()).evidence.capabilities['example.layout@1']).toBeUndefined();
            h.api.registerEvidenceProvider('example.layout@1', () => null);
            unregister();
            const reRegistered = await h.observe();
            expect(reRegistered.evidence.data['example.layout@1']).toBeNull();
            expect(read).toHaveBeenCalledTimes(1);
        } finally { h.controller.dispose(); }
    });

    it('isolates failed, invalid and oversized providers from existing observation fields', async () => {
        const h = harness();
        try {
            const baseline = await h.observe();
            expect(() => h.api.registerEvidenceProvider('layout', () => 0)).toThrow(/namespaced versioned ID/);
            expect(() => h.api.registerEvidenceProvider('cocos.scene@1', () => 0)).toThrow(/already registered/);
            h.api.registerEvidenceProvider('example.partial@1', () => 'x'.repeat(2200));
            h.api.registerEvidenceProvider('example.budget@1', () => ['\0'.repeat(2048), '\0'.repeat(2048)]);
            h.api.registerEvidenceProvider('example.failed@1', () => { throw new Error('private message'); });
            h.api.registerEvidenceProvider('example.missing@1', () => undefined);
            const asyncRejected = runInNewContext('() => Promise.reject(new Error("async must not reject the replay"))', h.sandbox);
            h.api.registerEvidenceProvider('example.async@1', asyncRejected);
            expect(() => h.api.registerEvidenceProvider('example.failed@1', () => 0)).toThrow(/already registered/);

            const actual = await h.observe();
            expect(actual.scene).toEqual(baseline.scene);
            expect(actual.gameplay).toEqual(baseline.gameplay);
            expect(actual.coverage).toEqual(baseline.coverage);
            expect(actual.evidence.capabilities).toMatchObject({
                'example.partial@1': { status: 'partial', reason: 'provider-data-truncated' },
                'example.budget@1': { status: 'unavailable', reason: 'provider-payload-budget' },
                'example.failed@1': { status: 'unavailable', reason: 'provider-read-failed' },
                'example.missing@1': { status: 'unavailable', reason: 'provider-returned-unsupported-value' },
                'example.async@1': { status: 'unavailable', reason: 'provider-returned-unsupported-value' },
            });
            expect(actual.evidence.data).toEqual({ 'example.partial@1': 'x'.repeat(1024) });
            expect(JSON.stringify(actual.evidence)).not.toContain('private message');
            expect(JSON.stringify(actual.evidence).length).toBeLessThanOrEqual(16384);
        } finally { h.controller.dispose(); }
    });

    it('admits the full supported set of large providers without registration-order starvation', async () => {
        const ids = Array.from({ length: 8 }, (_, index) => `example.${'payload'.repeat(8)}-${index}-${'x'.repeat(6)}@999999`);
        for (const order of [ids, [...ids].reverse()]) {
            const h = harness();
            try {
                for (const id of order) h.api.registerEvidenceProvider(id, () => '\0'.repeat(230));
                expect(() => h.api.registerEvidenceProvider('example.ninth@1', () => 0)).toThrow(/provider limit/);
                const actual = await h.observe();
                expect(Object.keys(actual.evidence.data).sort()).toEqual([...ids].sort());
                for (const id of ids) expect(actual.evidence.capabilities[id].status).toBe('available');
                expect(JSON.stringify(actual.evidence).length).toBeLessThanOrEqual(16384);
            } finally { h.controller.dispose(); }
        }
    });

    it('reports the difference between an input journal window and a complete retained history', async () => {
        const h = harness(true);
        try {
            const baseline = await h.observe();
            expect(baseline.evidence.capabilities['cocos.input-events@1']).toEqual({ status: 'available', dataPath: '/events' });
            for (let i = 0; i < 61; i++) h.controller.record('test-input-event');
            const actual = await h.observe();
            expect(actual.events).toHaveLength(60);
            expect(actual.evidence.capabilities['cocos.input-events@1']).toEqual({ status: 'partial', dataPath: '/events', reason: 'input-event-history-truncated' });
        } finally { h.controller.dispose(); }
    });

    class CocosPlaytestTarget {
        static __classname__ = 'CocosPlaytestTarget';
        node?: ReturnType<typeof harness>['buttonNode'];
        constructor(public targetId: string) {}
    }
    const entityCapability = 'cocos.scene-entity@1';
    async function observeTargets(h: ReturnType<typeof harness>, ...scopes: string[]) {
        const pending = h.api.observeScoped({ queries: scopes.map((scope) => ({ capability: entityCapability, scope })) });
        h.draw();
        return pending;
    }

    it('reads scoped targets without collecting all node properties and still detects duplicate identities', async () => {
        const h = harness(true);
        const scope = 'target:match.reset';
        const selector = { scene: false, samples: false, uiTrace: false,
            queries: [{ capability: entityCapability, scope, fields: ['text'] }],
        };
        const readUnrelatedTransform = jest.fn(() => { throw new Error('unrelated node properties should not be collected'); });
        try {
            h.buttonNode.addComponent(new CocosPlaytestTarget('match.reset'));
            h.buttonNode.addComponent(new h.Label()).string = 'Restart';
            Object.defineProperty(h.tileNode, 'worldPosition', { get: readUnrelatedTransform });
            h.buttonNode.emit('click');
            const selected = await h.observeSelected(selector);
            expect(selected.scene).toMatchObject({ tree: null, byId: {} });
            for (const capability of ['cocos.scene@1', 'cocos.gameplay@1', 'cocos.interaction@1']) {
                expect(selected.evidence.capabilities[capability]).toMatchObject({ status: 'unavailable', reason: 'not-requested' });
            }
            expect(selected.evidence.scopedData[scope][entityCapability]).toEqual({ text: 'Restart' });
            expect(selected.events).toEqual(expect.arrayContaining([
                expect.objectContaining({ kind: 'ui-event', detail: expect.objectContaining({ eventType: 'click', authoredTargetId: scope }) }),
            ]));
            expect(h.api.target(scope)).toMatchObject({ runId: selected.runId, frame: selected.frame,
                sceneGeneration: selected.scene.generation, x: 100, y: 50,
            });

            const unrelated = h.scene.add(new h.Node('Unrelated'));
            for (let index = 0; index < 270; index++) unrelated.add(new h.Node(`Decor-${index}`));
            unrelated.add(new h.Node('Duplicate')).addComponent(new CocosPlaytestTarget('match.reset'));
            const duplicate = await h.observeSelected(selector);
            expect(duplicate.evidence.scopes[scope][entityCapability]).toEqual({ status: 'unavailable', reason: 'stable-target-ambiguous' });
            expect(duplicate.evidence.scopedData[scope]).toBeUndefined();
            expect(readUnrelatedTransform).not.toHaveBeenCalled();
            expect(h.gl.readPixels).not.toHaveBeenCalled();
        } finally { h.controller.dispose(); }
    });

    it('reads and resolves the same authored ID beyond the legacy budget after rename and reparent', async () => {
        const h = harness();
        const scope = 'target:match.reset';
        try {
            const overflow = new h.Node('Unrelated');
            for (let i = 0; i < 270; i++) overflow.add(new h.Node(`Decor-${i}`));
            const { scene, buttonNode, canvasNode } = h;
            scene.add(overflow);
            scene.children.unshift(scene.children.pop()!);
            buttonNode.addComponent(new CocosPlaytestTarget('match.reset'));
            buttonNode.addComponent(new h.Label()).string = 'Restart';
            const first = await observeTargets(h, scope);
            expect(first.evidence.capabilities['cocos.scene@1'].status).toBe('partial');
            expect(first.scene.byId['path:/Canvas/Reset']).toBeUndefined();
            expect(first.evidence.scopes[scope][entityCapability]).toEqual({ status: 'available',
                dataPath: `/evidence/scopedData/${scope}/${entityCapability}` });
            expect(first.evidence.scopedData[scope][entityCapability]).toMatchObject({ id: scope, name: 'Reset', active: true,
                text: 'Restart', interactable: true, worldPosition: [0, 0, 0] });
            expect(h.api.target(scope)).toMatchObject({ x: 100, y: 50, runId: first.runId, frame: first.frame, sceneGeneration: first.scene.generation });

            let menu = canvasNode.add(new h.Node('PauseMenu'));
            for (let i = 0; i < 13; i++) menu = menu.add(new h.Node(`Nested-${i}`));
            canvasNode.children.splice(canvasNode.children.indexOf(buttonNode), 1);
            menu.add(buttonNode);
            buttonNode.name = 'RestartAction';
            buttonNode.worldPosition.x = 18;
            const moved = await observeTargets(h, scope);
            expect(moved.frame).toBeGreaterThan(first.frame);
            expect(moved.evidence.scopedData[scope][entityCapability]).toMatchObject({ id: scope, name: 'RestartAction',
                text: 'Restart', worldPosition: [18, 0, 0] });
            expect(h.api.target(scope)).toMatchObject({ x: 118, y: 50, frame: moved.frame });
            expect(first.evidence.scopedData[scope][entityCapability].name).toBe('Reset');
            expect((await h.observe()).evidence.scopes).toBeUndefined();
        } finally { h.controller.dispose(); }
    });

    it('refuses a duplicate outside the discovery budget and distinguishes a missing target', async () => {
        const h = harness();
        const duplicate = 'target:match.reset';
        const missing = 'target:match.missing';
        try {
            h.buttonNode.addComponent(new CocosPlaytestTarget('match.reset'));
            const overflow = h.canvasNode.add(new h.Node('Unrelated'));
            for (let i = 0; i < 270; i++) overflow.add(new h.Node(`Decor-${i}`));
            const other = overflow.add(new h.Node('AnotherReset'));
            other.addComponent(new h.UITransform());
            other.addComponent(new CocosPlaytestTarget('match.reset'));
            const invalidMarker = other.addComponent(new CocosPlaytestTarget('match.missing'));
            const getter = jest.fn(() => 'match.missing');
            Object.defineProperty(invalidMarker, 'targetId', { get: getter, enumerable: true });

            const observed = await observeTargets(h, duplicate, missing);
            expect(observed.evidence.scopes[duplicate][entityCapability]).toEqual({ status: 'unavailable', reason: 'stable-target-ambiguous' });
            expect(observed.evidence.scopes[missing][entityCapability]).toEqual({ status: 'unavailable', reason: 'stable-target-missing' });
            expect(observed.evidence.scopedData[duplicate]?.[entityCapability]).toBeUndefined();
            expect(h.api.target(duplicate)).toBeNull();
            expect(h.api.target(missing)).toBeNull();
            expect(getter).not.toHaveBeenCalled();

            overflow.children.splice(overflow.children.indexOf(other), 1);
            other.parent = null;
            expect((await observeTargets(h, duplicate)).evidence.scopes[duplicate][entityCapability].status).toBe('available');
            h.replaceScene(new h.Node('AnotherScene'));
            expect((await observeTargets(h, duplicate)).evidence.scopes[duplicate][entityCapability]).toMatchObject({ reason: 'stable-target-missing' });
        } finally { h.controller.dispose(); }
    });

    it('reads only requested fields even when other components exceed the scene budget', async () => {
        const h = harness();
        const scope = 'target:match.reset';
        try {
            h.buttonNode.addComponent(new CocosPlaytestTarget('match.reset'));
            h.buttonNode.addComponent(new h.Label()).string = 'Restart';
            for (let index = 0; index < 20; index++) h.buttonNode.addComponent(new CocosPlaytestTarget(''));
            const pending = h.api.observeScoped({ queries: [
                { capability: entityCapability, scope, fields: ['text'] },
                { capability: entityCapability, scope, fields: ['active'] },
            ] });
            h.draw();
            const observed = await pending;
            expect(observed.evidence.capabilities['cocos.scene@1'].status).toBe('partial');
            expect(observed.evidence.scopes[scope][entityCapability].status).toBe('available');
            expect(observed.evidence.scopedData[scope][entityCapability]).toEqual({ active: true, text: 'Restart' });
        } finally { h.controller.dispose(); }
    });

    it('fails closed when a complete scan is impossible even if a matching ID was discovered early', async () => {
        const h = harness();
        const scope = 'target:match.reset';
        try {
            h.buttonNode.addComponent(new CocosPlaytestTarget('match.reset'));
            const overflow = h.canvasNode.add(new h.Node('Unrelated'));
            for (let i = 0; i < 16384; i++) overflow.add(new h.Node(`Decor-${i}`));
            const observed = await observeTargets(h, scope);
            expect(observed.evidence.scopes[scope][entityCapability]).toEqual({ status: 'unavailable', reason: 'stable-target-index-limit' });
            expect(h.api.target(scope)).toBeNull();
        } finally { h.controller.dispose(); }
    });

});
