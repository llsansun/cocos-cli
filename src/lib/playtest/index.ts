import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, lstat, stat, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { isCapabilityId, isStableTargetId, verifyGoal, validateGoal } from './browser';
import { preparePlaytestProject } from './project';
import { compileEffect, evaluateEffect } from './effect';
import { serializeRepairRequest } from './repair-context';
import type { RepairContextMode } from './repair-context';
const exec = promisify(execFile);
const hash = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const text = (x: unknown) => `${JSON.stringify(x, null, 2)}\n`;
const elapsed = (start: number) => Number((performance.now() - start).toFixed(1));
export interface PlaytestOptions {
    project: string;
    config?: string;
    engine?: string;
    scene?: string;
    goal?: string;
    effect?: string;
    inspect?: boolean;
    seed?: number;
    viewport?: { width: number; height: number };
    output: string;
    iterate?: boolean;
    mailbox?: string;
    maxRounds?: number;
    repairContext?: RepairContextMode;
}
export interface PlaytestProjectConfig {
    schemaVersion: 1;
    webRoot: string;
    entry?: string;
    sourceFiles: string[];
    editableFiles: string[];
    build: {
        command: string;
        args: string[];
        timeoutMs?: number;
    };
    repairGate?: { owner: 'engine'; step: string; path: string; capability?: string; scope?: string };
    repair?: {
        command: string;
        args: string[];
        timeoutMs?: number;
    };
}
function requireThat(condition: unknown, message: string): asserts condition {
    if (!condition)
        throw new Error(message);
}
function localPath(root: string, name: string) {
    requireThat(typeof name === 'string' && !isAbsolute(name) && !name.includes('\\') && !name.split('/').includes('..') && name.length > 0, `Invalid project-relative path: ${name}`);
    const path = resolve(root, name);
    requireThat(path.startsWith(root + sep), `Path escapes project: ${name}`);
    return path;
}
async function fileInside(root: string, name: string) {
    const path = localPath(root, name);
    const actual = await realpath(path);
    requireThat(actual === path, `Symlinks are not allowed: ${name}`);
    requireThat((await lstat(actual)).isFile(), `Expected a file: ${name}`);
    return path;
}
export async function readSourceState(project: string, config: PlaytestProjectConfig) {
    const files: Record<string, {
        sha256: string;
        content: string;
    bytes?: number;
    contentOmitted?: 'binary' | 'size';
    }> = {};
    for (const name of [...config.sourceFiles].sort()) {
        const path = await fileInside(project, name);
        requireThat((await stat(path)).size <= 64 * 1024 * 1024, `Source exceeds 64 MiB: ${name}`);
        const bytes = await readFile(path);
        const editable = config.editableFiles.includes(name);
        requireThat(!editable || bytes.length <= 1024 * 1024, `Editable source exceeds 1 MiB: ${name}`);
        const binary = bytes.subarray(0, 8192).includes(0) || !isUtf8(bytes);
        requireThat(!editable || !binary, `Editable source must be text: ${name}`);
        files[name] = binary || bytes.length > 1024 * 1024
            ? { sha256: hash(bytes), content: '', bytes: bytes.length, contentOmitted: binary ? 'binary' : 'size' }
            : { sha256: hash(bytes), content: bytes.toString('utf8') };
    }
    const digest = hash(text(Object.fromEntries(Object.entries(files).map(([name, v]) => [name, v.sha256]))));
    return { files, buildId: digest };
}
async function serve(root: string) {
    const types: Record<string, string> = {
        '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.wasm': 'application/wasm', '.bin': 'application/octet-stream', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.css': 'text/css'
    };
    const server = createServer(async (req, res) => {
        try {
            if (req.method !== 'GET') {
                res.writeHead(405);
                res.end();
                return;
            }
            const url = new URL(req.url!, 'http://127.0.0.1');
            if (url.pathname === '/favicon.ico') {
                res.writeHead(204);
                res.end();
                return;
            }
            const path = await realpath(resolve(root, `.${decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)}`));
            if (!path.startsWith(root + sep) || (await lstat(path)).isDirectory())
                throw new Error('outside root');
            res.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            res.end(await readFile(path));
        }
        catch {
            res.writeHead(404);
            res.end();
        }
    });
    await new Promise<void>((done, fail) => {
        server.once('error', fail);
        server.listen(0, '127.0.0.1', done);
    });
    const addr = server.address();
    requireThat(addr && typeof addr !== 'string', 'Server failed to bind');
    return { url: `http://127.0.0.1:${addr.port}/`, close: () => new Promise<void>(done => server.close(() => done())) };
}
function validateConfig(config: PlaytestProjectConfig) {
    requireThat(config?.schemaVersion === 1, 'playtest config schemaVersion must be 1');
    requireThat(typeof config.webRoot === 'string', 'webRoot required');
    requireThat(config.build && typeof config.build.command === 'string' && Array.isArray(config.build.args) && config.build.args.every(a => typeof a === 'string'), 'build requires command and string args (no shell)');
    requireThat(Array.isArray(config.sourceFiles) && config.sourceFiles.length > 0 && config.sourceFiles.length <= 10000 && config.sourceFiles.every(f => typeof f === 'string'), 'sourceFiles required (1-10000 explicit inputs)');
    requireThat(new Set(config.sourceFiles).size === config.sourceFiles.length, 'Duplicate sourceFiles');
    requireThat(Array.isArray(config.editableFiles) && config.editableFiles.length > 0 && config.editableFiles.every(f => config.sourceFiles.includes(f)), 'editableFiles must be explicit sourceFiles');
    requireThat(config.entry === undefined || (typeof config.entry === 'string' && !config.entry.includes('..') && !config.entry.includes(':')), 'entry must be a local URL path');
    requireThat(config.build.timeoutMs === undefined || (Number.isInteger(config.build.timeoutMs) && config.build.timeoutMs > 0 && config.build.timeoutMs <= 600000), 'Invalid build timeout');
    if (config.repairGate !== undefined) {
        const gate = config.repairGate;
        requireThat(gate && gate.owner === 'engine' && typeof gate.step === 'string' && gate.step.length > 0
            && typeof gate.path === 'string' && (gate.capability === undefined ? gate.path.length > 0 : isCapabilityId(gate.capability))
            && (gate.scope === undefined || (isCapabilityId(gate.capability) && isStableTargetId(gate.scope))),
        'invalid engine repair gate');
    }
    if (config.repair !== undefined) {
        requireThat(config.repair && typeof config.repair.command === 'string' && config.repair.command.trim().length > 0 &&
            Array.isArray(config.repair.args) && config.repair.args.every(arg => typeof arg === 'string'),
        'repair requires a nonempty command and string args (no shell)');
        requireThat(config.repair.timeoutMs === undefined || (Number.isInteger(config.repair.timeoutMs) &&
            config.repair.timeoutMs > 0 && config.repair.timeoutMs <= 600000), 'Invalid repair timeout');
    }
}
export async function applySourceEdits(project: string, config: PlaytestProjectConfig, edits: any[], expected: Awaited<ReturnType<typeof readSourceState>>) {
    requireThat(Array.isArray(edits) && edits.length > 0 && edits.length <= 20, 'Repair must provide 1-20 source edits');
    const seen = new Set<string>();
    const before = new Map<string, Buffer>();
    for (const edit of edits) {
        requireThat(edit && config.editableFiles.includes(edit.path) && !seen.has(edit.path), 'Repair targets a non-editable or duplicate file');
        seen.add(edit.path);
        requireThat(typeof edit.content === 'string' && Buffer.byteLength(edit.content) <= 1024 * 1024, 'Repair content invalid/too large');
        const path = await fileInside(project, edit.path);
        const bytes = await readFile(path);
        requireThat(hash(bytes) === edit.beforeSha256 && edit.beforeSha256 === expected.files[edit.path].sha256, `Stale source repair: ${edit.path}`);
        before.set(path, bytes);
    }
    const current = await readSourceState(project, config);
    requireThat(current.buildId === expected.buildId, 'Project changed while Agent was working');
    try {
        for (const edit of edits) {
            const path = localPath(project, edit.path);
            const tmp = `${path}.playtest-${randomUUID()}`;
            try {
                await writeFile(tmp, edit.content, { flag: 'wx' });
                await rename(tmp, path);
            }
            finally {
                await unlink(tmp).catch(() => {
                });
            }
        }
    }
    catch (error) {
        for (const [path, bytes] of before)
            await writeFile(path, bytes);
        throw error;
    }
}
export async function runPlaytest(options: PlaytestOptions) {
    const project = await realpath(resolve(options.project));
    const repairContext = options.repairContext ?? 'full';
    requireThat(repairContext === 'full' || repairContext === 'focused', 'repair-context must be full or focused');
    requireThat(!options.inspect || (!options.goal && !options.effect && !options.iterate), 'Inspection cannot accept a goal or iterate repairs');
    requireThat(!(options.goal && options.effect), 'Choose a goal or an effect contract');
    requireThat(options.inspect || options.seed === undefined, 'Acceptance random seed belongs in the locked goal');
    requireThat(options.inspect || options.goal || options.effect, 'A goal or an effect contract is required unless --inspect is selected');
    const goalPath = options.goal ? await realpath(resolve(options.goal)) : undefined;
    const effectPath = options.effect ? await realpath(resolve(options.effect)) : undefined;
    const effectBytes = effectPath ? await readFile(effectPath) : undefined;
    requireThat(!effectBytes || effectBytes.length <= 128 * 1024, 'Effect contract exceeds 128 KiB');
    const compiledEffect = effectBytes ? compileEffect(JSON.parse(effectBytes.toString('utf8'))) : undefined;
    const effectSha256 = effectBytes && hash(effectBytes);
    const goalBytes = goalPath ? await readFile(goalPath) : Buffer.from(text(compiledEffect?.goal ?? { schemaVersion: 1,
        viewport: options.viewport ?? { width: 1280, height: 720 }, seed: options.seed,
        steps: [{ id: 'inspect-runtime', expect: [{ path: 'schemaVersion', equals: 1 }] }] }));
    const goal = validateGoal(JSON.parse(goalBytes.toString('utf8')));
    const goalSha256 = hash(goalBytes);
    const output = resolve(options.output);
    await mkdir(output);
    const lockedGoal = join(output, options.inspect ? 'inspection.contract.json' : 'goal.locked.json');
    await writeFile(lockedGoal, goalBytes, { flag: 'wx' });
    const lockedEffect = effectBytes && join(output, 'effect.locked.json');
    if (lockedEffect) await writeFile(lockedEffect, effectBytes!, { flag: 'wx', mode: 0o600 });
    const configPath = options.config ? await realpath(resolve(options.config)) : undefined;
    const prepared = configPath ? undefined : await preparePlaytestProject({ project, output,
        engine: options.engine, scene: options.scene, viewport: goal.viewport });
    const config: PlaytestProjectConfig = configPath ? JSON.parse(await readFile(configPath, 'utf8')) : prepared!.config;
    validateConfig(config);
    if (config.repairGate && options.iterate) {
        const { step, path, capability, scope } = config.repairGate;
        requireThat(goal.steps.find(({ id }) => id === step)?.expect.some((check) => check.path === path && check.capability === capability && check.scope === scope),
            'Engine repair gate must match a frozen goal assertion');
    }
    for (const name of config.sourceFiles) await fileInside(project, name);
    requireThat(!goalPath || !config.sourceFiles.map(f => localPath(project, f)).includes(goalPath), 'Goal must not be editable/build source');
    requireThat(!effectPath || !config.sourceFiles.map(f => localPath(project, f)).includes(effectPath), 'Effect contract must not be editable/build source');
    requireThat(!configPath || !config.editableFiles.map(f => localPath(project, f)).includes(configPath), 'Config cannot be edited by the repair Agent');
    const maxRounds = options.iterate ? (options.maxRounds ?? 6) : 1;
    requireThat(Number.isInteger(maxRounds) && maxRounds >= 1 && maxRounds <= 20, 'maxRounds must be 1-20');
    let mailbox = options.mailbox ? await realpath(resolve(options.mailbox)) : undefined;
    if (options.iterate && !mailbox && config.repair) {
        mailbox = join(output, 'repair-mailbox');
        await mkdir(mailbox, { mode: 0o700 });
    }
    requireThat(!options.iterate || mailbox, 'Iteration requires config.repair or a mailbox for a connected repair Agent');
    const log: any = {
        schemaVersion: 1, status: 'error', purpose: options.inspect ? 'inspection' : 'acceptance', goalSha256, project, autoProject: prepared?.plan, rounds: [], startedAt: new Date().toISOString(),
        ...(effectSha256 && { effectSha256 }),
    };
    const seen = new Set<string>();
    try {
        for (let round = 1; round <= maxRounds; round++) {
            const source = await readSourceState(project, config);
            if (seen.has(source.buildId)) {
                log.status = 'stopped';
                log.reason = 'source-repeated';
                break;
            }
            seen.add(source.buildId);
            const dir = join(output, `round-${round}`);
            await mkdir(dir);
            const sourceArtifact = join(dir, 'sources.json');
            const sourceBody = text(source);
            await writeFile(sourceArtifact, sourceBody);
            const row: any = {
                round, buildId: source.buildId, status: 'error', report: `round-${round}/report.json`, metrics: {},
            };
            log.rounds.push(row);
            let report: any;
            try {
                const buildStarted = performance.now();
                const built = await exec(config.build.command, config.build.args, {
                    cwd: project, env: { ...process.env, COCOS_PLAYTEST_BUILD_ID: source.buildId, COCOS_PLAYTEST_RUNTIME: resolve(__dirname, '../../../static/playtest/runtime.mjs') }, timeout: config.build.timeoutMs ?? 120000, maxBuffer: 8 * 1024 * 1024
                }).finally(() => { row.metrics.buildMs = elapsed(buildStarted); });
                await writeFile(join(dir, 'build.log'), built.stdout + built.stderr);
                requireThat((await readSourceState(project, config)).buildId === source.buildId, 'Build changed source inputs');
                const webRoot = await realpath(localPath(project, config.webRoot));
                const server = await serve(webRoot);
                const replayStarted = performance.now();
                try {
                    report = await verifyGoal({
                        url: new URL(config.entry ?? '', server.url).href, goal, outputDir: dir, expectedBuildId: source.buildId,
                        fullInspection: options.inspect === true,
                    });
                }
                finally {
                    row.metrics.replayMs = elapsed(replayStarted);
                    await server.close();
                }
            }
            catch (error: any) {
                await writeFile(join(dir, 'build.log'), String(error.stdout ?? '') + String(error.stderr ?? '') + '\n' + error.message);
                report = {
                    schemaVersion: 1, status: 'error', failure: { kind: typeof error.code === 'number' ? 'build-command' : 'build-or-host', message: error.message }, diagnostics: String(error.stdout ?? '') + String(error.stderr ?? '')
                };
                report.diagnostics = report.diagnostics.slice(-16384);
            }
            if (options.inspect && report.status === 'passed') report.status = 'observed';
            report.purpose = options.inspect ? 'inspection' : 'acceptance';
            report.goalSha256 = goalSha256;
            report.sourceBuildId = source.buildId;
            if (compiledEffect) {
                report.effect = { ...evaluateEffect(compiledEffect, report), effectSha256 };
                row.effectStatus = log.effectStatus = report.effect.status;
                const effectReport = text(report.effect);
                await writeFile(join(dir, 'effect-report.json'), effectReport);
                row.effectReport = { path: `round-${round}/effect-report.json`, sha256: hash(effectReport) };
            }
            const reportArtifact = join(dir, 'report.json');
            const reportBody = text(report);
            await writeFile(reportArtifact, reportBody);
            row.status = report.status;
            requireThat((!goalPath || hash(await readFile(goalPath)) === goalSha256) && hash(await readFile(lockedGoal)) === goalSha256, 'Goal changed during iteration');
            if (effectPath && lockedEffect) {
                requireThat(hash(await readFile(effectPath)) === effectSha256 && hash(await readFile(lockedEffect)) === effectSha256,
                    'Effect contract changed during iteration');
            }
            if (compiledEffect && log.effectStatus === 'insufficient-evidence' && report.status !== 'error') {
                log.status = 'stopped';
                log.reason = 'effect-evidence-insufficient';
                break;
            }
            if (report.status === 'passed' || report.status === 'observed') {
                requireThat((await readSourceState(project, config)).buildId === source.buildId, 'Source changed after acceptance');
                log.status = report.status;
                break;
            }
            if (round === 1 && options.iterate && config.repairGate) {
                const { step, path, capability, scope } = config.repairGate;
                const failure = report.steps?.at(-1);
                const targeted = report.status === 'failed' && failure?.id === step && failure.status === 'failed'
                    && report.steps.slice(0, -1).every((previous: { status: string }) => previous.status === 'passed')
                    && report.diffs?.some((diff: { step: string; path: string; capability?: string; evidenceScope?: string; passed: boolean }) =>
                        diff.step === step && diff.path === path && diff.capability === capability && diff.evidenceScope === scope && diff.passed === false);
                if (!targeted) {
                    log.status = report.status === 'error' ? 'error' : 'stopped';
                    log.reason = 'engine-repair-gate-not-matched';
                    break;
                }
            }
            if (report.status === 'error' && !(options.iterate && report.failure?.kind === 'build-command')) {
                log.reason = 'build-or-verification-error';
                break;
            }
            if (!options.iterate || round === maxRounds) {
                log.status = options.iterate ? 'stopped' : 'failed';
                log.reason = options.iterate ? 'round-budget' : compiledEffect ? 'effect-mismatch' : 'goal-mismatch';
                break;
            }
            const requestId = randomUUID();
            const responsePath = join(mailbox!, `response-${round}.json`);
            const fullRequest = {
                schemaVersion: 1, requestId, project, goalSha256, goal, feedback: report, sources: Object.fromEntries(config.editableFiles.map(f => [f, source.files[f]])),
                ...(config.repairGate && { repairScope: config.repairGate })
            };
            const { body, requestBytes, legacyRequestBytes } = serializeRepairRequest(repairContext, fullRequest, repairContext === 'focused' ? {
                goal: { path: lockedGoal, sha256: goalSha256 },
                report: { path: reportArtifact, sha256: hash(reportBody) },
                sources: { path: sourceArtifact, sha256: hash(sourceBody) },
                ...(lockedEffect && effectSha256 && { effect: { path: lockedEffect, sha256: effectSha256 } }),
            } : undefined);
            Object.assign(row.metrics, { repairContext, requestBytes, legacyRequestBytes });
            const requestPath = join(mailbox!, `request-${round}.json`);
            const repairStarted = performance.now();
            let response: any;
            try {
                await writeFile(requestPath, body, { flag: 'wx', mode: 0o600 });
                if (config.repair) {
                    const repairLog = join(dir, 'repair.log');
                    try {
                        const repaired = await exec(config.repair.command, config.repair.args, {
                            cwd: project,
                            env: {
                                ...process.env,
                                COCOS_PLAYTEST_REQUEST: requestPath,
                                COCOS_PLAYTEST_RESPONSE: responsePath,
                                COCOS_PLAYTEST_PROJECT: project,
                                COCOS_PLAYTEST_ROUND: String(round),
                            },
                            timeout: config.repair.timeoutMs ?? 180000,
                            maxBuffer: 8 * 1024 * 1024,
                        });
                        await writeFile(repairLog, repaired.stdout + repaired.stderr);
                    } catch (error: any) {
                        await writeFile(repairLog, String(error.stdout ?? '') + String(error.stderr ?? '') + '\n' + error.message);
                        throw new Error(`Repair command failed: ${error.message}`);
                    }
                }
                const deadline = Date.now() + 180000;
                while (Date.now() < deadline) {
                    let bytes: Buffer | undefined;
                    try {
                        bytes = await readFile(responsePath);
                    }
                    catch (error: any) {
                        if (error.code !== 'ENOENT')
                            throw error;
                    }
                    if (bytes) {
                        row.metrics.responseBytes = bytes.length;
                        requireThat(bytes.length <= 4 * 1024 * 1024, 'Agent response exceeds 4 MiB');
                        response = JSON.parse(bytes.toString('utf8'));
                        break;
                    }
                    await delay(250);
                }
            } finally {
                row.metrics.repairWaitMs = elapsed(repairStarted);
            }
            if (!response) {
                log.status = 'stopped';
                log.reason = 'repair-timeout';
                break;
            }
            requireThat(response.requestId === requestId, 'Agent response belongs to another request');
            if (response.edits === null) {
                log.status = 'stopped';
                log.reason = 'repair-unavailable';
                break;
            }
            await applySourceEdits(project, config, response.edits, source);
        }
    }
    catch (error: any) {
        log.status = 'error';
        log.reason = error.message;
    }
    log.finishedAt = new Date().toISOString();
    await writeFile(join(output, 'iteration.json'), text(log));
    return log;
}
