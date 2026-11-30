const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { PlaytestJobs, normalizeIntent, replaceUnique, pointerValue } = require('./runner.cjs');

const intent = '添加 R 重开，重开归零。最多两轮。';
const input = {
    intent,
    maxRounds: 2,
    requirements: [{ text: '添加 R 重开' }, { text: '重开归零' }],
};

test('copies exact intent and requires grounded acceptance clauses', () => {
    const result = normalizeIntent(input);
    assert.equal(result.intent, intent);
    assert.equal(result.maxRounds, 2);
    assert.deepEqual(result.requirements.requirements, [
        { id: 'R1', text: '添加 R 重开' },
        { id: 'R2', text: '重开归零' },
    ]);
    assert.throws(() => normalizeIntent({ ...input, requirements: [{ text: '添加 X 重开' }] }), /verbatim/);
    assert.throws(() => normalizeIntent({ ...input, maxRounds: 21 }), /1–20/);
});

test('precise repairs and evidence paths reject ambiguity', () => {
    assert.equal(replaceUnique('const R = 0;', [{ oldText: 'R = 0', newText: 'R = 1' }]), 'const R = 1;');
    assert.throws(() => replaceUnique('aa', [{ oldText: 'a', newText: 'b' }]), /exactly once/);
    assert.equal(pointerValue({ '/a~b': 1 }, '/~1a~0b'), 1);
    assert.throws(() => pointerValue({}, '/constructor'), /No such field/);
});

test('starts CLI once, binds the two responses and returns the real round-budget termination', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pink-playtest-contract-'));
    const jobs = new PlaytestJobs(join(dir, 'storage'));
    try {
        const project = join(dir, 'game');
        await mkdir(join(project, 'assets'), { recursive: true });
        const file = 'assets/Game.ts';
        await writeFile(join(project, file), 'export const score = 8;');
        const digest = (text) => createHash('sha256').update(text).digest('hex');
        const fixture = join(dir, 'cli.cjs');
        await writeFile(fixture, `
            const { mkdir, readFile, writeFile } = require('node:fs/promises');
            const { join } = require('node:path');
            const sha = (text) => require('node:crypto').createHash('sha256').update(text).digest('hex');
            const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
            const mailbox = arg('--mailbox');
            const output = arg('--output');
            const request = async (name, value) => writeFile(join(mailbox, name), JSON.stringify(value));
            async function response(name) {
                for (;;) {
                    try { return JSON.parse(await readFile(join(mailbox, name), 'utf8')); }
                    catch (err) { if (err.code !== 'ENOENT') throw err; }
                    await new Promise((resolve) => setTimeout(resolve, 25));
                }
            }
            async function main() {
                const intent = await readFile(arg('--request-file'), 'utf8');
                const requirements = JSON.parse(await readFile(arg('--requirements-file'), 'utf8')).requirements;
                await request('plan-request.json', { kind: 'plan', requestId: 'plan', project: arg('--project'),
                  intent, intentSha256: sha(intent), requirements, observation: { evidence: {} } });
                if ((await response('plan-response.json')).requestId !== 'plan') throw new Error('wrong plan');
                await request('request-1.json', { kind: 'repair', requestId: 'repair', project: arg('--project'),
                  sources: { 'assets/Game.ts': { sha256: sha('export const score = 8;') } } });
                const repair = await response('response-1.json');
                if (repair.requestId !== 'repair' || repair.edits[0].content !== 'export const score = 0;')
                  throw new Error('wrong repair');
                await mkdir(output);
                await writeFile(join(output, 'intent-report.json'), JSON.stringify({
                  status: 'stopped', reason: 'round-budget', intentSha256: sha(intent),
                  rounds: Array.from({length: Number(arg('--max-rounds'))})
                }));
                process.exitCode = 1;
            }
            void main();
        `);
        const started = await jobs.start(project, { nodePath: process.execPath, root: dir, engine: dir, args: [fixture] }, input);
        const job = jobs.get(started.jobId, started.project);
        await assert.rejects(jobs.start(project, {}, input), /already running/);
        assert.equal((await jobs.next(job)).intent, intent);
        await assert.rejects(jobs.submit(job, { requestId: 'stale', response: {} }), /stale/);
        await jobs.submit(job, {
            requestId: 'plan',
            response: { goal: { steps: [{ id: 'step' }] }, coverage: [{ requirementId: 'R1' }, { requirementId: 'R2' }] },
        });
        const repair = await jobs.next(job);
        assert.equal(repair.requestId, 'repair');
        assert.equal((await jobs.read(job, { requestId: 'repair', artifact: 'source', path: file })).sha256, digest('export const score = 8;'));
        await jobs.submit(job, {
            requestId: 'repair',
            response: { edits: [{ path: file, beforeSha256: digest('export const score = 8;'),
                replacements: [{ oldText: '= 8', newText: '= 0' }] }] },
        });
        const result = await jobs.next(job);
        assert.equal(result.status, 'stopped');
        assert.equal(result.reason, 'round-budget');
        assert.equal(result.rounds, 2);
        assert.equal(await readFile(join(project, file), 'utf8'), 'export const score = 8;');
    } finally {
        jobs.dispose();
        await rm(dir, { recursive: true, force: true });
    }
});
