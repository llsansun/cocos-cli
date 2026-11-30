import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { queryEngineCapabilities } from '../src/lib/playtest/engine-capabilities';
import { runPlaytest } from '../src/lib/playtest';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

describe('playtest authoring capability lookup', () => {
    it('returns callable tool IDs from the existing scene API registry', async () => {
        const definitions = await Promise.all(['node', 'component', 'scene'].map((name) => readFile(join(__dirname, `../src/api/scene/${name}.ts`), 'utf8')));
        const tools = queryEngineCapabilities();
        expect(tools.availability).toBe('source-registered');
        for (const capability of tools.capabilities) {
            expect(definitions.some((source) => source.includes(`@tool('${capability.call.name}')`))).toBe(true);
            expect(capability.call.method).toBe('tools/call');
        }
        expect(queryEngineCapabilities({ query: '弹窗' }).capabilities.map((entry) => entry.call.name)).toEqual(['scene-create-node-by-asset', 'scene-create-node-by-type']);
    });

    it('limits availability to advertised tools and preserves the host schema for execution', () => {
        const schema = { type: 'object', properties: { options: { type: 'object' } } };
        const result = queryEngineCapabilities({ query: 'modal', tools: { result: { tools: [{ name: 'scene-create-node-by-asset', inputSchema: schema }] } } });
        expect(result.availability).toBe('advertised-by-host');
        expect(result.capabilities.map((entry) => entry.call)).toEqual([
            { transport: 'mcp', method: 'tools/call', name: 'scene-create-node-by-asset', inputSchema: schema },
        ]);
        expect(() => queryEngineCapabilities({ tools: { tools: [{}] } })).toThrow(/MCP tools\/list/);
    });

    it('finds new advertised tools by name or description without assigning an inferred capability version', () => {
        const inputSchema = { type: 'object' };
        const tools = { tools: [{ name: 'scene-query-new-policy', description: 'Read authored scene input routing rule', inputSchema }] };
        const result = queryEngineCapabilities({ query: 'input routing', tools });
        expect(result.capabilities).toEqual([]);
        expect(result.otherTools).toEqual([{ description: 'Read authored scene input routing rule',
            call: { transport: 'mcp', method: 'tools/call', name: 'scene-query-new-policy', inputSchema } }]);
        expect(queryEngineCapabilities({ tools }).otherTools).toBeUndefined();
    });
});

describe('playtest focused repair request', () => {
    it('uses a pinned context without inline source and records actual request sizes and repair time', async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'cocos-context-test-')));
        try {
            const source = 'export const value = 1;\n' + '// unrelated context\n'.repeat(2000);
            const sourceName = 'score.ts';
            await writeFile(join(root, sourceName), source);
            const goal = join(root, 'goal.json');
            await writeFile(goal, JSON.stringify({ schemaVersion: 1, viewport: { width: 960, height: 640 }, steps: [{ id: 'score', expect: [{ path: 'gameplay.score', equals: 1 }] }] }));
            const config = join(root, 'config.json');
            const agent = join(root, 'repair.cjs');
            await writeFile(agent, `const fs = require('node:fs');
const request = JSON.parse(fs.readFileSync(process.env.COCOS_PLAYTEST_REQUEST));
fs.writeFileSync(process.env.COCOS_PLAYTEST_RESPONSE, JSON.stringify({requestId: request.requestId, edits: null}));
`);
            await writeFile(config, JSON.stringify({ schemaVersion: 1, webRoot: 'web', sourceFiles: [sourceName], editableFiles: [sourceName],
                build: { command: process.execPath, args: ['-e', 'console.error("fixture compile problem"); process.exit(2)'], timeoutMs: 5000 },
                repair: { command: process.execPath, args: [agent], timeoutMs: 5000 },
            }));
            const readRequest = (output: string) => readFile(join(output, 'repair-mailbox', 'request-1.json'));
            const legacyOutput = join(root, 'legacy');
            const focusedOutput = join(root, 'focused');
            const [legacy, focused] = await Promise.all([
                runPlaytest({ project: root, goal, config, output: legacyOutput, iterate: true, maxRounds: 2 }),
                runPlaytest({ project: root, goal, config, output: focusedOutput, iterate: true, maxRounds: 2, repairContext: 'focused' }),
            ]);
            expect(legacy.reason).toBe('repair-unavailable');
            expect(focused.reason).toBe(legacy.reason);
            const [legacyBytes, focusedBytes] = await Promise.all([readRequest(legacyOutput), readRequest(focusedOutput)]);
            const legacyRequest = JSON.parse(legacyBytes.toString('utf8'));
            const focusedRequest = JSON.parse(focusedBytes.toString('utf8'));
            expect(legacyRequest.sources[sourceName].content).toBe(source);
            expect(focusedRequest.sources[sourceName]).toEqual({ sha256: sha256(Buffer.from(source)) });
            expect(focusedRequest.goal).toBeUndefined();
            expect(focusedRequest.feedback.failure).toEqual(legacyRequest.feedback.failure);
            for (const artifact of Object.values(focusedRequest.artifacts) as { path: string; sha256: string }[]) {
                expect(sha256(await readFile(artifact.path))).toBe(artifact.sha256);
            }
            const metrics = focused.rounds[0].metrics;
            expect(metrics.requestBytes).toBe(focusedBytes.length);
            expect(metrics.legacyRequestBytes).toBe(legacyBytes.length);
            expect(metrics.requestBytes).toBeLessThan(metrics.legacyRequestBytes / 3);
            expect(metrics.buildMs).toBeGreaterThan(0);
            expect(metrics.repairWaitMs).toBeGreaterThan(0);
            expect(metrics.responseBytes).toBeGreaterThan(0);
            expect(metrics.replayMs).toBeUndefined();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
