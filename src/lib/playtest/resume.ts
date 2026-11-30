import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { readSourceState, runPlaytest } from './index';
import type { PlaytestOptions, PlaytestProjectConfig } from './index';
import { readEffectRequirementResults } from './intent';
import type { PlaytestIntentResult } from './intent';
import type { EffectCoverage } from './effect-planning';
import { validateGoal } from './browser';
import { compileEffect } from './effect';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const effectArtifact = 'effect.generated.json';
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
async function regular(path: string): Promise<Buffer> {
    const info = await lstat(path);
    check(info.isFile() && !info.isSymbolicLink() && info.size <= 16 * 1024 * 1024, `Expected bounded regular resume artifact: ${path}`);
    return readFile(path);
}

/** Replays the frozen intent and its acceptance contract after an infrastructure fix. */
export async function resumePlaytestIntent(options: PlaytestOptions & { resume: string }): Promise<PlaytestIntentResult & { resumedFrom: string; configSha256: string }> {
    check(!options.goal && !options.effect && !options.config && !options.engine && !options.scene && !options.inspect && options.seed === undefined && options.viewport === undefined,
        'Resume cannot override the locked goal, config, engine, scene, seed, viewport or inspection');
    check(!('requirementsFile' in options) || options.requirementsFile === undefined, 'Resume uses the original locked requirement manifest');
    const previous = await realpath(resolve(options.resume));
    const project = await realpath(resolve(options.project));
    const output = resolve(options.output);
    check(output !== previous && !output.startsWith(previous + sep), 'Resume output must be separate from the previous attempt');
    const prior = JSON.parse((await regular(join(previous, 'intent-report.json'))).toString('utf8'));
    check(prior.schemaVersion === 1 && prior.purpose === 'intent' && ['failed', 'stopped', 'error'].includes(prior.status)
        && typeof prior.finishedAt === 'string', 'Only a finished unsuccessful intent attempt can be resumed');
    const effectSha256 = prior.effectSha256;
    const hasEffect = effectSha256 !== undefined;
    check((prior.planKind === undefined || prior.planKind === (hasEffect ? 'effect' : 'goal'))
        && (!hasEffect || (typeof effectSha256 === 'string' && /^[0-9a-f]{64}$/.test(effectSha256))),
        'Inconsistent frozen effect metadata');
    if (!hasEffect) {
        const effectInfo = await lstat(join(previous, effectArtifact)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
        });
        check(!effectInfo && prior.acceptance?.effectSha256 === undefined && prior.effectStatus === undefined,
            'Frozen effect metadata is missing');
    }
    if (hasEffect && prior.acceptance?.effectSha256 !== undefined) {
        check(prior.acceptance.effectSha256 === effectSha256, 'Previous acceptance used a different effect contract');
    }
    const inspectionRoot = typeof prior.inspection?.output === 'string' ? await realpath(prior.inspection.output) : join(previous, 'inspection');
    const inspection = JSON.parse((await regular(join(inspectionRoot, 'iteration.json'))).toString('utf8'));
    check(inspection.purpose === 'inspection' && await realpath(inspection.project) === project, 'Resume project does not match the original inspected project');
    const names = ['intent.locked.txt', 'goal.generated.json', 'coverage.locked.json', 'project.config.locked.json'];
    const expected = [prior.intentSha256, prior.goalSha256, prior.coverageSha256, prior.configSha256];
    if (prior.requirementsSha256 !== undefined) {
        names.push('requirements.locked.json');
        expected.push(prior.requirementsSha256);
    }
    if (hasEffect) {
        names.push(effectArtifact);
        expected.push(effectSha256);
    }
    const bytes = await Promise.all(names.map((name) => regular(join(previous, name))));
    // Older intent reports did not store the config digest. Their original
    // inspection copy provides an independent byte-for-byte source contract.
    if (!expected[3]) expected[3] = hash(await regular(join(inspectionRoot, 'project.config.json')));
    for (const [index, name] of names.entries()) check(typeof expected[index] === 'string' && hash(bytes[index]) === expected[index], `Locked resume artifact changed: ${name}`);
    validateGoal(JSON.parse(bytes[1].toString('utf8')));
    let effectCoverage: EffectCoverage[] | undefined;
    if (hasEffect) {
        const effect = JSON.parse(bytes[names.indexOf(effectArtifact)].toString('utf8'));
        const compiled = compileEffect(effect);
        const regenerated = Buffer.from(`${JSON.stringify(compiled.goal, null, 2)}\n`);
        check(regenerated.equals(bytes[1]), 'Frozen effect no longer compiles to the locked goal');
        effectCoverage = JSON.parse(bytes[2].toString('utf8'));
        check(Array.isArray(effectCoverage) && effectCoverage.length > 0
            && effectCoverage.every((row) => row && Array.isArray(row.matches) && row.matches.length > 0), 'Invalid frozen effect requirement coverage');
    }
    const config: PlaytestProjectConfig = JSON.parse(bytes[3].toString('utf8'));
    const acceptancePath = join(previous, 'acceptance');
    const rounds = (await readdir(acceptancePath, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^round-[1-9]\d*$/.test(entry.name))
        .sort((a, b) => Number(a.name.slice(6)) - Number(b.name.slice(6)));
    check(rounds.length > 0, 'Previous acceptance has no source identity to resume');
    const latest = rounds.at(-1)!;
    const snapshot = JSON.parse((await regular(join(acceptancePath, latest.name, 'sources.json'))).toString('utf8'));
    const priorRound = prior.acceptance?.rounds?.at(-1) ?? prior.rounds?.at(-1);
    check(priorRound?.round === Number(latest.name.slice(6)) && priorRound?.buildId === snapshot.buildId,
        'Previous acceptance source identity is incomplete or active');
    const source = await readSourceState(project, config);
    check(source.buildId === snapshot.buildId, 'Project sources changed since the last acceptance; resume rejected');
    check(options.mailbox || config.repair, 'Resume iteration requires a connected mailbox or configured repair Agent');
    const mailbox = options.mailbox ? await realpath(resolve(options.mailbox)) : undefined;
    if (mailbox) check((await lstat(mailbox)).isDirectory(), 'Resume mailbox must be a directory');
    await mkdir(output);
    const report: PlaytestIntentResult & { resumedFrom: string; configSha256: string } = {
        schemaVersion: 1, purpose: 'intent', status: 'error', phase: 'acceptance', resumedFrom: previous,
        intentSha256: expected[0], goalSha256: expected[1], coverageSha256: expected[2], configSha256: expected[3],
        ...(hasEffect && { planKind: 'effect' as const, effectSha256 }),
        ...(prior.requirementsSha256 !== undefined && { requirementsSha256: prior.requirementsSha256 }),
        sourceBuildId: source.buildId, planning: prior.planning, inspection: prior.inspection,
        rounds: [], startedAt: new Date().toISOString(),
    };
    try {
        for (const [index, name] of names.entries()) await writeFile(join(output, name), bytes[index], { flag: 'wx', mode: 0o600 });
        const contract = hasEffect ? { effect: join(output, effectArtifact) } : { goal: join(output, names[1]) };
        const acceptanceOutput = join(output, 'acceptance');
        const acceptance = await runPlaytest({ project, config: join(output, names[3]), ...contract,
            output: acceptanceOutput, iterate: true, mailbox, maxRounds: options.maxRounds,
            repairContext: options.repairContext ?? (hasEffect ? 'focused' : undefined) });
        report.acceptance = acceptance; report.rounds = acceptance.rounds;
        for (const [index, name] of names.entries()) {
            check(hash(await regular(join(output, name))) === expected[index] && hash(await regular(join(previous, name))) === expected[index], `Protected resume artifact changed during acceptance: ${name}`);
        }
        check(acceptance.purpose === 'acceptance' && ['passed', 'failed', 'stopped', 'error'].includes(acceptance.status), 'Resume returned an invalid acceptance result');
        if (effectCoverage) {
            check(acceptance.effectSha256 === effectSha256 && acceptance.goalSha256 === expected[1],
                'Resumed acceptance used a different effect or goal');
            check(acceptance.status !== 'passed' || acceptance.effectStatus === 'passed', 'Resumed effect acceptance did not prove success');
            report.requirementResults = await readEffectRequirementResults(acceptanceOutput, acceptance, effectCoverage);
            check(acceptance.status !== 'passed' || report.requirementResults.every((requirement) => requirement.status === 'passed'),
                'Resumed effect acceptance did not prove every frozen requirement');
            if (acceptance.effectStatus !== undefined) {
                check(['passed', 'failed', 'insufficient-evidence'].includes(acceptance.effectStatus), 'Resume returned an invalid effect result');
                report.effectStatus = acceptance.effectStatus;
            }
        }
        report.status = acceptance.status; report.reason = acceptance.reason; report.phase = 'complete';
    } catch (error: any) { report.status = 'error'; report.reason = String(error.message ?? error); }
    finally {
        report.finishedAt = new Date().toISOString();
        await writeFile(join(output, 'intent-report.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    }
    return report;
}
