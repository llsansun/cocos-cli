import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateGoal } from '../src/lib/playtest/browser';
import { readSourceState, type PlaytestProjectConfig } from '../src/lib/playtest';
import * as playtest from '../src/lib/playtest';
import { PlaytestCommand } from '../src/commands/playtest';
import { Command } from 'commander';

const base = () => ({ schemaVersion: 1, viewport: { width: 720, height: 720 }, seed: 123,
    steps: [{ id: 'before', expect: [{ path: 'schemaVersion', equals: 1 }] },
        { id: 'after', actions: [{ type: 'key', key: 'ArrowLeft' }, { type: 'key', key: 'a' },
            { type: 'swipe', target: 'path:/Canvas', direction: 'up', distance: 100 }],
          expect: [{ path: 'gameplay.score', range: { min: 0, max: 100 } },
            { path: 'gameplay.byType.Tile', count: { min: 1, max: 16 } },
            { path: 'gameplay.components', contains: { type: 'Tile', fields: { value: 16 } } },
            { path: 'scene.byId.score.text', sameAs: { path: 'gameplay.score', as: 'string' } },
            { path: 'gameplay.board', sameAs: { step: 'before' } },
            { path: 'gameplay.board', notSameAs: { step: 'before' } }] }] });

describe('automatic playtest input and invariant contracts', () => {
    it('locks keyboard, touch, numeric, collection and cross-step goals without caller mutation', () => {
        const goal = base(); const copy = validateGoal(goal);
        goal.steps[1].actions![0].key = 'ArrowRight';
        expect(copy.seed).toBe(123);
        expect(copy.steps[1].actions![0]).toEqual({ type: 'key', key: 'ArrowLeft' });
        expect(copy.steps[1].expect[4].sameAs).toEqual({ step: 'before' });
        expect(copy.steps[1].expect[5].notSameAs).toEqual({ step: 'before' });
    });
    it.each([-1, 0x100000000, 1.5])('rejects invalid deterministic seed %s', seed => {
        expect(() => validateGoal({ ...base(), seed })).toThrow(/seed/);
    });
    it.each([
        { type: 'key', key: 'F13' }, { type: 'key', key: 'a', script: 'ignored' },
        { type: 'swipe', target: 'path:/Canvas', direction: 'diagonal', distance: 10 },
        { type: 'swipe', target: 'path:/Canvas', direction: 'left', distance: -10 },
        { type: 'swipe', target: 'path:/Canvas', direction: 'left', distance: 10, durationMs: 1 },
    ])('rejects invalid physical input %#', action => {
        const goal: any = base(); goal.steps[1].actions = [action];
        expect(() => validateGoal(goal)).toThrow();
    });
    it.each([
        { path: 'x', notSameAs: { step: 'future' } }, { path: 'x', sameAs: { step: 'after' } }, { path: 'x', sameAs: { step: 'future' } },
        { path: 'x', sameAs: {} }, { path: 'x', sameAs: { path: 'y', as: 'eval' } },
        { path: 'x', count: { min: 0.5, max: 10 } }, { path: 'x', range: { min: 10, max: 1 } },
    ])('rejects ambiguous or impossible acceptance contract %#', check => {
        const goal: any = base(); goal.steps[1].expect = [check];
        expect(() => validateGoal(goal)).toThrow();
    });
    it('accepts project-only inspection options without an adapter contract or acceptance goal', async () => {
        const run = jest.spyOn(playtest, 'runPlaytest').mockResolvedValue({ status: 'observed', rounds: [] });
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const previous = process.exitCode;
        try {
            const command = new Command().exitOverride(); new PlaytestCommand(command).register();
            await command.parseAsync(['playtest', '--project', '/project', '--engine', '/engine', '--inspect', '--viewport', '720x720', '--output', '/evidence'], { from: 'user' });
            expect(run).toHaveBeenCalledWith(expect.objectContaining({ project: '/project', engine: '/engine', inspect: true, config: undefined, viewport: { width: 720, height: 720 } }));
            expect(process.exitCode).toBe(0);
        } finally { run.mockRestore(); log.mockRestore(); process.exitCode = previous; }
    });
});

describe('automatic project binary source identity', () => {
    let root: string;
    beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'cocos-binary-source-'))); await mkdir(join(root, 'assets')); });
    afterEach(async () => { await rm(root, { recursive: true, force: true }); });
    it('hashes a large protected binary completely without serializing it as source text', async () => {
        const bytes = Buffer.alloc(1024 * 1024 + 17, 0xab); bytes[0] = 0;
        await writeFile(join(root, 'assets/image.bin'), bytes); await writeFile(join(root, 'assets/game.ts'), 'export const score = 0;');
        const config: PlaytestProjectConfig = { schemaVersion: 1, webRoot: 'web', sourceFiles: ['assets/image.bin', 'assets/game.ts'], editableFiles: ['assets/game.ts'], build: { command: 'node', args: [] } };
        const state = await readSourceState(root, config);
        expect(state.files['assets/image.bin']).toMatchObject({ sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, content: '', contentOmitted: 'binary' });
        bytes[bytes.length - 1] ^= 1; await writeFile(join(root, 'assets/image.bin'), bytes);
        expect((await readSourceState(root, config)).buildId).not.toBe(state.buildId);
        await expect(readSourceState(root, { ...config, editableFiles: ['assets/image.bin'] })).rejects.toThrow(/Editable source/);
        expect(await readFile(join(root, 'assets/image.bin'))).toEqual(bytes);
    });
});
