import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as playtest from '../src/lib/playtest';
import { runPlaytestIntent } from '../src/lib/playtest/intent';
import * as intentApi from '../src/lib/playtest/intent';
import { PlaytestCommand } from '../src/commands/playtest';
import { Command } from 'commander';
import type { PlaytestProjectConfig } from '../src/lib/playtest';

// Protocol tests mock engine execution only. They do not claim a browser/game
// acceptance run: the real source hashing, files, Agent exchange and locks run.
describe('natural request planning and frozen acceptance protocol', () => {
    let root: string, project: string, mailbox: string, output: string, configPath: string;
    let config: PlaytestProjectConfig;
    let run: jest.SpyInstance;
    const request = '  Add a score display.\nKeep its reset behavior correct.\n';
    const goal = { schemaVersion: 1, viewport: { width: 720, height: 720 }, seed: 42,
        steps: [{ id: 'score-ready', expect: [{ path: '/gameplay/score', equals: 0 }] }] };
    const coverage = [{ requirement: 'Score display starts and resets at zero', steps: ['score-ready'] }];
    beforeEach(async () => {
        root = await realpath(await mkdtemp(join(tmpdir(), 'cocos-playtest-intent-test-')));
        project = join(root, 'project'); mailbox = join(root, 'mailbox'); output = join(root, 'evidence');
        await mkdir(join(project, 'assets'), { recursive: true }); await mkdir(mailbox);
        await writeFile(join(project, 'assets/Game.ts'), 'export const score = 0;\n');
        config = { schemaVersion: 1, webRoot: 'web', sourceFiles: ['assets/Game.ts'], editableFiles: ['assets/Game.ts'],
            build: { command: process.execPath, args: ['-e', 'process.exit(0)'] } };
        configPath = join(root, 'config.json'); await writeFile(configPath, JSON.stringify(config));
        run = jest.spyOn(playtest, 'runPlaytest').mockImplementation(async (options: any) => {
            if (!options.inspect) return { status: 'passed', purpose: 'acceptance', rounds: [] };
            await mkdir(join(options.output, 'round-1'), { recursive: true });
            const source = await playtest.readSourceState(project, config);
            await writeFile(join(options.output, 'inspection.contract.json'), JSON.stringify({ schemaVersion: 1,
                viewport: options.viewport, seed: options.seed, steps: [{ id: 'inspect', expect: [{ path: 'schemaVersion', equals: 1 }] }] }));
            await writeFile(join(options.output, 'project.config.json'), JSON.stringify(config));
            await writeFile(join(options.output, 'round-1/report.json'), JSON.stringify({ status: 'observed', purpose: 'inspection',
                sourceBuildId: source.buildId, lastObservation: { schemaVersion: 1, runId: 'real-inspection-placeholder', build: { buildId: source.buildId } } }));
            return { status: 'observed', rounds: [{ report: 'round-1/report.json' }] };
        });
    });
    afterEach(async () => { run.mockRestore(); await rm(root, { recursive: true, force: true }); });
    const options = () => ({ project, config: configPath, mailbox, output, request, seed: 42, viewport: { width: 720, height: 720 } });
    async function planRequest() {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
            try { return JSON.parse(await readFile(join(mailbox, 'plan-request.json'), 'utf8')); }
            catch (error: any) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
            await delay(10);
        }
        throw new Error('No planning request was published');
    }
    async function respond(payload: Record<string, unknown> = {}) {
        const planned = await planRequest();
        await writeFile(join(mailbox, 'plan-response.json'), JSON.stringify({ requestId: planned.requestId, goal, coverage, ...payload }));
        return planned;
    }
    const requirements = [
        { id: 'score.initialize', text: 'Initial score is zero.', capabilities: ['cocos.gameplay@1'] },
        { id: 'panel.present', text: 'The score panel is present.' },
    ];
    const manifestGoal = { ...goal, steps: [
        { id: 'score-ready', expect: [{ capability: 'cocos.gameplay@1', path: '/score', equals: 0 }] },
        { id: 'panel-visible', expect: [{ path: '/scene/visible', equals: true }] },
    ] };
    const manifestCoverage = [
        { requirementId: 'score.initialize', steps: ['score-ready'] },
        { requirementId: 'panel.present', steps: ['panel-visible'] },
    ];
    async function writeRequirements() {
        const file = join(root, 'requirements.json');
        const bytes = JSON.stringify({ schemaVersion: 1, requirements }, null, 2) + '\n';
        await writeFile(file, bytes);
        return { file, bytes };
    }

    it('inspects first, preserves original intent bytes, locks a linked goal and only then calls iterative acceptance', async () => {
        const running = runPlaytestIntent(options());
        const planned = await respond();
        const result = await running;
        expect(planned).toMatchObject({ kind: 'plan', intent: request,
            intentSha256: createHash('sha256').update(request).digest('hex') });
        expect(Object.keys(planned.sources)).toEqual(['assets/Game.ts']);
        expect(await readFile(join(output, 'intent.locked.txt'), 'utf8')).toBe(request);
        expect(JSON.parse(await readFile(join(output, 'goal.generated.json'), 'utf8'))).toEqual(goal);
        expect(JSON.parse(await readFile(join(output, 'coverage.locked.json'), 'utf8'))).toEqual(coverage);
        expect(run).toHaveBeenCalledTimes(2);
        expect(run.mock.calls[0][0]).toMatchObject({ inspect: true, seed: 42 });
        expect(run.mock.calls[1][0]).toMatchObject({ config: join(output, 'project.config.locked.json'), goal: join(output, 'goal.generated.json'),
            output: join(output, 'acceptance'), iterate: true, mailbox });
        expect(run.mock.calls[1][0].seed).toBeUndefined();
        expect(result).toMatchObject({ status: 'passed', phase: 'complete', inspection: { status: 'observed' }, planning: { status: 'planned' } });
    });

    it('does not promote an unsuccessful inspection to planning or task acceptance', async () => {
        run.mockResolvedValueOnce({ status: 'error', rounds: [] });
        const result = await runPlaytestIntent(options());
        expect(result).toMatchObject({ status: 'error', phase: 'inspection' });
        expect(run).toHaveBeenCalledTimes(1);
        await expect(access(join(mailbox, 'plan-request.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('locks the independent manifest and verifies each original requirement ID and its required capability', async () => {
        const { file, bytes } = await writeRequirements();
        const running = runPlaytestIntent({ ...options(), requirementsFile: file });
        const asked = await respond({ goal: manifestGoal, coverage: manifestCoverage });
        const hash = createHash('sha256').update(bytes).digest('hex');
        expect(asked).toMatchObject({ requirements, requirementsSha256: hash });
        expect(await running).toMatchObject({ status: 'passed', requirementsSha256: hash });
        expect(await readFile(join(output, 'requirements.locked.json'), 'utf8')).toBe(bytes);
        expect(JSON.parse(await readFile(join(output, 'coverage.locked.json'), 'utf8'))).toEqual([
            { ...manifestCoverage[0], requirement: requirements[0].text },
            { ...manifestCoverage[1], requirement: requirements[1].text },
        ]);
        expect(run).toHaveBeenCalledTimes(2);
    });

    it.each([
        { mapped: [manifestCoverage[0]], message: /omitted requirement IDs: panel.present/ },
        { mapped: [manifestCoverage[0], manifestCoverage[0]], message: /duplicate coverage requirement ID/ },
        { mapped: [manifestCoverage[0], { ...manifestCoverage[1], requirementId: 'invented.id' }], message: /unknown or duplicate coverage requirement ID/i },
        { mapped: [{ ...manifestCoverage[0], steps: ['panel-visible'] }, manifestCoverage[1]], message: /needs an assertion using capability cocos.gameplay@1/ },
    ])('rejects incomplete or invalid manifest coverage before acceptance %#', async ({ mapped, message }) => {
        const { file } = await writeRequirements();
        const running = runPlaytestIntent({ ...options(), requirementsFile: file });
        await respond({ goal: manifestGoal, coverage: mapped });
        const result = await running;
        expect(result).toMatchObject({ status: 'error', phase: 'planning', reason: expect.stringMatching(message) });
        expect(run).toHaveBeenCalledTimes(1);
        await expect(access(join(output, 'goal.generated.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects ambiguous requirement IDs before inspecting the project', async () => {
        const file = join(root, 'requirements.json');
        await writeFile(file, JSON.stringify({ schemaVersion: 1, requirements: [requirements[0], requirements[0]] }));
        await expect(runPlaytestIntent({ ...options(), requirementsFile: file })).rejects.toThrow(/Duplicate requirement ID/);
        expect(run).not.toHaveBeenCalled();
    });

    it('rejects acceptance if the independently supplied requirement manifest was changed', async () => {
        const { file } = await writeRequirements();
        const original = run.getMockImplementation()!;
        run.mockImplementation(async (options: any) => {
            if (options.inspect) return original(options);
            await writeFile(join(output, 'requirements.locked.json'), '{"schemaVersion":1,"requirements":[]}');
            return { status: 'passed', purpose: 'acceptance', rounds: [] };
        });
        const running = runPlaytestIntent({ ...options(), requirementsFile: file });
        await respond({ goal: manifestGoal, coverage: manifestCoverage });
        expect(await running).toMatchObject({ status: 'error', reason: expect.stringMatching(/changed during acceptance/) });
    });

    it.each([
        { goal: { ...goal, steps: [{ id: 'empty', expect: [] }] } },
        { coverage: [{ requirement: 'Score reset', steps: ['does-not-exist'] }] },
        { edits: [] },
        { goal: { ...goal, viewport: { width: 960, height: 640 } } },
        { goal: { ...goal, seed: 7 } },
    ])('rejects invalid or relaxed planning response %# without running acceptance', async (payload) => {
        const running = runPlaytestIntent(options()); await respond(payload);
        const result = await running;
        expect(result).toMatchObject({ status: 'error', phase: 'planning' });
        expect(run).toHaveBeenCalledTimes(1);
        expect(await readFile(join(project, 'assets/Game.ts'), 'utf8')).toBe('export const score = 0;\n');
        await expect(access(join(output, 'goal.generated.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(JSON.parse(await readFile(join(output, 'plan-response.json'), 'utf8'))).toHaveProperty('requestId');
    });

    it('rejects source changes made during planning and preserves the independently changed file', async () => {
        const running = runPlaytestIntent(options()); await planRequest();
        await writeFile(join(project, 'assets/Game.ts'), 'export const score = 99;\n'); await respond();
        const result = await running;
        expect(result.status).toBe('error'); expect(result.reason).toMatch(/Source changed while planning/);
        expect(run).toHaveBeenCalledTimes(1);
        expect(await readFile(join(project, 'assets/Game.ts'), 'utf8')).toBe('export const score = 99;\n');
    });

    it('rejects a planning requestId from another run', async () => {
        const running = runPlaytestIntent(options()); await respond({ requestId: 'another-request' });
        const result = await running;
        expect(result.status).toBe('error'); expect(result.reason).toMatch(/another request/);
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('does not accept a passed verifier result if its frozen original intent was changed', async () => {
        const original = run.getMockImplementation()!;
        run.mockImplementation(async (options: any) => {
            if (options.inspect) return original(options);
            await writeFile(join(output, 'intent.locked.txt'), 'relaxed replacement intent');
            return { status: 'passed', rounds: [] };
        });
        const running = runPlaytestIntent(options()); await respond();
        const result = await running;
        expect(result.status).toBe('error'); expect(result.reason).toMatch(/changed during acceptance/);
    });

    it('invokes a configured planning Agent with plan-round environment and a private automatic mailbox', async () => {
        const receipt = join(root, 'planner-receipt.json');
        const script = [
            'const fs = require("node:fs");',
            'const r = JSON.parse(fs.readFileSync(process.env.COCOS_PLAYTEST_REQUEST,"utf8"));',
            `fs.writeFileSync(process.env.COCOS_PLAYTEST_RESPONSE,JSON.stringify({requestId:r.requestId,goal:${JSON.stringify(goal)},coverage:${JSON.stringify(coverage)}}));`,
            'fs.writeFileSync(process.argv[1],JSON.stringify({round:process.env.COCOS_PLAYTEST_ROUND,kind:r.kind,cwd:process.cwd(),project:process.env.COCOS_PLAYTEST_PROJECT}));',
            'process.stdout.write("planning-adapter-complete");',
        ].join('\n');
        config.repair = { command: process.execPath, args: ['-e', script, receipt], timeoutMs: 5000 };
        await writeFile(configPath, JSON.stringify(config));
        const { mailbox: suppliedMailbox, ...automaticMailboxOptions } = options();
        const result = await runPlaytestIntent(automaticMailboxOptions);
        expect(result.status).toBe('passed');
        expect(JSON.parse(await readFile(receipt, 'utf8'))).toEqual({ round: 'plan', kind: 'plan', cwd: project, project });
        expect(await readFile(join(output, 'plan-agent.log'), 'utf8')).toContain('planning-adapter-complete');
        expect(JSON.parse(await readFile(join(output, 'agent-mailbox/plan-response.json'), 'utf8'))).toHaveProperty('goal');
        expect(result.planRequestSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(result.planResponseSha256).toMatch(/^[0-9a-f]{64}$/);
    });

});


describe('natural request command dispatch', () => {
    it.each(['literal', 'file'])('routes a %s request to intent planning with normalized viewport, seed and rounds', async (mode) => {
        const planned = jest.spyOn(intentApi, 'runPlaytestIntent').mockResolvedValue({ schemaVersion: 1, purpose: 'intent', status: 'passed',
            phase: 'complete', intentSha256: 'test-intent-hash', rounds: [], startedAt: new Date().toISOString() });
        const direct = jest.spyOn(playtest, 'runPlaytest');
        const print = jest.spyOn(console, 'log').mockImplementation(() => {});
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        const previousExitCode = process.exitCode;
        let temporary = '';
        try {
            const request = '  添加得分显示。\n重开后清零。\n';
            let requestArgs = ['--request', request];
            if (mode === 'file') {
                temporary = await mkdtemp(join(tmpdir(), 'cocos-intent-command-'));
                const file = join(temporary, 'request.txt'); await writeFile(file, request);
                requestArgs = ['--request-file', file];
            }
            const program = new Command(); program.exitOverride().option('--config <path>', 'Global configuration');
            new PlaytestCommand(program).register();
            await program.parseAsync(['--config', '/global/config.json', 'playtest', '--project', '/game/project', '--engine', '/engine',
                ...requestArgs, '--requirements-file', '/requirements.json', '--viewport', '960x960', '--seed', '123', '--max-rounds', '8', '--mailbox', '/existing-mailbox', '--output', '/evidence/new'], { from: 'user' });
            expect(planned).toHaveBeenCalledTimes(1);
            expect(planned).toHaveBeenCalledWith(expect.objectContaining({ project: '/game/project', engine: '/engine', request,
                requirementsFile: '/requirements.json', viewport: { width: 960, height: 960 }, seed: 123, maxRounds: 8, mailbox: '/existing-mailbox', output: '/evidence/new' }));
            expect(program.opts().config).toBe('/global/config.json');
            expect(direct).not.toHaveBeenCalled();
            expect(error).not.toHaveBeenCalled();
            expect(process.exitCode).toBe(0);
        } finally {
            planned.mockRestore(); direct.mockRestore(); print.mockRestore(); error.mockRestore(); process.exitCode = previousExitCode;
            if (temporary) await rm(temporary, { recursive: true, force: true });
        }
    });

    it('rejects simultaneous request and request-file before calling either runner', async () => {
        const planned = jest.spyOn(intentApi, 'runPlaytestIntent');
        const direct = jest.spyOn(playtest, 'runPlaytest');
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        const previousExitCode = process.exitCode;
        try {
            const program = new Command(); program.exitOverride(); new PlaytestCommand(program).register();
            await program.parseAsync(['playtest', '--project', '/game', '--output', '/evidence/new', '--request', 'task', '--request-file', '/must-not-be-read'], { from: 'user' });
            expect(planned).not.toHaveBeenCalled(); expect(direct).not.toHaveBeenCalled();
            expect(error).toHaveBeenCalledWith(expect.stringContaining('Choose request or request-file'));
            expect(process.exitCode).toBe(2);
        } finally { planned.mockRestore(); direct.mockRestore(); error.mockRestore(); process.exitCode = previousExitCode; }
    });
});
