import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { runPlaytest, readSourceState } from './index';
import type { PlaytestOptions, PlaytestProjectConfig } from './index';
import { isCapabilityId, validateGoal } from './browser';
import type { PlaytestGoal } from './browser';
import { parseEffectRequirements, summarizeEffectCoverage, validateEffectPlan } from './effect-planning';
import type { EffectCoverage, EffectRequirement, EffectRequirementResult } from './effect-planning';

const exec = promisify(execFile);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const PLAN_TIMEOUT_MS = 600000;
const requireThat = (condition: unknown, message: string): void => { if (!condition) throw new Error(message); };
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

interface IntentRequirement { id: string; text: string; capabilities?: string[]; }
interface IntentCoverage { requirement: string; steps: string[]; requirementId?: string; matches?: Array<{ mustIndex: number; stepId: string; assertionIndex: number }>; }
interface EffectBlocker { requirementId: string; reason: string; }
export interface PlaytestIntentOptions extends PlaytestOptions { request: string; requirementsFile?: string; planningTimeoutMs?: number; planEffect?: boolean; }
export interface PlaytestIntentResult {
    schemaVersion: 1;
    purpose: 'intent';
    status: 'passed' | 'failed' | 'stopped' | 'error';
    intentSha256: string;
    requirementsSha256?: string;
    sourceBuildId?: string;
    configSha256?: string;
    goalSha256?: string;
    planKind?: 'goal' | 'effect';
    effectSha256?: string;
    effectStatus?: 'passed' | 'failed' | 'insufficient-evidence';
    planRequestSha256?: string;
    planResponseSha256?: string;
    planMetrics?: { requestBytes: number; inlineRequestBytes?: number; planningMs?: number };
    blockedRequirements?: EffectBlocker[];
    requirementResults?: EffectRequirementResult[];
    coverageSha256?: string;
    phase: 'inspection' | 'planning' | 'acceptance' | 'complete';
    inspection?: { status: string; output: string };
    planning?: { status: 'planned'; requestId: string; coverage: IntentCoverage[] };
    acceptance?: Awaited<ReturnType<typeof runPlaytest>>;
    rounds: unknown[];
    reason?: string;
    startedAt: string;
    finishedAt?: string;
}

async function readRequirementFile(path: string) {
    const maxBytes = 1024 * 1024;
    const input = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    let bytes: Buffer;
    try {
        const info = await input.stat();
        requireThat(info.isFile() && info.size <= maxBytes, 'Requirement manifest must be a regular file of at most 1 MiB');
        bytes = await input.readFile();
        requireThat(bytes.length <= maxBytes, 'Requirement manifest exceeds 1 MiB');
    } finally { await input.close(); }
    return { bytes, manifest: JSON.parse(bytes.toString('utf8')) as unknown };
}

function parseGoalRequirements(manifest: unknown): IntentRequirement[] {
    if (!object(manifest) || manifest.schemaVersion !== 1 || !Array.isArray(manifest.requirements)
        || manifest.requirements.length < 1 || manifest.requirements.length > 100
        || !Object.keys(manifest).every((key) => key === 'schemaVersion' || key === 'requirements')) {
        throw new Error('Requirement manifest version 1 requires 1-100 requirements');
    }
    const ids = new Set<string>();
    const requirements: IntentRequirement[] = manifest.requirements.map((item: unknown) => {
        if (!object(item) || !Object.keys(item).every((key) => ['id', 'text', 'capabilities'].includes(key))
            || typeof item.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(item.id)
            || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 2000) {
            throw new Error('Requirement entries must have a valid id, text, and optional capabilities');
        }
        requireThat(!ids.has(item.id), `Duplicate requirement ID: ${item.id}`);
        ids.add(item.id);
        if (item.capabilities !== undefined) {
            requireThat(Array.isArray(item.capabilities) && item.capabilities.length >= 1 && item.capabilities.length <= 16
                && new Set(item.capabilities).size === item.capabilities.length && item.capabilities.every(isCapabilityId),
                `Invalid required capabilities for ${item.id}`);
        }
        return { id: item.id, text: item.text, ...(Array.isArray(item.capabilities) && { capabilities: item.capabilities }) };
    });
    return requirements;
}

function validatePlan(value: unknown, requestId: string, viewport: PlaytestGoal['viewport'], seed: number | undefined, requirements?: IntentRequirement[]) {
    requireThat(object(value), 'Plan response must be an object');
    const response = value as Record<string, unknown>;
    requireThat(Object.keys(response).every((key) => ['schemaVersion', 'requestId', 'goal', 'coverage'].includes(key)), 'Plan response contains unsupported keys or source edits');
    requireThat(response.schemaVersion === undefined || response.schemaVersion === 1, 'Unsupported plan response schemaVersion');
    requireThat(response.requestId === requestId, 'Plan response belongs to another request');
    const goal = validateGoal(response.goal);
    requireThat(goal.viewport.width === viewport.width && goal.viewport.height === viewport.height, 'Planned viewport must match inspection');
    requireThat(seed === undefined || goal.seed === seed, 'Planned seed must preserve the requested inspection seed');
    requireThat(Array.isArray(response.coverage) && response.coverage.length > 0 && response.coverage.length <= 100, 'Plan coverage requires 1-100 requirements');
    const steps = new Map(goal.steps.map((step) => [step.id, step]));
    const pending = requirements && new Map(requirements.map((requirement) => [requirement.id, requirement]));
    const coverage: IntentCoverage[] = (response.coverage as unknown[]).map((row) => {
        const requirementKey = pending ? 'requirementId' : 'requirement';
        requireThat(object(row) && Object.keys(row).every((key) => key === requirementKey || key === 'steps'), 'Invalid plan coverage row');
        const item = row as Record<string, unknown>;
        requireThat(Array.isArray(item.steps) && item.steps.length > 0 && item.steps.length <= 100
            && item.steps.every((id) => typeof id === 'string' && steps.has(id)), 'Coverage must reference nonempty existing goal steps');
        const covered = item.steps as string[];
        if (pending) {
            const id = item.requirementId;
            const requirement = typeof id === 'string' ? pending.get(id) : undefined;
            if (!requirement) throw new Error(`Unknown or duplicate coverage requirement ID: ${typeof id === 'string' ? id : '(missing)'}`);
            pending.delete(requirement.id);
            const evidence = new Set(covered.flatMap((step) => steps.get(step)!.expect.map((check) => check.capability)));
            for (const capability of requirement.capabilities ?? []) {
                requireThat(evidence.has(capability), `Requirement ${requirement.id} needs an assertion using capability ${capability}`);
            }
            return { requirementId: requirement.id, requirement: requirement.text, steps: covered };
        }
        requireThat(typeof item.requirement === 'string' && item.requirement.trim().length > 0 && item.requirement.length <= 2000, 'Coverage requirement must be nonempty text');
        return { requirement: item.requirement as string, steps: covered };
    });
    if (pending?.size) throw new Error(`Plan omitted requirement IDs: ${[...pending.keys()].join(', ')}`);
    return { goal, coverage };
}

function effectBlockers(value: Record<string, unknown>, requestId: string, requirements: readonly EffectRequirement[]): EffectBlocker[] {
    if (value.requestId !== requestId || (value.schemaVersion !== undefined && value.schemaVersion !== 1)
        || !Object.keys(value).every((key) => ['requestId', 'schemaVersion', 'blockers'].includes(key))
        || !Array.isArray(value.blockers) || !value.blockers.length || value.blockers.length > requirements.length) {
        throw new Error('Invalid blocked effect plan');
    }
    const remaining = new Set(requirements.map(({ id }) => id));
    return value.blockers.map((entry: unknown) => {
        if (!object(entry) || !Object.keys(entry).every((key) => key === 'requirementId' || key === 'reason')
            || typeof entry.requirementId !== 'string' || !remaining.delete(entry.requirementId)
            || typeof entry.reason !== 'string' || !entry.reason.trim() || entry.reason.length > 1000) {
            throw new Error('Effect blockers require known unique requirement IDs and a reason');
        }
        return { requirementId: entry.requirementId, reason: entry.reason };
    });
}

function effectInspection(observation: Record<string, unknown>) {
    const evidence = object(observation.evidence) ? observation.evidence : undefined;
    const markers = object(evidence?.targetMarkers) ? evidence.targetMarkers : undefined;
    const scene = object(observation.scene) ? observation.scene : undefined;
    const nodes = object(scene?.byId) ? scene.byId : {};
    const entries = Array.isArray(markers?.entries) ? markers.entries : [];
    const targets = entries.slice(0, 32).flatMap((entry: unknown) => {
        if (!object(entry) || typeof entry.id !== 'string' || !entry.id.startsWith('target:') || typeof entry.nodeId !== 'string') return [];
        const candidate = Object.hasOwn(nodes, entry.nodeId) ? nodes[entry.nodeId] : undefined;
        const node = object(candidate) ? candidate : undefined;
        const bounds = object(node?.screenBounds) ? node.screenBounds : undefined;
        return [{ id: entry.id.slice('target:'.length, 87),
            ...(typeof node?.text === 'string' && { text: node.text.slice(0, 256) }),
            ...(typeof node?.active === 'boolean' && { active: node.active }),
            ...(typeof node?.interactable === 'boolean' && { interactable: node.interactable }),
            ...(bounds && { screenBounds: Object.fromEntries(['left', 'top', 'right', 'bottom']
                .filter((key) => typeof bounds[key] === 'number' && Number.isFinite(bounds[key])).map((key) => [key, bounds[key]])) }),
        }];
    });
    return { frame: observation.frame, targets, targetsTruncated: scene?.truncated === true || markers?.truncated === true || entries.length > 32 };
}

const EFFECT_PLAN_INSTRUCTIONS = [
    'Create only a player-facing effect plan from the original intent and independently supplied requirements. The inspection is current behavior and may be wrong.',
    'Return {requestId,effect:{schemaVersion:1,kind:"game-effect",viewport:{width,height},steps:[{id,actions?,holdMs?,setup?,captureRhi?,expect}]},coverage:[{requirementId,steps}]}. Use the inspection viewport. Do not return edits, engine APIs or field paths.',
    'An action is {click:"semantic.id"} or {tap:{x,y}} using viewport CSS pixels. Assertions are {type:"activation",target,occurred}, {type:"text",target,equals}, {type:"viewportInset",target,edge:"left"|"top"|"right"|"bottom",minPx}, and {type:"screenColor",point:{x,y},rgba:[r,g,b,a],tolerance?}. viewportInset measures projected layout relative to one viewport edge in CSS pixels. Reuse semantic IDs without the target: prefix.',
    'For region color use {type:"screenRegionColor",region:{x,y,width,height},rgba:[r,g,b,a],tolerance?,minCoverage}; coverage is the fraction of all framebuffer pixels in the specified viewport rectangle that match the color. Only use independently specified expectations, not the current frame as ground truth.',
    'Use every supplied requirement ID exactly once. Every must clause needs the exact predicate in a mapped step. Copy its actions, registered whitebox setup {scenario}, and captureRhi:true into the same step when specified. An activation expects one physical action; a negative activation observes at least 200 ms.',
    'Use the pinned inspection artifact and source hashes for relevant details when needed. If a requirement cannot be expressed or observed reliably, return only {requestId,blockers:[{requirementId,reason}]}.',
];

export async function readEffectRequirementResults(output: string, acceptance: Awaited<ReturnType<typeof runPlaytest>>, coverage: EffectCoverage[]) {
    const artifact: unknown = acceptance.rounds.at(-1)?.effectReport;
    if (artifact === undefined) return summarizeEffectCoverage(coverage, undefined);
    if (!object(artifact) || typeof artifact.path !== 'string' || !/^round-[1-9]\d*\/effect-report\.json$/.test(artifact.path)
        || typeof artifact.sha256 !== 'string') throw new Error('Invalid effect report reference');
    const bytes = await readFile(join(output, artifact.path));
    requireThat(sha256(bytes) === artifact.sha256, 'Effect report changed after replay');
    const report = JSON.parse(bytes.toString('utf8'));
    requireThat(report.effectSha256 === acceptance.effectSha256 && report.status === acceptance.effectStatus, 'Effect report identity does not match acceptance');
    return summarizeEffectCoverage(coverage, report);
}

/** Inspect -> external Agent planning -> frozen goal -> normal repair/verification. */
export async function runPlaytestIntent(options: PlaytestIntentOptions): Promise<PlaytestIntentResult> {
    requireThat(typeof options.request === 'string' && options.request.trim().length > 0 && Buffer.byteLength(options.request) <= 65536, 'request must contain 1-65536 bytes of intent text');
    const planningTimeoutMs = options.planningTimeoutMs ?? PLAN_TIMEOUT_MS;
    requireThat(Number.isInteger(planningTimeoutMs) && planningTimeoutMs >= 1000 && planningTimeoutMs <= 1800000, 'planningTimeoutMs must be 1000-1800000');
    requireThat(!options.goal && !options.effect && !options.inspect, 'Intent mode supplies its own inspection and goal');
    requireThat(!options.planEffect || (options.requirementsFile !== undefined && options.seed === undefined), 'Effect planning requires a requirement manifest and uses an unseeded effect contract');
    const intentBytes = Buffer.from(options.request, 'utf8');
    const intentSha256 = sha256(intentBytes);
    const suppliedRequirements = options.requirementsFile === undefined ? undefined : await readRequirementFile(options.requirementsFile);
    const effectRequirements = options.planEffect ? parseEffectRequirements(suppliedRequirements?.manifest) : undefined;
    const goalRequirements = !options.planEffect && suppliedRequirements ? parseGoalRequirements(suppliedRequirements.manifest) : undefined;
    const requirements = effectRequirements ?? goalRequirements;
    const output = resolve(options.output);
    await mkdir(output);
    const intentPath = join(output, 'intent.locked.txt');
    await writeFile(intentPath, intentBytes, { flag: 'wx', mode: 0o600 });
    const requirementsPath = join(output, 'requirements.locked.json');
    const log: PlaytestIntentResult = { schemaVersion: 1, purpose: 'intent', status: 'error', intentSha256,
        ...(effectRequirements && { planKind: 'effect' as const }),
        phase: 'inspection', rounds: [], startedAt: new Date().toISOString() };
    try {
        if (suppliedRequirements) {
            await writeFile(requirementsPath, suppliedRequirements.bytes, { flag: 'wx', mode: 0o600 });
            log.requirementsSha256 = sha256(suppliedRequirements.bytes);
        }
        const project = await realpath(resolve(options.project));
        const originalConfig = options.config ? await realpath(resolve(options.config)) : undefined;
        const originalConfigBytes = originalConfig ? await readFile(originalConfig) : undefined;
        const inspectionOutput = join(output, 'inspection');
        const inspected = await runPlaytest({ project, engine: options.engine, scene: options.scene, config: originalConfig,
            inspect: true, seed: options.seed, viewport: options.viewport, output: inspectionOutput });
        log.inspection = { status: inspected.status, output: inspectionOutput };
        requireThat(inspected.status === 'observed', 'Inspection did not obtain a runtime observation; no goal was accepted');
        const lastRound = inspected.rounds.at(-1);
        requireThat(lastRound && typeof lastRound.report === 'string' && /^round-\d+\/report\.json$/.test(lastRound.report), 'Inspection report is unavailable');
        const inspectionPath = join(inspectionOutput, lastRound.report);
        const inspectionBytes = await readFile(inspectionPath);
        const report = JSON.parse(inspectionBytes.toString('utf8'));
        requireThat(report.status === 'observed' && report.purpose === 'inspection' && object(report.lastObservation), 'Inspection report has no observed runtime data');
        const inspectedGoal = validateGoal(JSON.parse(await readFile(join(inspectionOutput, 'inspection.contract.json'), 'utf8')));
        const configBytes = originalConfigBytes ?? await readFile(join(inspectionOutput, 'project.config.json'));
        const config: PlaytestProjectConfig = JSON.parse(configBytes.toString('utf8'));
        if (originalConfig) requireThat(sha256(await readFile(originalConfig)) === sha256(configBytes), 'Project config changed during inspection');
        const configPath = join(output, 'project.config.locked.json');
        await writeFile(configPath, configBytes, { flag: 'wx', mode: 0o600 });
        log.configSha256 = sha256(configBytes);
        const source = await readSourceState(project, config);
        requireThat(source.buildId === report.sourceBuildId && report.lastObservation.build?.buildId === source.buildId, 'Source changed after inspection or runtime build identity is stale');
        log.sourceBuildId = source.buildId;
        log.phase = 'planning';
        const mailbox = options.mailbox ? await realpath(resolve(options.mailbox)) : join(output, 'agent-mailbox');
        if (!options.mailbox) {
            requireThat(config.repair, 'Intent planning requires a connected mailbox or configured external repair Agent');
            await mkdir(mailbox, { mode: 0o700 });
        }
        requireThat((await lstat(mailbox)).isDirectory(), 'Agent mailbox must be a directory');
        const requestId = randomUUID();
        const requestPath = join(mailbox, 'plan-request.json');
        const responsePath = join(mailbox, 'plan-response.json');
        const fullSources = Object.fromEntries(config.editableFiles.map((name) => [name, source.files[name]]));
        const request = { schemaVersion: 1, kind: 'plan', requestId, project, intent: options.request, intentSha256,
            sourceBuildId: source.buildId, inspection: { viewport: inspectedGoal.viewport, ...(inspectedGoal.seed !== undefined && { seed: inspectedGoal.seed }) },
            ...(requirements && { requirements, requirementsSha256: log.requirementsSha256 }),
            ...(effectRequirements && { planKind: 'effect', artifacts: { inspection: { path: inspectionPath, sha256: sha256(inspectionBytes) } } }),
            observation: effectRequirements ? effectInspection(report.lastObservation) : report.lastObservation,
            sources: effectRequirements ? Object.fromEntries(Object.entries(fullSources).map(([path, { sha256 }]) => [path, { sha256 }])) : fullSources,
            instructions: effectRequirements ? EFFECT_PLAN_INSTRUCTIONS : [
                'Plan acceptance from the original intent and real observation; do not edit project sources while planning.',
                suppliedRequirements
                    ? 'Return only {requestId,goal,coverage:[{requirementId,steps}]} JSON. Use every supplied requirement ID exactly once. Map each required capability to an assertion in at least one of the mapped steps.'
                    : 'Return only {requestId,goal,coverage:[{requirement,steps}]} JSON. No source edits or executable code.',
                'Goal shape: {schemaVersion:1,viewport:{width,height},seed?:uint32,steps:[{id,action?:Action,actions?:Action[],holdMs?:0..5000,expect:[Check]}]}. action and actions are mutually exclusive; use 1-100 steps, 1-30 checks per step, 1-20 batch actions.',
                'Action is {type:click,target:nodeId,localPoint?:{x,y}}, {type:key,key:ArrowLeft|ArrowUp|ArrowRight|ArrowDown|single-letter|digit|Enter|Escape|Space|Tab|Backspace}, or {type:swipe,target:nodeId,direction:left|right|up|down,distance:CSS-pixels,durationMs?:16..2000}.',
                'Each Check has path:JSON-Pointer-or-dot-path and exactly one of equals:JSON, approx:{value,tolerance}, range:{min,max}, count:{min,max}, contains:recursive-partial-object, sameAs/notSameAs:{step?:earlier-step,path?:reference-path,as?:string}. Use JSON Pointer escaping ~0 and ~1 for IDs.',
                'Set check.capability to an exact observed capability ID and use a path relative to its data. For authored CocosPlaytestTarget IDs, use action.target "target:<key>" and node checks {capability:"cocos.scene-entity@1",scope:"target:<key>",path:"/active",equals:true}. See evidence.targetMarkers and authored targetId values in source. Reuse IDs across name and hierarchy changes. A step can request at most eight distinct capability/target pairs.',
                'Use discovered paths/component fields and real input actions. Cover each requested behavior with meaningful assertions, including failure and reset/stability cases where relevant.',
                'For UI layout and typography, assert observed geometry and component values. screenGeometry.viewportClip describes the projected layout quad inside the canvas and browser viewport. It gives no evidence about glyph, mask, camera-viewport or overlay occlusion.',
                'For control activation, assert the intended fresh activation event and resulting game state. For a Cocos Button that emits click, assert ui-event with eventType click and its nodeId. A ui-input mouse-up alone can reach Cocos even if the browser target was an overlay. Use browser-pointer onGameCanvas to verify browser delivery when available. click.localPoint is relative to the target UITransform anchor. Mask point checks explain the selected camera’s input geometry. An engine submission trace reports batch construction, and labelMesh contains local assembler bounds. Use framebuffer samples for pixel requirements at known coordinates.',
                'Keep the inspection viewport, and preserve the requested seed when present. Do not replace task acceptance with schema/probe-readiness checks.',
                'Coverage links requirements to existing steps. Choose assertions whose expected values directly express the intended behavior.',
            ] };
        const requestBytes = json(request);
        requireThat(requestBytes.length <= 16 * 1024 * 1024, 'Planning request exceeds 16 MiB; narrow the source contract');
        if (effectRequirements) {
            log.planMetrics = { requestBytes: requestBytes.length };
            const rawBytes = Object.values(fullSources).reduce((total, { content }) => total + Buffer.byteLength(content), inspectionBytes.length);
            if (rawBytes <= 16 * 1024 * 1024) log.planMetrics.inlineRequestBytes = json({ ...request, observation: report.lastObservation, sources: fullSources }).length;
        }
        log.planRequestSha256 = sha256(requestBytes);
        await writeFile(requestPath, requestBytes, { flag: 'wx', mode: 0o600 });
        await writeFile(join(output, 'plan-request.json'), requestBytes, { flag: 'wx', mode: 0o600 });
        const planStarted = performance.now();
        const deadline = planStarted + planningTimeoutMs;
        if (config.repair) {
            try {
                const result = await exec(config.repair.command, config.repair.args, { cwd: project,
                    env: { ...process.env, COCOS_PLAYTEST_REQUEST: requestPath, COCOS_PLAYTEST_RESPONSE: responsePath,
                        COCOS_PLAYTEST_PROJECT: project, COCOS_PLAYTEST_ROUND: 'plan' },
                    timeout: Math.min(config.repair.timeoutMs ?? planningTimeoutMs, planningTimeoutMs), maxBuffer: 8 * 1024 * 1024 });
                await writeFile(join(output, 'plan-agent.log'), result.stdout + result.stderr);
            } catch (error: any) {
                await writeFile(join(output, 'plan-agent.log'), String(error.stdout ?? '') + String(error.stderr ?? '') + '\n' + error.message);
                throw new Error(`Planning Agent command failed: ${error.message}`);
            }
        }
        let responseBytes: Buffer | undefined;
        while (performance.now() < deadline) {
            try {
                const info = await lstat(responsePath);
                requireThat(info.isFile() && !info.isSymbolicLink(), 'Plan response must be a regular file');
                requireThat(info.size <= 1024 * 1024, 'Plan response exceeds 1 MiB');
                responseBytes = await readFile(responsePath);
                requireThat(responseBytes.length <= 1024 * 1024, 'Plan response exceeds 1 MiB');
                break;
            } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
            await delay(200);
        }
        requireThat(responseBytes, 'Planning Agent response timed out');
        if (log.planMetrics) log.planMetrics.planningMs = Math.round(performance.now() - planStarted);
        log.planResponseSha256 = sha256(responseBytes!);
        await writeFile(join(output, 'plan-response.json'), responseBytes!, { flag: 'wx', mode: 0o600 });
        const response: unknown = JSON.parse(responseBytes!.toString('utf8'));
        requireThat((await readSourceState(project, config)).buildId === source.buildId, 'Source changed while planning; a new inspection is required');
        requireThat(sha256(await readFile(intentPath)) === intentSha256, 'Original intent changed during planning');
        if (log.requirementsSha256) requireThat(sha256(await readFile(requirementsPath)) === log.requirementsSha256, 'Requirement manifest changed during planning');
        requireThat(sha256(await readFile(requestPath)) === sha256(requestBytes), 'Planning request changed during planning');
        requireThat(sha256(await readFile(configPath)) === sha256(configBytes), 'Locked source contract changed during planning');
        if (effectRequirements) requireThat(sha256(await readFile(inspectionPath)) === sha256(inspectionBytes), 'Inspection evidence changed during planning');
        if (originalConfig) requireThat(sha256(await readFile(originalConfig)) === sha256(configBytes), 'Project config changed while planning');
        if (effectRequirements && object(response) && Object.hasOwn(response, 'blockers')) {
            log.blockedRequirements = effectBlockers(response, requestId, effectRequirements);
            log.status = 'stopped'; log.reason = 'effect-plan-unsupported';
            return log;
        }
        const plannedEffect = effectRequirements ? validateEffectPlan(response, requestId, inspectedGoal.viewport, effectRequirements) : undefined;
        const planned = plannedEffect ?? validatePlan(response, requestId, inspectedGoal.viewport, options.seed, goalRequirements);
        const goalBytes = json(validateGoal(planned.goal)), coverageBytes = json(planned.coverage);
        const effectBytes = plannedEffect ? json(plannedEffect.effect) : undefined;
        requireThat(!effectBytes || effectBytes.length <= 128 * 1024, 'Planned effect exceeds 128 KiB');
        const goalPath = join(output, 'goal.generated.json'), coveragePath = join(output, 'coverage.locked.json');
        const effectPath = effectBytes && join(output, 'effect.generated.json');
        if (effectBytes && effectPath) {
            await writeFile(effectPath, effectBytes, { flag: 'wx', mode: 0o600 });
            log.effectSha256 = sha256(effectBytes);
        }
        await writeFile(goalPath, goalBytes, { flag: 'wx', mode: 0o600 });
        await writeFile(coveragePath, coverageBytes, { flag: 'wx', mode: 0o600 });
        log.goalSha256 = sha256(goalBytes); log.coverageSha256 = sha256(coverageBytes);
        log.planning = { status: 'planned', requestId, coverage: planned.coverage };
        log.phase = 'acceptance';
        const acceptanceOutput = join(output, 'acceptance');
        const acceptance = await runPlaytest({ project, config: configPath, ...(effectPath ? { effect: effectPath } : { goal: goalPath }),
            output: acceptanceOutput, iterate: true, mailbox, maxRounds: options.maxRounds,
            repairContext: options.repairContext ?? (effectPath ? 'focused' : undefined) });
        log.acceptance = acceptance;
        log.rounds = acceptance.rounds;
        requireThat(sha256(await readFile(intentPath)) === intentSha256 && sha256(await readFile(goalPath)) === log.goalSha256
            && sha256(await readFile(coveragePath)) === log.coverageSha256 && sha256(await readFile(configPath)) === sha256(configBytes)
            && (!log.requirementsSha256 || sha256(await readFile(requirementsPath)) === log.requirementsSha256)
            && (!effectPath || (sha256(await readFile(effectPath)) === log.effectSha256 && acceptance.effectSha256 === log.effectSha256
                && acceptance.goalSha256 === log.goalSha256 && sha256(await readFile(inspectionPath)) === sha256(inspectionBytes)))
            && sha256(await readFile(join(output, 'plan-request.json'))) === log.planRequestSha256
            && sha256(await readFile(join(output, 'plan-response.json'))) === log.planResponseSha256,
        'Intent, requirement manifest, goal, coverage, source contract, or planning artifacts changed during acceptance');
        requireThat(acceptance.purpose === 'acceptance' && ['passed', 'failed', 'stopped', 'error'].includes(acceptance.status), 'Acceptance returned an invalid task status or purpose');
        if (plannedEffect) {
            log.requirementResults = await readEffectRequirementResults(acceptanceOutput, acceptance, plannedEffect.coverage);
            requireThat(acceptance.status !== 'passed' || log.requirementResults.every(({ status }) => status === 'passed'),
                'Passed acceptance has incomplete requirement evidence');
        }
        log.status = acceptance.status;
        if (effectPath) log.effectStatus = acceptance.effectStatus;
        log.reason = acceptance.reason;
        log.phase = 'complete';
    } catch (error: any) { log.status = 'error'; log.reason = String(error.message ?? error); }
    finally {
        log.finishedAt = new Date().toISOString();
        await writeFile(join(output, 'intent-report.json'), json(log));
    }
    return log;
}
