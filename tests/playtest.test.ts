import { createHash, randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { serialize, deserialize } from 'node:v8';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { applySourceEdits, readSourceState, runPlaytest } from '../src/lib/playtest';
import type { PlaytestProjectConfig } from '../src/lib/playtest';
import * as playtest from '../src/lib/playtest';
import { Command } from 'commander';
import { PlaytestCommand } from '../src/commands/playtest';
import { observationExpression, planGoalCapture, validateGoal } from '../src/lib/playtest/browser';

const INITIAL: Record<string, string> = {
    'assets/logic.ts': 'export const gateThreshold = 4;\n',
    'assets/ui.ts': 'export const gateCaption = "能量门关闭";\n',
    'assets/rules.json': '{"startingEnergy":0}\n',
};
const sha256 = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');

describe('playtest source repair and early validation', () => {
    let root = '';
    let project = '';
    let config: PlaytestProjectConfig;

    beforeEach(async () => {
        // macOS tmpdir may contain a /var symlink. The implementation deliberately
        // rejects symlink aliases, so the fixture uses its actual canonical root.
        root = await realpath(await mkdtemp(join(tmpdir(), 'cocos-playtest-source-test-')));
        project = join(root, 'project');
        for (const [name, content] of Object.entries(INITIAL)) {
            await mkdir(dirname(join(project, name)), { recursive: true });
            await writeFile(join(project, name), content);
        }
        config = {
            schemaVersion: 1,
            webRoot: 'web',
            sourceFiles: Object.keys(INITIAL),
            editableFiles: ['assets/logic.ts', 'assets/ui.ts'],
            build: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
        };
    });

    afterEach(async () => {
        if (root) await rm(root, { recursive: true, force: true });
        root = '';
    });

    async function expectSources(contents: Record<string, string> = INITIAL) {
        for (const [name, expected] of Object.entries(contents)) {
            expect(await readFile(join(project, name), 'utf8')).toBe(expected);
        }
        // A rejected batch must not leave replacement or staging files behind.
        expect((await readdir(join(project, 'assets'))).sort()).toEqual(['logic.ts', 'rules.json', 'ui.ts']);
    }

    it('applies a complete source batch, preserves protected inputs, and updates content hashes', async () => {
        const before = await readSourceState(project, config);
        for (const [name, content] of Object.entries(INITIAL)) {
            expect(before.files[name]).toEqual({ content, sha256: sha256(content) });
        }
        const next: Record<string, string> = {
            ...INITIAL,
            'assets/logic.ts': 'export const gateThreshold = 3;\n',
            'assets/ui.ts': 'export const gateCaption = "能量门已打开";\n',
        };
        await applySourceEdits(project, config, config.editableFiles.map((path) => ({
            path,
            beforeSha256: before.files[path].sha256,
            content: next[path],
        })), before);

        await expectSources(next);
        const after = await readSourceState(project, config);
        expect(after.buildId).not.toBe(before.buildId);
        for (const [name, content] of Object.entries(next)) {
            expect(after.files[name]).toEqual({ content, sha256: sha256(content) });
        }
        expect(await readSourceState(project, { ...config, sourceFiles: [...config.sourceFiles].reverse() })).toEqual(after);
    });

    it('rejects a stale hash in the second edit without applying the first edit', async () => {
        const before = await readSourceState(project, config);
        await expect(applySourceEdits(project, config, [
            { path: 'assets/logic.ts', beforeSha256: before.files['assets/logic.ts'].sha256, content: 'first candidate\n' },
            { path: 'assets/ui.ts', beforeSha256: '0'.repeat(64), content: 'stale candidate\n' },
        ], before)).rejects.toThrow(/stale source repair/i);

        await expectSources();
        expect(await readSourceState(project, config)).toEqual(before);
    });

    it('rejects a protected source edit without applying an earlier allowed edit', async () => {
        const before = await readSourceState(project, config);
        await expect(applySourceEdits(project, config, [
            { path: 'assets/logic.ts', beforeSha256: before.files['assets/logic.ts'].sha256, content: 'allowed candidate\n' },
            { path: 'assets/rules.json', beforeSha256: before.files['assets/rules.json'].sha256, content: '{"startingEnergy":3}\n' },
        ], before)).rejects.toThrow(/non-editable/i);

        await expectSources();
        expect(await readSourceState(project, config)).toEqual(before);
    });

    it('rejects a directory symlink escaping the project for both discovery and repair', async () => {
        const before = await readSourceState(project, config);
        const outside = join(root, 'outside');
        const externalContent = 'export const owner = "another project";\n';
        await mkdir(outside);
        await writeFile(join(outside, 'external.ts'), externalContent);
        // A junction exercises the same containment property without requiring
        // Windows file-symlink privileges. POSIX uses a directory symlink.
        await symlink(outside, join(project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
        const linkedConfig = {
            ...config,
            sourceFiles: [...config.sourceFiles, 'linked/external.ts'],
            editableFiles: [...config.editableFiles, 'linked/external.ts'],
        };
        await expect(readSourceState(project, linkedConfig)).rejects.toThrow(/symlinks are not allowed/i);
        await expect(applySourceEdits(project, linkedConfig, [
            { path: 'assets/logic.ts', beforeSha256: before.files['assets/logic.ts'].sha256, content: 'candidate\n' },
            { path: 'linked/external.ts', beforeSha256: sha256(externalContent), content: 'overwrite outside\n' },
        ], before)).rejects.toThrow(/symlinks are not allowed/i);

        await expectSources();
        expect(await readFile(join(outside, 'external.ts'), 'utf8')).toBe(externalContent);
    });

    it('rejects a repair when another declared input changed, retaining that concurrent change', async () => {
        const before = await readSourceState(project, config);
        const concurrent = { ...INITIAL, 'assets/rules.json': '{"startingEnergy":1}\n' };
        await writeFile(join(project, 'assets/rules.json'), concurrent['assets/rules.json']);

        await expect(applySourceEdits(project, config, [
            { path: 'assets/logic.ts', beforeSha256: before.files['assets/logic.ts'].sha256, content: 'candidate\n' },
        ], before)).rejects.toThrow(/project changed/i);

        await expectSources(concurrent);
        expect((await readSourceState(project, config)).buildId).not.toBe(before.buildId);
    });

    it('rejects an empty goal before spawning even a valid project build', async () => {
        const sentinel = join(root, 'build-was-spawned');
        const configPath = join(project, 'playtest.config.json');
        const goalPath = join(root, 'empty-goal.json');
        const output = join(root, 'evidence');
        await mkdir(join(project, 'web'));
        await writeFile(join(project, 'web', 'index.html'), '<!doctype html><title>Unused</title>');
        await writeFile(configPath, JSON.stringify({
            ...config,
            build: {
                command: process.execPath,
                args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "build ran")', sentinel],
                timeoutMs: 5000,
            },
        }));
        await writeFile(goalPath, JSON.stringify({ schemaVersion: 1, viewport: { width: 960, height: 640 }, steps: [] }));

        await expect(runPlaytest({ project, config: configPath, goal: goalPath, output })).rejects.toThrow(/goal needs 1-100 steps/i);

        await expect(access(sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
        await expectSources();
    });

    it('does not request an engine patch when the baseline fails to build', async () => {
        const mailbox = join(root, 'mailbox');
        const output = join(root, 'engine-build-failure');
        const configPath = join(project, 'playtest.config.json');
        const goalPath = join(root, 'goal.json');
        await mkdir(mailbox);
        await writeFile(configPath, JSON.stringify({ ...config,
            repairGate: { owner: 'engine', step: 'draw', path: 'render.uiTrace.frame' },
            build: { command: process.execPath, args: ['-e', 'process.exit(3)'], timeoutMs: 5000 },
        }));
        await writeFile(goalPath, JSON.stringify({ schemaVersion: 1, viewport: { width: 960, height: 640 },
            steps: [{ id: 'draw', expect: [{ path: 'render.uiTrace.frame', equals: 1 }] }] }));
        const result = await runPlaytest({ project, config: configPath, goal: goalPath, output, iterate: true, mailbox, maxRounds: 2 });
        expect(result).toMatchObject({ status: 'error', reason: 'engine-repair-gate-not-matched' });
        expect(await readdir(mailbox)).toEqual([]);
        await expectSources();
    });

    it('sends a build-command diagnostic to the repair mailbox and stops when repair is unavailable', async () => {
        const mailbox = join(root, 'mailbox');
        const output = join(root, 'build-failure-evidence');
        const configPath = join(project, 'playtest.config.json');
        const goalPath = join(root, 'goal.json');
        const diagnostic = 'SyntaxError: Unexpected token in assets/logic.ts';
        await mkdir(mailbox);
        await writeFile(configPath, JSON.stringify({
            ...config,
            build: { command: process.execPath, args: ['-e', `process.stderr.write(${JSON.stringify(diagnostic)}); process.exit(3)`], timeoutMs: 5000 },
        }));
        const goal = { schemaVersion: 1, viewport: { width: 960, height: 640 },
            steps: [{ id: 'ready', expect: [{ path: 'gameplay.started', equals: true }] }] };
        await writeFile(goalPath, JSON.stringify(goal));
        const running = runPlaytest({ project, config: configPath, goal: goalPath, output, iterate: true, mailbox, maxRounds: 2 });
        let settled = false;
        void running.then(() => { settled = true; }, () => { settled = true; });
        let request: any;
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
            try {
                request = JSON.parse(await readFile(join(mailbox, 'request-1.json'), 'utf8'));
                break;
            } catch (error: any) {
                // The reader can observe the newly opened file before the small
                // JSON write completes; retry that partial publication too.
                if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
                if (settled) break;
                await delay(20);
            }
        }
        if (!request) {
            // If the coordinator stopped early, show its real result instead of
            // claiming a browser failure or waiting for a nonexistent mailbox.
            if (settled) throw new Error(`Build failure did not request repair: ${JSON.stringify(await running)}`);
            throw new Error('Timed out waiting for build-failure repair request');
        }
        // Unblock the coordinator before asserting feedback so a useful test
        // failure cannot leave it waiting for the full mailbox timeout.
        await writeFile(join(mailbox, 'response-1.json'), JSON.stringify({ requestId: request.requestId, edits: null }));
        const result = await running;

        expect(request.feedback).toMatchObject({ status: 'error', failure: { kind: 'build-command' } });
        expect(request.feedback.diagnostics).toContain(diagnostic);
        expect(request.feedback.diagnostics.length).toBeLessThanOrEqual(16384);
        expect(Object.keys(request.sources).sort()).toEqual([...config.editableFiles].sort());
        expect(request.goal).toEqual(goal);
        expect(result).toMatchObject({ status: 'stopped', reason: 'repair-unavailable' });
        expect(result.rounds).toHaveLength(1);
        expect((JSON.parse(await readFile(join(output, 'iteration.json'), 'utf8'))).reason).toBe('repair-unavailable');
        await expectSources();
    });

    it('runs a configured external repair process with an automatic mailbox after a build failure', async () => {
        const output = join(root, 'external-repair-evidence');
        const configPath = join(project, 'playtest.config.json');
        const goalPath = join(root, 'goal.json');
        const adapterReceipt = join(root, 'adapter-receipt.json');
        const repairScript = [
            'const fs = require("node:fs");',
            'const request = JSON.parse(fs.readFileSync(process.env.COCOS_PLAYTEST_REQUEST, "utf8"));',
            'fs.writeFileSync(process.argv[1], JSON.stringify({cwd:process.cwd(), project:process.env.COCOS_PLAYTEST_PROJECT, round:process.env.COCOS_PLAYTEST_ROUND, request:process.env.COCOS_PLAYTEST_REQUEST, response:process.env.COCOS_PLAYTEST_RESPONSE, requestId:request.requestId, feedback:request.feedback}));',
            'fs.writeFileSync(process.env.COCOS_PLAYTEST_RESPONSE, JSON.stringify({requestId:request.requestId, edits:null}));',
            'process.stdout.write("adapter-completed");',
        ].join('\n');
        await writeFile(configPath, JSON.stringify({
            ...config,
            build: { command: process.execPath, args: ['-e', 'process.stderr.write("SyntaxError: broken candidate"); process.exit(3)'], timeoutMs: 5000 },
            repair: { command: process.execPath, args: ['-e', repairScript, adapterReceipt], timeoutMs: 5000 },
        }));
        await writeFile(goalPath, JSON.stringify({ schemaVersion: 1, viewport: { width: 960, height: 640 },
            steps: [{ id: 'ready', expect: [{ path: 'gameplay.started', equals: true }] }] }));

        const result = await runPlaytest({ project, config: configPath, goal: goalPath, output, iterate: true, maxRounds: 2 });

        expect(result).toMatchObject({ status: 'stopped', reason: 'repair-unavailable' });
        expect(result.rounds).toHaveLength(1);
        const receipt = JSON.parse(await readFile(adapterReceipt, 'utf8'));
        expect(receipt).toMatchObject({ cwd: project, project, round: '1',
            request: join(output, 'repair-mailbox', 'request-1.json'),
            response: join(output, 'repair-mailbox', 'response-1.json'),
            feedback: { status: 'error', failure: { kind: 'build-command' } },
        });
        expect(receipt.feedback.diagnostics).toContain('SyntaxError: broken candidate');
        const response = JSON.parse(await readFile(receipt.response, 'utf8'));
        expect(response).toEqual({ requestId: receipt.requestId, edits: null });
        expect(await readFile(join(output, 'round-1', 'repair.log'), 'utf8')).toContain('adapter-completed');
        await expectSources();
    });
});


// Run the browser adapter without rendering mocks that claim visual correctness.
// Its event/frame, readback-failure and cleanup contract is testable in Node;
// the separately executed browser scenario owns actual Cocos/GPU acceptance.
describe('playtest browser runtime contract', () => {
    function harness(source: string) {
        class UITransform {
            anchorX = 0.5; anchorY = 0.5; width = 10; height = 10;
            convertToWorldSpaceAR(p: unknown) { return p; }
        }
        class Label { string = 'Gate open'; enabledInHierarchy = true; color = { r: 1, g: 2, b: 3, a: 255 }; }
        class Button { enabledInHierarchy = true; interactable = true; }
        class Vec3 { constructor(public x: number, public y: number, public z: number) {} }
        const button = new Button();
        const node = {
            name: 'Gate', uuid: 'gate-uuid', layer: 1, activeInHierarchy: true, isValid: true,
            position: new Vec3(0, 0, 0), components: [new UITransform(), new Label(), button], children: [],
            getComponent(Type: any) { return this.components.find(c => c instanceof Type); },
        };
        const scene = { ...node, name: 'Scene', uuid: 'scene-uuid', components: [], children: [node] };
        const camera: any = { enabledInHierarchy: true, camera: { enabled: true, window: { width: 200, height: 100, swapchain: {}, cameras: [] } },
            worldToScreen: (p: any) => ({ x: 100 + p.x, y: 50 + p.y }) };
        camera.camera.window.cameras.push(camera.camera);
        const canvas = { width: 200, height: 100, getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 50 }) };
        const gpuState = new Map<string, unknown>([
            ['READ_FRAMEBUFFER_BINDING', { original: 'read-fbo' }], ['PIXEL_PACK_BUFFER_BINDING', { original: 'pbo' }],
            ['PACK_ALIGNMENT', 8], ['PACK_ROW_LENGTH', 20], ['PACK_SKIP_ROWS', 2], ['PACK_SKIP_PIXELS', 3], ['READ_BUFFER', 'BACK'],
        ]);
        const initialGpuState = new Map(gpuState);
        let mode: 'black' | 'silent' | 'throw' = 'black';
        const gl: any = {
            canvas, drawingBufferWidth: 200, drawingBufferHeight: 100, isContextLost: () => false,
            getParameter: (key: string) => gpuState.get(key),
            bindFramebuffer: jest.fn((target: string, value: unknown) => {
                expect(target).toBe('READ_FRAMEBUFFER');
                gpuState.set('READ_FRAMEBUFFER_BINDING', value);
            }),
            bindBuffer: (target: string, value: unknown) => { expect(target).toBe('PIXEL_PACK_BUFFER'); gpuState.set('PIXEL_PACK_BUFFER_BINDING', value); },
            pixelStorei: (key: string, value: number) => gpuState.set(key, value),
            checkFramebufferStatus: () => 'FRAMEBUFFER_COMPLETE',
            readPixels: jest.fn((x: number, y: number, width: number, height: number, format: string, type: string, out: Uint8Array) => {
                expect([x, y, width, height, format, type]).toEqual([100, 49, 1, 1, 'RGBA', 'UNSIGNED_BYTE']);
                expect(gpuState.get('READ_FRAMEBUFFER_BINDING')).toBeNull();
                expect(gpuState.get('PIXEL_PACK_BUFFER_BINDING')).toBeNull();
                expect(gpuState.get('PACK_SKIP_ROWS')).toBe(0);
                if (mode === 'throw') throw new Error('readback unavailable');
                if (mode === 'black') out.set([0, 0, 0, 255]);
            }),
        };
        for (const key of ['READ_FRAMEBUFFER_BINDING', 'PIXEL_PACK_BUFFER_BINDING', 'READ_FRAMEBUFFER', 'PIXEL_PACK_BUFFER',
            'PACK_ALIGNMENT', 'PACK_ROW_LENGTH', 'PACK_SKIP_ROWS', 'PACK_SKIP_PIXELS', 'READ_BUFFER', 'BACK', 'FRAMEBUFFER_COMPLETE', 'RGBA', 'UNSIGNED_BYTE']) gl[key] = key;
        let frame = 0;
        const listeners = new Map<string, Function>();
        const kinds = ['AFTER_SCENE_LAUNCH', 'BEFORE_DRAW', 'AFTER_RENDER', 'AFTER_DRAW'];
        const director = { getScene: () => scene, getTotalFrames: () => frame,
            root: { device: { gfxAPI: 1, gl, numDrawCalls: 2, numTris: 4 } },
            on: (event: string, fn: Function) => listeners.set(event, fn),
            off: (event: string, fn: Function) => { expect(listeners.get(event)).toBe(fn); listeners.delete(event); },
        };
        const cc = { director, Director: Object.fromEntries(kinds.map(k => [`EVENT_${k}`, k])), game: { canvas },
            UITransform, Label, Button, Vec3, Camera: class {}, Graphics: class {},
            gfx: { API: { WEBGL2: 1, 1: 'WEBGL2' } }, js: { getClassName: (c: any) => c.constructor.name }, VERSION: 'test-engine' };
        const state: any = { phase: 'won' };
        const readState = jest.fn(() => state);
        const sandbox: any = { crypto: { randomUUID }, Map, Set, Object, Array, Uint8Array, setTimeout, clearTimeout,
            structuredClone: (v: unknown) => deserialize(serialize(v)), innerWidth: 960, innerHeight: 640, devicePixelRatio: 1 };
        // Only the module export marker is removed; the shipped implementation is
        // evaluated unchanged and no test-only implementation is substituted.
        const install = runInNewContext(source.replace(/^export /gm, '') + '\ninstallCocosPlaytest;', sandbox);
        const args = { camera, targets: new Map([['gate.label', node], ['gate.alias', node]]), regions: { surface: { node } }, buildId: 'build-1', readState };
        const controller = install(cc, args);
        return { api: sandbox.__cocosPlaytest, sandbox, controller, readState, state, gl, gpuState, initialGpuState, listeners,
            setMode(value: typeof mode) { mode = value; },
            draw(render = true) {
                ++frame;
                listeners.get('BEFORE_DRAW')?.();
                if (render) listeners.get('AFTER_RENDER')?.();
                listeners.get('AFTER_DRAW')?.();
            },
        };
    }

    let runtimeSource: string;
    beforeAll(async () => {
        runtimeSource = await readFile(join(dirname(require.resolve('../src/lib/playtest')), '../../../static/playtest/runtime.mjs'), 'utf8');
    });

    it('only observes a newly rendered frame and preserves a confirmed black sample', async () => {
        const h = harness(runtimeSource);
        try {
            h.draw(); h.draw();
            expect(h.readState).not.toHaveBeenCalled();
            expect(h.gl.readPixels).not.toHaveBeenCalled();
            expect(h.api.target('gate.label')).toMatchObject({ x: 60, y: 45 });
            const first = h.api.observe();
            const second = h.api.observe();
            h.draw(false);
            expect(h.readState).not.toHaveBeenCalled();
            h.draw();
            const [a, b] = await Promise.all([first, second]);
            expect(a.frame).toBe(4);
            expect(a.scene.byId['gate.label']).toMatchObject({ sourceUuid: 'gate-uuid', text: 'Gate open' });
            expect(a.scene.byId['gate.alias'].id).toBe('gate.alias');
            expect(a.render.samples.surface).toMatchObject({ status: 'ok', frame: a.frame, rgba: [0, 0, 0, 255], source: 'webgl2-default-framebuffer' });
            expect(a).not.toBe(b);
            expect(h.gl.readPixels).toHaveBeenCalledTimes(1);
            expect(h.gpuState).toEqual(h.initialGpuState);
        } finally { h.controller.dispose(); }
    });

    it.each(['silent', 'throw'] as const)('reports %s readback as unavailable and restores every changed GPU binding', async (mode) => {
        const h = harness(runtimeSource);
        try {
            h.setMode(mode);
            const pending = h.api.observe(); h.draw();
            const observation = await pending;
            expect(observation.render.samples.surface.status).toBe('unavailable');
            expect(observation.render.samples.surface.reason).toMatch(/readback/);
            expect(observation.render.samples.surface).not.toHaveProperty('rgba');
            expect(h.gpuState).toEqual(h.initialGpuState);
        } finally { h.controller.dispose(); }
    });

    it('excludes accessors and cyclic/private instances and bounds selected state and event history', async () => {
        const h = harness(runtimeSource);
        try {
            let getterRan = false;
            Object.defineProperty(h.state, 'derived', { enumerable: true, get: () => { getterRan = true; return 1; } });
            h.state.cycle = h.state;
            h.state.privateInstance = new Date();
            h.state.text = 'x'.repeat(100000);
            for (let i = 0; i < 70; i++) h.controller.record('input', { index: i, kind: 'cannot overwrite metadata' });
            const pending = h.api.observe(); h.draw();
            const snap = await pending;
            expect(getterRan).toBe(false);
            expect(snap.gameplay).not.toHaveProperty('derived');
            expect(snap.gameplay.cycle).toBeNull();
            expect(snap.gameplay.privateInstance).toBeNull();
            expect(snap.gameplay.text.length).toBeLessThanOrEqual(2048);
            expect(snap.gameplayTruncated).toBe(true);
            expect(snap.events).toHaveLength(60);
            expect(snap.eventsTruncated).toBe(true);
            expect(snap.events[0]).toMatchObject({ seq: 11, kind: 'input', detail: { index: 10 } });
        } finally { h.controller.dispose(); }
    });

    it('rejects pending and future observations on dispose and removes all listeners and public access', async () => {
        const h = harness(runtimeSource);
        const pending = h.api.observe();
        const rejected = expect(pending).rejects.toMatchObject({ code: 'disposed' });
        h.controller.dispose();
        await rejected;
        expect(h.listeners.size).toBe(0);
        expect(h.sandbox.__cocosPlaytest).toBeUndefined();
        expect(h.api.target('gate.label')).toBeNull();
        await expect(h.api.observe()).rejects.toMatchObject({ code: 'disposed' });
        h.controller.dispose();
    });
});


describe('playtest command options', () => {
    it('keeps the parent global config distinct from the required playtest build contract', async () => {
        const run = jest.spyOn(playtest, 'runPlaytest').mockResolvedValue({ status: 'passed', rounds: [] });
        const print = jest.spyOn(console, 'log').mockImplementation(() => {});
        const previousExitCode = process.exitCode;
        try {
            const program = new Command();
            program.exitOverride();
            program.option('--config <path>', 'Global CLI configuration');
            new PlaytestCommand(program).register();

            await program.parseAsync([
                '--config', '/configuration/global.json',
                'playtest', '--project', '/game/project', '--playtest-config', '/configuration/playtest.json',
                '--goal', '/requirements/goal.json', '--output', '/evidence/new-run', '--max-rounds', '3',
            ], { from: 'user' });

            expect(program.opts().config).toBe('/configuration/global.json');
            expect(run).toHaveBeenCalledTimes(1);
            expect(run).toHaveBeenCalledWith(expect.objectContaining({
                project: '/game/project', config: '/configuration/playtest.json',
                goal: '/requirements/goal.json', output: '/evidence/new-run', maxRounds: 3,
            }));
            expect(process.exitCode).toBe(0);
        } finally {
            run.mockRestore();
            print.mockRestore();
            process.exitCode = previousExitCode;
        }
    });
});


describe('playtest rapid input goal validation', () => {
    const click = (target: string) => ({ type: 'click', target });
    const goalWith = <T extends Record<string, unknown>>(step: T) => ({
        schemaVersion: 1, viewport: { width: 960, height: 640 },
        steps: [{ id: 'rapid-reset', ...step, expect: [{ path: 'gameplay.phase', equals: 'ready' }] }],
    });

    it('accepts a bounded ordered click sequence and retains immutable dispatch order', () => {
        const input = goalWith({ actions: [click('gate.activate'), click('game.reset')] });
        const validated = validateGoal(input);
        (input.steps[0].actions as ReturnType<typeof click>[])[0].target = 'mutated-after-validation';
        expect(validated.steps[0].actions).toEqual([click('gate.activate'), click('game.reset')]);
        expect(validated.steps[0].action).toBeUndefined();
        expect(validateGoal(goalWith({ actions: [click('only')] })).steps[0].actions).toHaveLength(1);
        expect(validateGoal(goalWith({ actions: Array.from({ length: 20 }, () => click('reset')) })).steps[0].actions).toHaveLength(20);
    });

    it.each([{ actions: [] }, { actions: Array.from({ length: 21 }, () => click('reset')) }])('rejects an empty or overlong input sequence %#', ({ actions }) => {
        expect(() => validateGoal(goalWith({ actions }))).toThrow(/1-20 actions/);
    });

    it('rejects ambiguous single and batch actions in one step while preserving legacy single action goals', () => {
        expect(() => validateGoal(goalWith({ action: click('activate'), actions: [click('reset')] }))).toThrow(/mutually exclusive/);
        expect(validateGoal(goalWith({ action: click('activate') })).steps[0].action).toEqual(click('activate'));
    });

    it('accepts viewport CSS points and rejects repeated IDs and points off the viewport', () => {
        const point = { id: 'center', x: 480.5, y: 320.5 };
        expect(validateGoal(goalWith({ pixelTrace: [point] })).steps[0].pixelTrace).toEqual([point]);
        expect(() => validateGoal(goalWith({ pixelTrace: [point, { ...point, x: 3 }] }))).toThrow(/IDs must be unique/);
        expect(() => validateGoal(goalWith({ pixelTrace: [{ ...point, y: 640 }] }))).toThrow(/inside the goal viewport/);
    });

    it('binds evidence checks to an exact capability version and a relative pointer', () => {
        const goal = goalWith({});
        const withCheck = (check: Record<string, unknown>) => ({ ...goal, steps: [{ id: 'read', expect: [check] }] });
        const status = { capability: 'cocos.scene@1', path: '/byId/path:~1Canvas/active', equals: true };
        expect(validateGoal(withCheck(status)).steps[0].expect).toEqual([status]);
        expect(validateGoal(withCheck({ capability: 'feature.result@2', path: '', equals: null })).steps[0].expect[0].path).toBe('');
        expect(() => validateGoal(withCheck({ ...status, capability: 'cocos.scene' }))).toThrow(/capability ID/);
        expect(() => validateGoal(withCheck({ ...status, path: 'scene.tree' }))).toThrow(/relative to the capability/);
        expect(() => validateGoal(withCheck({ path: '', equals: true }))).toThrow(/non-empty/);
        expect(() => validateGoal(withCheck({ path: 'scene.active', sameAs: { path: null } }))).toThrow(/non-empty/);
    });

    it('validates target-scoped checks and counts cross-step queries against their source step', () => {
        const goal = goalWith({});
        const scoped = { capability: 'cocos.scene-entity@1', scope: 'target:board.score', path: '/text' };
        const steps = [{ id: 'before', expect: [{ path: 'gameplay.phase', equals: 'ready' }] },
            { id: 'after', expect: [{ ...scoped, notSameAs: { step: 'before' } }] }];
        expect(validateGoal({ ...goal, steps }).steps).toEqual(steps);
        for (const scope of ['path:/Board/Score', 'target:', 'target:score\n']) {
            expect(() => validateGoal({ ...goal, steps: [{ id: 'one', expect: [{ ...scoped, scope, equals: 0 }] }] })).toThrow(/stable target ID/);
        }
        const manyReferences = Array.from({ length: 9 }, (_, index) => ({ ...scoped,
            sameAs: { step: 'before', scope: `target:old.${index}` } }));
        expect(() => validateGoal({ ...goal, steps: [steps[0], { id: 'after', expect: manyReferences }] })).toThrow(/before: at most 8 distinct scoped queries/);
    });

    it.each([
        { actions: [{ type: 'eval', target: 'reset' }] },
        { actions: [{ type: 'click', target: '' }] },
        { actions: [{ type: 'click', target: 'reset', settleFrames: 2 }] },
        { actions: 'reset' },
    ])('rejects invalid rapid input payload %#', (step) => {
        expect(() => validateGoal(goalWith(step))).toThrow();
    });
});

describe('playtest evidence capture selection', () => {
    const identity = { scene: false, samples: false, uiTrace: false };
    const structured = { ...identity, scene: true };
    const samples = { ...structured, samples: true };
    const uiTrace = { ...identity, uiTrace: true };
    const full = { ...samples, uiTrace: true };

    it('selects narrow scene data and explicit render evidence independently', () => {
        const point = { id: 'center', x: 30, y: 40 };
        const scopedText = { capability: 'cocos.scene-entity@1', scope: 'target:score', path: '/text', equals: '0' };
        const goal = validateGoal({ schemaVersion: 1, viewport: { width: 100, height: 80 }, steps: [
            { id: 'scope', expect: [scopedText, { path: '/events', contains: { kind: 'input' } }] },
            { id: 'generation', expect: [{ capability: 'cocos.scene@1', path: '/generation', equals: 1 }] },
            { id: 'layout', expect: [{ path: '/scene/byId/path:~1Canvas~1Score/screenBounds/left', equals: 0 },
                { capability: 'cocos.scene@1', path: '/tree/children/0/components/2/fontSize', equals: 24 }] },
            { id: 'mesh', expect: [{ path: 'scene.tree.children.0.components.2.meshGeometry.status', equals: 'rendered' }] },
            { id: 'color', screenPoints: [point], expect: [{ path: '/render/screenSamples/center/frame', sameAs: { path: '/frame' } }] },
            { id: 'trace', pixelTrace: [point], expect: [{ capability: 'cocos.webgl2-point-trace@1', path: '/status', equals: 'complete' }] },
            { id: 'batches', expect: [{ capability: 'cocos.ui-submissions@1', path: '/frame', equals: 1 }] },
            { id: 'automatic', expect: [{ path: 'render.samples', count: { min: 1, max: 16 } }] },
            { id: 'whole-node', expect: [{ path: '/scene/byId/path:~1Canvas~1Score', contains: { active: true } }] },
            { id: 'whole-render', expect: [{ path: '/render', contains: { backend: 'WEBGL2' } }] },
            { id: 'coverage', expect: [{ path: '/coverage', contains: { discovery: 'bounded-scene-tree' } }] },
            { id: 'provider', expect: [{ capability: 'feature.result@2', path: '', equals: true }] },
        ] });
        expect(Object.fromEntries(planGoalCapture(goal))).toEqual({ scope: identity, generation: structured, layout: structured,
            mesh: { ...structured, uiTrace: true }, color: identity, trace: identity, batches: uiTrace,
            automatic: samples, 'whole-node': full, 'whole-render': full, coverage: full, provider: full });
    });

    it('captures references at their source step and honors inherited and cleared scope', () => {
        const scoped = { capability: 'cocos.scene-entity@1', scope: 'target:score', path: '/text' };
        const goal = validateGoal({ schemaVersion: 1, viewport: { width: 100, height: 80 }, steps: [
            { id: 'first', expect: [{ path: 'runId', equals: 'run' }] },
            { id: 'second', expect: [{ path: 'render.backend', equals: 'WEBGL2' }] },
            { id: 'third', expect: [{ path: 'render.uiTrace.frame', sameAs: { step: 'first', path: '/render/samples/color/frame' } },
                { ...scoped, notSameAs: { step: 'second', scope: null, capability: 'cocos.scene@1', path: '/byId/legacy/text' } },
                { ...scoped, sameAs: { step: 'first' } }] },
        ] });
        expect(Object.fromEntries(planGoalCapture(goal))).toEqual({ first: samples, second: structured, third: uiTrace });
    });

    it('uses selected capture when supported and preserves the legacy or inspection APIs', async () => {
        const point = { id: 'center', x: 30, y: 40 };
        const queries = [{ capability: 'cocos.scene-entity@1', scope: 'target:score', fields: ['text'] }];
        const options = { queries, screenPoints: [point], pixelTrace: [point] };
        const api = { observe: jest.fn(async () => ({ render: {} })), observeScoped: jest.fn(async () => ({})),
            observeSelected: jest.fn(async () => ({})) };
        await runInNewContext(observationExpression(identity, options), { __cocosPlaytest: api });
        expect(api.observeSelected).toHaveBeenCalledWith({ ...identity, ...options });
        expect(api.observeScoped).not.toHaveBeenCalled();
        await runInNewContext(observationExpression(undefined), { __cocosPlaytest: api });
        expect(api.observe).toHaveBeenCalledTimes(1);
        await runInNewContext(observationExpression(full, options), { __cocosPlaytest: api });
        expect(api.observeSelected).toHaveBeenCalledTimes(1);
        expect(api.observeScoped).toHaveBeenCalledWith(options);

        await runInNewContext(observationExpression(identity, options), { __cocosPlaytest: { observeScoped: api.observeScoped } });
        expect(api.observeScoped).toHaveBeenCalledTimes(2);
        const fallback = await runInNewContext(observationExpression(identity, { pixelTrace: [point] }), { __cocosPlaytest: { observe: api.observe } });
        expect(fallback.render.pixelTrace).toEqual({ status: 'unavailable', reason: 'pixel-trace-api-unavailable' });
    });
});
