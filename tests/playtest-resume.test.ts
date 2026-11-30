import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
jest.mock('../src/lib/playtest/index', () => ({ readSourceState: jest.fn(), runPlaytest: jest.fn() }));
import { readSourceState, runPlaytest } from '../src/lib/playtest/index';
import { resumePlaytestIntent } from '../src/lib/playtest/resume';
import { compileEffect } from '../src/lib/playtest/effect';
const source = readSourceState as jest.Mock;
const replay = runPlaytest as jest.Mock;
const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'playtest-resume-'))); jest.clearAllMocks(); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
async function fixture(withRequirements = false) {
    const project=join(root,'project'), prior=join(root,'prior'), output=join(root,'resumed'), mailbox=join(root,'mailbox');
    await Promise.all([mkdir(project), mkdir(mailbox), mkdir(join(prior,'inspection'),{recursive:true}), mkdir(join(prior,'acceptance','round-2'),{recursive:true})]);
    const names=['intent.locked.txt','goal.generated.json','coverage.locked.json','project.config.locked.json'];
    const bytes=[Buffer.from('Add actual score and restart'),Buffer.from(JSON.stringify({schemaVersion:1,viewport:{width:720,height:720},seed:123,steps:[{id:'score',expect:[{path:'/gameplay/score',equals:0}]}]})),Buffer.from('[{"requirement":"score","steps":["score"]}]'),Buffer.from(JSON.stringify({schemaVersion:1,sourceFiles:['Game.ts'],editableFiles:['Game.ts'],webRoot:'build',build:{command:'node',args:[]}}))];
    await Promise.all(names.map((name,index)=>writeFile(join(prior,name),bytes[index])));
    await writeFile(join(prior,'inspection','project.config.json'),bytes[3]);
    await writeFile(join(prior,'inspection','iteration.json'),JSON.stringify({purpose:'inspection',project}));
    await writeFile(join(prior,'acceptance','round-2','sources.json'),JSON.stringify({buildId:'latest-source',files:{}}));
    const report: Record<string, unknown> = { schemaVersion: 1, purpose: 'intent', status: 'error', finishedAt: new Date().toISOString(),
        intentSha256: hash(bytes[0]), goalSha256: hash(bytes[1]), coverageSha256: hash(bytes[2]), rounds: [{ round: 2, buildId: 'latest-source' }] };
    if (withRequirements) {
        const requirements = Buffer.from('{"schemaVersion":1,"requirements":[{"id":"score","text":"Score starts at zero."}]}\n');
        await writeFile(join(prior, 'requirements.locked.json'), requirements);
        report.requirementsSha256 = hash(requirements);
        names.push('requirements.locked.json');
        bytes.push(requirements);
    }
    await writeFile(join(prior, 'intent-report.json'), JSON.stringify(report));
    source.mockResolvedValue({buildId:'latest-source',files:{}});
    replay.mockResolvedValue({purpose:'acceptance',status:'passed',rounds:[{round:1,buildId:'latest-source',status:'passed'}]});
    return {project,prior,output,mailbox,names,bytes};
}
test('resumes the same locked goal without planning or inspection',async()=>{const f=await fixture();const r=await resumePlaytestIntent({project:f.project,resume:f.prior,output:f.output,mailbox:f.mailbox,maxRounds:3});expect(r.status).toBe('passed');expect(r.goalSha256).toBe(hash(f.bytes[1]));expect(r.resumedFrom).toBe(f.prior);expect(replay).toHaveBeenCalledTimes(1);expect(replay).toHaveBeenCalledWith({project:f.project,config:join(f.output,f.names[3]),goal:join(f.output,f.names[1]),output:join(f.output,'acceptance'),iterate:true,mailbox:f.mailbox,maxRounds:3});for(const[i,n]of f.names.entries()){expect(await readFile(join(f.output,n))).toEqual(f.bytes[i]);expect(await readFile(join(f.prior,n))).toEqual(f.bytes[i]);}});
test('rejects sources changed since the latest attempted acceptance',async()=>{const f=await fixture();source.mockResolvedValue({buildId:'changed-source'});await expect(resumePlaytestIntent({project:f.project,resume:f.prior,output:f.output,mailbox:f.mailbox})).rejects.toThrow(/sources changed/);expect(replay).not.toHaveBeenCalled();});
test('rejects an edited frozen goal before replay',async()=>{const f=await fixture();await writeFile(join(f.prior,'goal.generated.json'),'{}');await expect(resumePlaytestIntent({project:f.project,resume:f.prior,output:f.output,mailbox:f.mailbox})).rejects.toThrow(/goal.generated.json/);expect(replay).not.toHaveBeenCalled();});

test('resumes with the identical independently supplied requirement manifest', async () => {
    const f = await fixture(true);
    const result = await resumePlaytestIntent({ project: f.project, resume: f.prior, output: f.output, mailbox: f.mailbox });
    expect(result).toMatchObject({ status: 'passed', requirementsSha256: hash(f.bytes[4]) });
    expect(await readFile(join(f.output, 'requirements.locked.json'))).toEqual(f.bytes[4]);
});

test('rejects changing the locked requirement manifest before resume', async () => {
    const f = await fixture(true);
    await writeFile(join(f.prior, 'requirements.locked.json'), '{}');
    await expect(resumePlaytestIntent({ project: f.project, resume: f.prior, output: f.output, mailbox: f.mailbox }))
        .rejects.toThrow(/requirements.locked.json/);
    expect(replay).not.toHaveBeenCalled();
});

async function effectFixture() {
    const f = await fixture(true);
    const effect = { schemaVersion: 1, kind: 'game-effect', viewport: { width: 720, height: 720 },
        steps: [{ id: 'score', expect: [{ type: 'text', target: 'score.label', equals: 'Score: 0' }] }] };
    const effectBytes = Buffer.from(`${JSON.stringify(effect, null, 2)}\n`);
    const goalBytes = Buffer.from(`${JSON.stringify(compileEffect(effect).goal, null, 2)}\n`);
    const coverageBytes = Buffer.from(JSON.stringify([{ requirementId: 'score', requirement: 'Score starts at zero.', steps: ['score'],
        matches: [{ mustIndex: 0, stepId: 'score', assertionIndex: 0 }] }]));
    const effectSha256 = hash(effectBytes), goalSha256 = hash(goalBytes);
    const reportPath = join(f.prior, 'intent-report.json');
    const prior = JSON.parse(await readFile(reportPath, 'utf8'));
    Object.assign(prior, { planKind: 'effect', effectSha256, goalSha256, coverageSha256: hash(coverageBytes), effectStatus: 'insufficient-evidence' });
    await Promise.all([writeFile(reportPath, JSON.stringify(prior)), writeFile(join(f.prior, 'goal.generated.json'), goalBytes),
        writeFile(join(f.prior, 'effect.generated.json'), effectBytes), writeFile(join(f.prior, 'coverage.locked.json'), coverageBytes)]);
    replay.mockImplementation(async ({ output }: { output: string }) => {
        const artifact = 'round-1/effect-report.json';
        const reportBytes = Buffer.from(JSON.stringify({ kind: 'game-effect-report', schemaVersion: 1, status: 'passed', effectSha256,
            steps: [{ id: 'score', observation: { runId: 'observed-run', frame: 1, sceneGeneration: 0, lastEventSeq: 0 },
                assertions: [{ status: 'passed' }] }] }));
        await mkdir(join(output, 'round-1'), { recursive: true });
        await writeFile(join(output, artifact), reportBytes);
        return { purpose: 'acceptance', status: 'passed', effectStatus: 'passed', goalSha256, effectSha256,
            rounds: [{ round: 1, buildId: 'latest-source', status: 'passed', effectReport: { path: artifact, sha256: hash(reportBytes) } }] };
    });
    return { ...f, effectBytes, goalBytes, effectSha256, goalSha256, priorReport: prior, reportPath };
}

test('resumes the original effect via effect verification and preserves both locked artifacts', async () => {
    const f = await effectFixture();
    const result = await resumePlaytestIntent({ project: f.project, resume: f.prior, output: f.output, mailbox: f.mailbox });
    expect(result).toMatchObject({ status: 'passed', planKind: 'effect', effectStatus: 'passed', effectSha256: f.effectSha256, goalSha256: f.goalSha256,
        requirementResults: [{ requirementId: 'score', status: 'passed', matches: [{ status: 'passed' }] }] });
    expect(replay.mock.calls).toHaveLength(1);
    expect(replay.mock.calls[0][0]).toMatchObject({ effect: join(f.output, 'effect.generated.json'), repairContext: 'focused' });
    expect(replay.mock.calls[0][0].goal).toBeUndefined();
    for (const dir of [f.prior, f.output]) {
        expect(await readFile(join(dir, 'effect.generated.json'))).toEqual(f.effectBytes);
        expect(await readFile(join(dir, 'goal.generated.json'))).toEqual(f.goalBytes);
    }
});

test('rejects a changed frozen effect even when its JSON still parses', async () => {
    const f = await effectFixture();
    await writeFile(join(f.prior, 'effect.generated.json'), Buffer.concat([f.effectBytes, Buffer.from('\n')]));
    await expect(resumePlaytestIntent({ project: f.project, resume: f.prior, output: f.output, mailbox: f.mailbox }))
        .rejects.toThrow(/effect.generated.json/);
    expect(replay).not.toHaveBeenCalled();
});

test('rejects a frozen low-level goal that diverges from the effect even when its hash is valid', async () => {
    const f = await effectFixture();
    const otherGoal = JSON.parse(f.goalBytes.toString('utf8'));
    otherGoal.steps[0].expect[0].equals = 'Score: 99';
    const otherBytes = Buffer.from(`${JSON.stringify(otherGoal, null, 2)}\n`);
    await Promise.all([writeFile(join(f.prior, 'goal.generated.json'), otherBytes),
        writeFile(f.reportPath, JSON.stringify({ ...f.priorReport, goalSha256: hash(otherBytes) }))]);
    await expect(resumePlaytestIntent({ project: f.project, resume: f.prior, output: f.output, mailbox: f.mailbox }))
        .rejects.toThrow(/no longer compiles to the locked goal/);
    expect(replay).not.toHaveBeenCalled();
});

test('rejects an effect artifact with absent mode metadata instead of falling back to a low-level goal', async () => {
    const f = await effectFixture();
    const { planKind, effectSha256, effectStatus, ...withoutEffect } = f.priorReport;
    await writeFile(f.reportPath, JSON.stringify(withoutEffect));
    await expect(resumePlaytestIntent({ project: f.project, resume: f.prior, output: f.output, mailbox: f.mailbox }))
        .rejects.toThrow(/Frozen effect metadata is missing/);
    expect(replay).not.toHaveBeenCalled();
});

test('rejects a reported effect acceptance with a different digest', async () => {
    const f = await effectFixture();
    replay.mockResolvedValue({ purpose: 'acceptance', status: 'passed', effectStatus: 'passed', goalSha256: f.goalSha256,
        effectSha256: hash(Buffer.from('different effect')), rounds: [] });
    const result = await resumePlaytestIntent({ project: f.project, resume: f.prior, output: f.output, mailbox: f.mailbox });
    expect(result).toMatchObject({ status: 'error', reason: 'Resumed acceptance used a different effect or goal' });
});

test('does not accept an effect when its replay result lacks proof of a frozen requirement', async () => {
    const f = await effectFixture();
    replay.mockResolvedValue({ purpose: 'acceptance', status: 'passed', effectStatus: 'passed', effectSha256: f.effectSha256,
        goalSha256: f.goalSha256, rounds: [{ round: 1, status: 'passed' }] });
    const result = await resumePlaytestIntent({ project: f.project, resume: f.prior, output: f.output, mailbox: f.mailbox });
    expect(result).toMatchObject({ status: 'error', reason: 'Resumed effect acceptance did not prove every frozen requirement',
        requirementResults: [{ requirementId: 'score', status: 'insufficient-evidence' }] });
});

test('routes real Commander --resume to frozen intent replay without requesting a new plan', async () => {
    const { Command } = await import('commander');
    const { PlaytestCommand } = await import('../src/commands/playtest');
    const resumeApi = await import('../src/lib/playtest/resume');
    const spy = jest.spyOn(resumeApi, 'resumePlaytestIntent').mockResolvedValue({ schemaVersion: 1, purpose: 'intent',
        status: 'passed', phase: 'complete', resumedFrom: '/prior', configSha256: 'config', intentSha256: 'intent',
        rounds: [], startedAt: new Date().toISOString() });
    const out = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const previousCode = process.exitCode;
    try {
        const program = new Command();
        new PlaytestCommand(program).register();
        await program.parseAsync(['playtest', '--project', '/project', '--resume', '/prior', '--output', '/new', '--mailbox', '/mailbox', '--max-rounds', '2'], { from: 'user' });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(expect.objectContaining({ project: '/project', resume: '/prior', output: '/new', mailbox: '/mailbox', maxRounds: 2, config: undefined, seed: undefined, viewport: undefined }));
        expect(replay).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(0);
    } finally { spy.mockRestore(); out.mockRestore(); process.exitCode = previousCode; }
});
