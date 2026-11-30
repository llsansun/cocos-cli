const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { access, link, lstat, mkdir, readFile, realpath, unlink, writeFile } = require('node:fs/promises');
const { isAbsolute, join, relative, sep } = require('node:path');

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_REPLY_BYTES = 1024 * 1024;
const CHUNK_SIZE = 3_000;
const sha = (data) => createHash('sha256').update(data).digest('hex');

function requireThat(condition, message) {
    if (!condition) throw new Error(message);
}

function normalizeIntent(input) {
    const { intent, requirements, maxRounds = 6, viewport = '1280x720', seed = 123 } = input;
    requireThat(typeof intent === 'string' && intent.trim() && intent.length <= 20_000,
        'Provide the exact nonempty text following /playtest.');
    requireThat(Number.isInteger(maxRounds) && maxRounds >= 1 && maxRounds <= 20, 'Round limit must be 1–20.');
    const size = /^([1-9]\d{0,3})x([1-9]\d{0,3})$/.exec(viewport);
    requireThat(size && Number(size[1]) <= 4096 && Number(size[2]) <= 4096, 'Viewport must be WIDTHxHEIGHT (up to 4096 per side).');
    requireThat(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'Seed must be an unsigned 32-bit integer.');
    requireThat(Array.isArray(requirements) && requirements.length && requirements.length <= 100,
        'List every explicit acceptance requirement as a verbatim excerpt of the user intent.');
    const seen = new Set();
    const rows = requirements.map(({ text, capabilities }, index) => {
        requireThat(typeof text === 'string' && text.trim() && text.length <= 2000 && intent.includes(text) && !seen.has(text),
            'Each requirement must be a unique verbatim excerpt of the original user text.');
        seen.add(text);
        return { id: `R${index + 1}`, text, ...(capabilities !== undefined && { capabilities }) };
    });
    return { intent, maxRounds, viewport, seed, requirements: { schemaVersion: 1, requirements: rows } };
}

async function readData(file, optional = false) {
    try {
        const info = await lstat(file);
        requireThat(info.isFile() && info.size <= MAX_FILE_BYTES, 'The artifact must be a bounded regular file.');
        const data = await readFile(file);
        requireThat(data.length <= MAX_FILE_BYTES, 'Artifact size limit exceeded.');
        return data;
    } catch (error) {
        if (optional && error.code === 'ENOENT') return undefined;
        throw error;
    }
}

async function json(file, optional = false) {
    const bytes = await readData(file, optional);
    return bytes && JSON.parse(bytes.toString('utf8'));
}

async function resolveCli(sdkPath, nodePath = 'node', enginePath) {
    requireThat(isAbsolute(sdkPath || ''), 'Set cocosPlaytest.cliRoot to an absolute Cocos CLI or SDK directory.');
    requireThat(nodePath === 'node' || isAbsolute(nodePath), 'Set cocosPlaytest.nodePath to Node.js or its absolute executable path.');
    const root = await realpath(sdkPath);
    const manifest = await json(join(root, 'package.json'));
    requireThat(manifest.name === 'cocos-cli', 'The configured CLI root is not a cocos-cli package.');
    const [source, dist] = await Promise.all([
        access(join(root, 'src', 'cli.ts')).then(() => true, () => false),
        access(join(root, 'dist', 'cli.js')).then(() => true, () => false),
    ]);
    requireThat(source || dist, 'Cannot find the Cocos CLI entrypoint.');
    const engine = enginePath ? await realpath(enginePath) : join(root, 'packages', 'engine');
    const engineManifest = await json(join(engine, 'package.json'));
    return {
        root, nodePath, args: source ? ['--import', 'tsx', 'src/cli.ts'] : ['dist/cli.js'], engine,
        cliVersion: manifest.version, engineVersion: engineManifest.version,
    };
}

function beneath(root, file) {
    const subpath = relative(root, file);
    return subpath && !subpath.startsWith('..' + sep) && subpath !== '..' && !isAbsolute(subpath);
}

async function sourceBytes(project, file, sources) {
    requireThat(typeof file === 'string' && Object.hasOwn(sources, file), 'Source path is outside the current CLI request.');
    const target = join(project, file);
    requireThat(beneath(project, target) && (await realpath(target)) === target,
        'Source must be a regular project file without symlink indirection.');
    const data = await readData(target);
    requireThat(sha(data) === sources[file].sha256, 'Source changed after this request. Start a new job.');
    return data;
}

function replaceUnique(content, changes) {
    requireThat(Array.isArray(changes) && changes.length > 0 && changes.length <= 20, 'Supply 1–20 precise replacements.');
    for (const { oldText, newText } of changes) {
        requireThat(typeof oldText === 'string' && oldText.length > 0 && typeof newText === 'string',
            'Replacement text must have a nonempty oldText and a string newText.');
        const at = content.indexOf(oldText);
        requireThat(at >= 0 && content.indexOf(oldText, at + 1) < 0,
            'Each oldText must occur exactly once in the current revision.');
        content = content.slice(0, at) + newText + content.slice(at + oldText.length);
    }
    return content;
}

function pointerValue(value, pointer) {
    if (pointer === undefined || pointer === '') return value;
    requireThat(typeof pointer === 'string' && pointer.startsWith('/'), 'Use a JSON Pointer beginning with /.');
    for (const part of pointer.slice(1).split('/')) {
        const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
        requireThat(value !== null && typeof value === 'object' && Object.hasOwn(value, key), 'No such field in this evidence.');
        value = value[key];
    }
    return value;
}

function chunk(text, offset = 0) {
    requireThat(Number.isInteger(offset) && offset >= 0 && offset <= text.length, 'Invalid artifact offset.');
    const end = Math.min(text.length, offset + CHUNK_SIZE);
    return { offset, length: text.length, content: text.slice(offset, end), nextOffset: end < text.length ? end : null };
}

function eventsFor(job) {
    const log = createWriteStream(job.log, { flags: 'ax', mode: 0o600 });
    const args = [...job.cli.args, 'playtest', '--project', job.project, '--engine', job.cli.engine,
        '--request-file', join(job.root, 'intent.txt'), '--requirements-file', join(job.root, 'requirements.json'),
        '--mailbox', job.mailbox, '--output', job.output, '--max-rounds', String(job.maxRounds),
        '--repair-context', 'focused', '--viewport', job.viewport, '--seed', String(job.seed),
        '--planning-timeout', '900000'];
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(job.cli.nodePath, args, {
        cwd: job.cli.root, env, detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    job.child = child;
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    log.on('error', (error) => { job.diagnostic = error.message; });
    child.on('error', (error) => { job.diagnostic = error.message; });
    child.on('close', (code, signal) => {
        log.end();
        job.exit = { code, signal };
    });
}

function summary(job, request, phase, round) {
    const common = {
        jobId: job.id, phase, round, requestId: request.requestId,
        sources: Object.fromEntries(Object.entries(request.sources || {}).slice(0, 24).map(([file, data]) => [file, data.sha256])),
    };
    if (phase === 'repair') {
        const { diffs, ...feedback } = request.feedback || {};
        return {
            ...common, goalSha256: request.goalSha256, ...feedback,
            diffs: (diffs || []).slice(0, 8).map(({ step, path, capability, op, expected, actual, missing, capabilityIssue }) =>
                ({ step, path, capability, op, expected: small(expected), actual: small(actual), missing, capabilityIssue })),
        };
    }
    const observation = request.observation || {};
    const nodes = Object.values(observation.scene?.byId || {});
    const interesting = nodes.filter(({ components }) => (components || []).some(({ type }) =>
        type === 'cc.Label' || type === 'cc.Button' || !type.startsWith('cc.')));
    return {
        ...common, intent: request.intent, inspection: request.inspection, requirements: request.requirements,
        capabilities: observation.evidence?.capabilities,
        nodes: (interesting.length ? interesting : nodes).slice(0, 22).map(({ id }) => id),
        nodeCount: nodes.length,
        evidenceHint: 'Use read with JSON Pointers, such as /scene/tree or /scene/byId/<escaped-node-id>. Full CLI instructions are available at request pointer /instructions.',
    };
}

function small(value) {
    const exact = JSON.stringify(value);
    return exact && exact.length > 150 ? { preview: exact.slice(0, 150) } : value;
}

class PlaytestJobs {
    constructor(storage) {
        this.storage = storage;
        this.jobs = new Map();
        this.running = new Set();
    }

    async start(projectPath, cli, input) {
        const contract = normalizeIntent(input);
        const project = await realpath(projectPath);
        await access(join(project, 'assets'));
        requireThat(!this.running.has(project), 'A Playtest job is already running in this project.');
        this.running.add(project);
        const id = randomUUID();
        const root = join(this.storage, id);
        const job = {
            ...contract, id, root, project, cli, mailbox: join(root, 'mailbox'), output: join(root, 'evidence'),
            log: join(root, 'cli.log'), round: 0,
        };
        try {
            await mkdir(job.mailbox, { recursive: true, mode: 0o700 });
            await Promise.all([
                writeFile(join(root, 'intent.txt'), contract.intent, { flag: 'wx', mode: 0o600 }),
                writeFile(join(root, 'requirements.json'), JSON.stringify(contract.requirements), { flag: 'wx', mode: 0o600 }),
                writeFile(join(root, 'run.json'), JSON.stringify({
                    id, project, engine: cli.engine, cliRoot: cli.root, engineVersion: cli.engineVersion,
                    cliVersion: cli.cliVersion, intentSha256: sha(contract.intent), maxRounds: job.maxRounds,
                }, null, 2), { flag: 'wx', mode: 0o600 }),
            ]);
            eventsFor(job);
            this.jobs.set(id, job);
            job.child.once('close', () => this.running.delete(project));
            return {
                jobId: id, phase: 'pending', stage: 'inspection', project, maxRounds: job.maxRounds,
                intent: job.intent, requirements: job.requirements.requirements, output: job.output,
                engineVersion: cli.engineVersion, engine: cli.engine, cliVersion: cli.cliVersion,
            };
        } catch (error) {
            this.running.delete(project);
            throw error;
        }
    }

    get(jobId, project) {
        const job = this.jobs.get(jobId);
        requireThat(job && job.project === project, 'No matching Playtest job in this workspace.');
        return job;
    }

    async next(job, token, waitMs = 14_000) {
        const deadline = Date.now() + waitMs;
        do {
            if (token?.isCancellationRequested) return this.cancel(job);
            if (job.cancelled || job.exit) return this.result(job);
            const round = job.round;
            const file = round === 0 ? 'plan-request.json' : `request-${round}.json`;
            const request = await json(join(job.mailbox, file), true);
            if (request && round === job.round) {
                requireThat(request.project === job.project && typeof request.requestId === 'string', 'CLI request identity mismatch.');
                if (round === 0) {
                    requireThat(request.intent === job.intent && request.intentSha256 === sha(job.intent), 'CLI intent round trip failed.');
                }
                job.request = request;
                return summary(job, request, round === 0 ? 'plan' : 'repair', round);
            }
            await new Promise((resolve) => setTimeout(resolve, 350));
        } while (Date.now() < deadline);
        return {
            jobId: job.id, phase: 'pending', stage: job.round ? 'acceptance' : 'inspection',
            round: job.round || undefined, maxRounds: job.maxRounds,
        };
    }

    async read(job, input) {
        const request = job.request;
        if (job.exit && input.artifact === 'report' && !input.requestId) {
            const final = await json(join(job.output, 'intent-report.json'));
            return chunk(JSON.stringify(pointerValue(final, input.pointer), null, 2), input.offset);
        }
        requireThat(request && (input.requestId === undefined || request.requestId === input.requestId),
            'Call next until it returns a plan or repair request, then read the relevant evidence.');
        if (input.artifact === 'source') {
            const fromRequest = request.sources?.[input.path];
            const text = (await sourceBytes(job.project, input.path, request.sources || {})).toString('utf8');
            return { path: input.path, sha256: fromRequest.sha256, ...chunk(text, input.offset) };
        }
        let value;
        if (input.artifact === 'request') value = request;
        if (input.artifact === 'observation') value = request.observation;
        if (input.artifact === 'goal' && job.round > 0) value = await json(join(job.output, 'acceptance', 'goal.locked.json'));
        if (input.artifact === 'report' && job.round > 0) value = await json(join(job.output, 'acceptance', `round-${job.round}`, 'report.json'));
        requireThat(value !== undefined, 'That artifact is unavailable in the current phase.');
        return chunk(JSON.stringify(pointerValue(value, input.pointer), null, 2), input.offset);
    }

    async submit(job, input) {
        const request = job.request;
        requireThat(!job.exit && !job.cancelled && !job.submitting && request?.requestId === input.requestId && request,
            'The CLI request is stale or already being answered.');
        const { response } = input;
        requireThat(response && typeof response === 'object' && !Array.isArray(response), 'Provide a structured response.');
        job.submitting = true;
        try {
            const round = job.round;
            let body;
            if (round === 0) {
                const { goal, coverage } = response;
                requireThat(goal && Array.isArray(goal.steps) && coverage?.length === job.requirements.requirements.length,
                    'Planning requires a goal and coverage for every requirement ID.');
                requireThat(job.requirements.requirements.every(({ id }) => coverage.some((row) => row.requirementId === id)),
                    'The plan omitted a locked requirement.');
                body = { requestId: request.requestId, goal, coverage };
            } else {
                requireThat(response.edits === null || (Array.isArray(response.edits) && response.edits.length >= 1
                    && response.edits.length <= 20), 'Provide one to twenty versioned edits or edits:null.');
                const edits = response.edits && await Promise.all(response.edits.map(async (edit) => {
                    const { path: file, beforeSha256, replacements } = edit;
                    const old = await sourceBytes(job.project, file, request.sources || {});
                    requireThat(beforeSha256 === sha(old), 'Repair does not match the CLI source digest.');
                    const content = typeof edit.content === 'string' ? edit.content
                        : replaceUnique(old.toString('utf8'), replacements);
                    return { path: file, beforeSha256, content };
                }));
                body = { requestId: request.requestId, edits };
            }
            const bytes = JSON.stringify(body) + '\n';
            requireThat(Buffer.byteLength(bytes) <= MAX_REPLY_BYTES, 'The proposed response exceeds the CLI size limit.');
            requireThat(!job.cancelled && !job.exit, 'The CLI finished while handling this request.');
            const filename = round === 0 ? 'plan-response.json' : `response-${round}.json`;
            const temporary = join(job.mailbox, '.' + randomUUID() + '.tmp');
            await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
            try {
                await link(temporary, join(job.mailbox, filename));
            } finally {
                await unlink(temporary);
            }
            job.request = undefined;
            job.round = round + 1;
            return { jobId: job.id, phase: 'submitted', next: 'next', forRound: round };
        } finally {
            job.submitting = false;
        }
    }

    cancel(job) {
        if (!job.exit && !job.cancelled) {
            job.cancelled = true;
            const pid = job.child.pid;
            if (pid && process.platform !== 'win32') {
                try {
                    process.kill(-pid, 'SIGTERM');
                } catch (error) {
                    if (error.code !== 'ESRCH') throw error;
                }
            } else {
                job.child.kill();
            }
        }
        return { jobId: job.id, phase: 'terminal', status: 'cancelled', output: job.output };
    }

    async result(job) {
        if (job.cancelled) return { jobId: job.id, phase: 'terminal', status: 'cancelled', output: job.output };
        const report = await json(join(job.output, 'intent-report.json'), true);
        const base = { jobId: job.id, phase: 'terminal', output: job.output, cliExit: job.exit, maxRounds: job.maxRounds };
        if (!report) {
            const diagnostic = (await readData(job.log, true))?.toString('utf8').slice(-1600);
            return { ...base, status: 'error', diagnostic: job.diagnostic || diagnostic || 'CLI returned no intent report.' };
        }
        const validPass = job.exit.code === 0 && report.status === 'passed' && report.acceptance?.status === 'passed'
            && report.intentSha256 === sha(job.intent) && typeof report.goalSha256 === 'string'
            && report.goalSha256 === report.acceptance.goalSha256;
        if (!validPass && report.inspection?.status && report.inspection.status !== 'observed') {
            const inspection = await json(join(job.output, 'inspection', 'round-1', 'report.json'), true);
            base.diagnostic = inspection?.failure?.message?.slice(-2400);
        }
        const last = report.rounds?.at(-1);
        if (last && Number.isInteger(last.round) && last.round >= 1 && last.round <= job.maxRounds) {
            const lastDir = join(job.output, 'acceptance', `round-${last.round}`);
            const [initial, final, verification] = await Promise.all([
                json(join(job.output, 'inspection', 'round-1', 'sources.json'), true),
                json(join(lastDir, 'sources.json'), true),
                json(join(lastDir, 'report.json'), true),
            ]);
            if (initial?.files && final?.files) {
                base.changes = Object.keys(final.files)
                    .filter((file) => final.files[file]?.sha256 !== initial.files[file]?.sha256)
                    .slice(0, 30);
            }
            if (verification && verification.goalSha256 === report.goalSha256 && Array.isArray(verification.steps)) {
                base.steps = verification.steps.length;
                base.checks = verification.steps.reduce((count, step) => count + (step.checks?.length || 0), 0);
                base.failures = (verification.diffs || []).slice(0, 8).map(({ step, path, capability, expected, actual }) =>
                    ({ step, path, capability, expected: small(expected), actual: small(actual) }));
            }
        }
        return {
            ...base, status: validPass ? 'passed' : report.status === 'passed' ? 'error' : report.status,
            reason: validPass ? undefined : report.reason || 'CLI did not confirm complete acceptance.',
            rounds: report.rounds?.length,
            goalSha256: report.goalSha256, coverage: report.planning?.coverage,
            report: join(job.output, 'intent-report.json'),
        };
    }

    dispose() {
        for (const job of this.jobs.values()) {
            if (!job.exit) this.cancel(job);
        }
    }
}

module.exports = { PlaytestJobs, normalizeIntent, pointerValue, replaceUnique, resolveCli };
