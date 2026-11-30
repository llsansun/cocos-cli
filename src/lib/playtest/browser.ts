import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

type Obj = Record<string, unknown>;
export type GoalStatus = 'passed' | 'failed' | 'error';
interface GoalReference { step?: string; path?: string; capability?: string; scope?: string | null; as?: 'string'; }
export interface GoalCheck {
    path: string; capability?: string; scope?: string; equals?: unknown; approx?: { value: number; tolerance: number };
    contains?: Obj; notContains?: Obj; range?: { min: number; max: number }; count?: { min: number; max: number };
    sameAs?: GoalReference; notSameAs?: GoalReference;
}
export type GoalAction = { type: 'click'; target: string; localPoint?: { x: number; y: number }; requireStable?: true }
    | { type: 'tap'; x: number; y: number }
    | { type: 'key'; key: string }
    | { type: 'swipe'; target: string; direction: 'left' | 'right' | 'up' | 'down'; distance: number; durationMs?: number };
interface PixelTracePoint { id: string; x: number; y: number; }
export interface ScreenRegion extends PixelTracePoint {
    width: number; height: number; rgba: [number, number, number, number]; tolerance: number;
}
interface EvidenceQuery { capability: string; scope: string; fields?: string[]; }
interface CaptureSelection { scene: boolean; samples: boolean; uiTrace: boolean; }
interface FrameCaptureOptions {
    queries?: EvidenceQuery[]; screenPoints?: PixelTracePoint[]; pixelTrace?: PixelTracePoint[];
    screenRegions?: ScreenRegion[]; captureRhi?: true;
}
export interface PlaytestGoal {
    schemaVersion: 1;
    viewport: { width: number; height: number };
    seed?: number;
    steps: Array<Omit<FrameCaptureOptions, 'queries'> & {
        id: string; action?: GoalAction; actions?: GoalAction[]; holdMs?: number; setup?: { scenario: string }; expect: GoalCheck[];
    }>;
}
export interface RuntimeObservation extends Obj {
    schemaVersion: 1;
    runId: string;
    frame: number;
    scene: Obj & { generation: number };
    build: Obj;
    events: Array<Obj & { seq: number }>;
    render: Obj;
}
export interface CheckResult {
    path: string; op: 'equals' | 'approx' | 'contains' | 'notContains' | 'range' | 'count' | 'sameAs' | 'notSameAs'; expected: unknown; actual?: unknown;
    capability?: string; evidenceScope?: string; capabilityIssue?: CapabilityIssue; referenceCapabilityIssue?: CapabilityIssue;
    missing?: true; reference?: GoalCheck['sameAs']; referenceMissing?: true; measuredCount?: number; passed: boolean; scope?: { afterSeq: number }; matched?: unknown;
}
interface CapabilityIssue { status: 'missing' | 'partial' | 'unavailable' | 'invalid'; reason: string; }
interface ObservationMarker { runId: string; frame: number; sceneGeneration: number; lastEventSeq: number; }
export type GoalActionResult = GoalAction & {
    input: 'cdp-mouse' | 'cdp-keyboard' | 'cdp-touch'; resolved: unknown;
    targetIssue?: string;
    focus?: { canvasIndex: number; id: string; visible: boolean; documentFocused: boolean; canvasFocused: boolean };
    dispatch?: { sequence: number; startedAfterMs: number; elapsedMs: number; sincePreviousStartMs: number | null };
}
export interface GoalStepResult {
    id: string; status: GoalStatus; baseline?: ObservationMarker; observation?: ObservationMarker;
    action?: GoalActionResult;
    actions?: GoalActionResult[];
    inputEvidence?: { afterSeq: number; historyIncomplete: boolean; detailsOmitted: boolean; events: RuntimeObservation['events'] };
    pixelTrace?: Obj;
    rhiTrace?: Obj;
    screenRegions?: Obj;
    setup?: Obj;
    checks: CheckResult[]; failure?: string; stability?: { requiredMs: number; elapsedMs: number; distinctFrames: number };
}
export interface VerifyGoalResult {
    schemaVersion: 1; status: GoalStatus; url: string; goalSha256?: string; startedAt: string; finishedAt?: string;
    viewport?: PlaytestGoal['viewport']; runId?: string; build?: Obj; initial?: ObservationMarker;
    steps: GoalStepResult[]; diffs: Array<CheckResult & { step: string }>;
    diagnostics: Array<{ domain: string; level: string; message: string }>;
    browserErrorCount?: number; browserStderrTail?: string; browserGraphics?: string; randomSeed?: number; inputMode?: 'mouse-keyboard' | 'touch-keyboard';
    failure?: { message: string; step: string | null }; cleanupError?: string;
    diagnosticsTruncated?: boolean; runtimeStatus?: Obj; lastObservation?: RuntimeObservation;
}
export interface VerifyGoalOptions {
    url: string; goal: unknown; outputDir: string; expectedBuildId?: string;
    startupTimeoutMs?: number; stepTimeoutMs?: number; fullInspection?: boolean;
}

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_EVIDENCE_BYTES = 112 * 1024;
const MAX_SCOPED_QUERIES = 8;
const MAX_SCOPED_FIELDS = 32;
const has = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const object = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const integer = (value: unknown, min: number, max: number): value is number => finite(value) && Number.isInteger(value) && value >= min && value <= max;
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 300;
export function isCapabilityId(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 80 && /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+@[1-9][0-9]{0,5}$/.test(value);
}
export function isStableTargetId(value: unknown): value is string {
    return typeof value === 'string' && value.trim() === value && /^target:[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(value);
}
const absolutePointer = (value: unknown): value is string => text(value) && value.startsWith('/') && !/~(?![01])/u.test(value);
function requireThat(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

function jsonBytes(value: unknown, limit: number, name: string): Buffer {
    const seen = new Set<object>();
    let nodes = 0;
    function visit(item: unknown, depth: number): void {
        requireThat(++nodes <= 60000 && depth <= 30, `${name}: JSON structure exceeds limits`);
        if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
        if (typeof item === 'number') { requireThat(Number.isFinite(item), `${name}: non-finite number`); return; }
        requireThat(Array.isArray(item) || object(item), `${name}: non-JSON value`);
        requireThat(!seen.has(item), `${name}: cyclic JSON`);
        seen.add(item);
        if (Array.isArray(item)) {
            for (let i = 0; i < item.length; i++) { requireThat(has(item, String(i)), `${name}: sparse array`); visit(item[i], depth + 1); }
        } else {
            const proto = Object.getPrototypeOf(item);
            requireThat(proto === Object.prototype || proto === null, `${name}: non-plain object`);
            for (const value of Object.values(item)) visit(value, depth + 1);
        }
        seen.delete(item);
    }
    visit(value, 0);
    const bytes = Buffer.from(JSON.stringify(value));
    requireThat(bytes.length <= limit, `${name}: exceeds ${limit} bytes`);
    return bytes;
}
function keys(value: unknown, allowed: string[], name: string): asserts value is Obj {
    requireThat(object(value) && Object.keys(value).every((key) => allowed.includes(key)), `${name}: unknown keys or non-object`);
}
function segments(path: unknown, capability?: string): string[] {
    if (capability !== undefined) {
        requireThat(path === '' || absolutePointer(path), 'capability path must be a JSON Pointer relative to the capability (empty string selects its root)');
        if (path === '') return [];
    }
    requireThat(text(path), 'expect.path must be non-empty');
    if (path.startsWith('/')) {
        requireThat(!/~(?![01])/u.test(path), `invalid JSON Pointer ${path}`);
        return path.slice(1).split('/').map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'));
    }
    const parts = path.split('.');
    requireThat(parts.every(Boolean), `invalid dotted path ${path}`);
    return parts;
}
export function validateGoal(input: unknown): PlaytestGoal {
    // Clone the validated JSON so caller mutations cannot change a running replay.
    const value: unknown = JSON.parse(jsonBytes(input, 128 * 1024, 'goal').toString('utf8'));
    keys(value, ['schemaVersion', 'viewport', 'steps', 'seed'], 'goal');
    requireThat(!has(value, 'seed') || integer(value.seed, 0, 0xffffffff), 'seed must be an unsigned 32-bit integer');
    requireThat(value.schemaVersion === 1, 'goal.schemaVersion must be 1');
    keys(value.viewport, ['width', 'height'], 'goal.viewport');
    requireThat(integer(value.viewport.width, 1, 4096) && integer(value.viewport.height, 1, 4096), 'viewport dimensions must be integers in [1,4096]');
    const { width, height } = value.viewport;
    requireThat(Array.isArray(value.steps) && integer(value.steps.length, 1, 100), 'goal needs 1-100 steps');
    const ids = new Set<string>();
    for (const step of value.steps) {
        keys(step, ['id', 'action', 'actions', 'holdMs', 'pixelTrace', 'screenPoints', 'screenRegions', 'captureRhi', 'setup', 'expect'], 'step');
        requireThat(text(step.id) && !ids.has(step.id), 'step IDs must be non-empty and unique');
        ids.add(step.id);
        requireThat(!has(step, 'holdMs') || (finite(step.holdMs) && step.holdMs >= 0 && step.holdMs <= 5000), 'holdMs must be a finite number in [0,5000]');
        for (const [name, limit] of [['pixelTrace', 2], ['screenPoints', 4]] as const) {
            if (!has(step, name)) continue;
            const points = step[name];
            requireThat(Array.isArray(points) && integer(points.length, 1, limit), `${name} requires between 1 and ${limit} points`);
            const pointIds = new Set<string>();
            for (const point of points) {
                keys(point, ['id', 'x', 'y'], `${name} point`);
                requireThat(text(point.id) && point.id.length <= 64 && !pointIds.has(point.id), `${name} point IDs must be unique and at most 64 characters`);
                requireThat(name !== 'screenPoints' || !['__proto__', 'prototype', 'constructor'].includes(point.id), 'screenPoints contains an invalid ID');
                requireThat(finite(point.x) && finite(point.y) && point.x >= 0 && point.x < width
                    && point.y >= 0 && point.y < height, `${name} points must be inside the goal viewport`);
                pointIds.add(point.id);
            }
        }
        if (has(step, 'setup')) {
            keys(step.setup, ['scenario'], 'step.setup');
            requireThat(typeof step.setup.scenario === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(step.setup.scenario),
                'step.setup.scenario must name a registered whitebox scenario');
        }
        requireThat(!has(step, 'captureRhi') || step.captureRhi === true, 'captureRhi must be true when supplied');
        if (has(step, 'screenRegions')) {
            requireThat(Array.isArray(step.screenRegions) && integer(step.screenRegions.length, 1, 4), 'screenRegions requires 1-4 regions');
            const regionIds = new Set<string>();
            for (const region of step.screenRegions) {
                keys(region, ['id', 'x', 'y', 'width', 'height', 'rgba', 'tolerance'], 'screen region');
                requireThat(typeof region.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(region.id)
                    && !['__proto__', 'prototype', 'constructor'].includes(region.id)
                    && !regionIds.has(region.id), 'screen region IDs must be safe and unique');
                requireThat(finite(region.x) && finite(region.y) && finite(region.width) && finite(region.height)
                    && region.x >= 0 && region.y >= 0 && region.width > 0 && region.height > 0
                    && region.x + region.width <= width && region.y + region.height <= height, 'screen region must be inside the goal viewport');
                requireThat(Array.isArray(region.rgba) && region.rgba.length === 4 && region.rgba.every((channel) => integer(channel, 0, 255))
                    && integer(region.tolerance, 0, 255), 'screen region needs four byte channels and a byte tolerance');
                regionIds.add(region.id);
            }
        }
        requireThat(!(has(step, 'action') && has(step, 'actions')), 'step.action and step.actions are mutually exclusive');
        if (has(step, 'actions')) requireThat(Array.isArray(step.actions) && integer(step.actions.length, 1, 20), 'step.actions requires 1-20 actions');
        const actions = has(step, 'action') ? [step.action] : has(step, 'actions') ? step.actions as unknown[] : [];
        for (const action of actions) {
            requireThat(object(action), 'action must be an object');
            if (action.type === 'key') {
                keys(action, ['type', 'key'], 'key action');
                requireThat(typeof action.key === 'string' && keyboardKey(action.key) !== undefined, 'unsupported keyboard key');
            } else if (action.type === 'tap') {
                keys(action, ['type', 'x', 'y'], 'tap action');
                requireThat(finite(action.x) && finite(action.y) && action.x >= 0 && action.x < width
                    && action.y >= 0 && action.y < height, 'tap coordinates must be inside the goal viewport');
            } else if (action.type === 'swipe') {
                keys(action, ['type', 'target', 'direction', 'distance', 'durationMs'], 'swipe action');
                requireThat(text(action.target) && ['left', 'right', 'up', 'down'].includes(String(action.direction)), 'swipe requires target and direction');
                requireThat(finite(action.distance) && action.distance > 0 && action.distance <= 4096, 'invalid swipe distance');
                requireThat(!has(action, 'durationMs') || integer(action.durationMs, 16, 2000), 'invalid swipe duration');
            } else {
                keys(action, ['type', 'target', 'localPoint', 'requireStable'], 'action');
                requireThat(action.type === 'click' && text(action.target), 'action requires click and a semantic target');
                requireThat(!has(action, 'requireStable') || (action.requireStable === true && isStableTargetId(action.target)), 'stable click requires an authored target ID');
                if (has(action, 'localPoint')) {
                    keys(action.localPoint, ['x', 'y'], 'click.localPoint');
                    requireThat(finite(action.localPoint.x) && finite(action.localPoint.y), 'click.localPoint expects finite x and y');
                }
            }
        }
        requireThat(Array.isArray(step.expect) && integer(step.expect.length, 1, 30), `${step.id}: expect requires 1-30 checks`);
        for (const check of step.expect) {
            keys(check, ['path', 'capability', 'scope', 'equals', 'approx', 'contains', 'notContains', 'range', 'count', 'sameAs', 'notSameAs'], 'expect');
            requireThat(!has(check, 'capability') || isCapabilityId(check.capability), 'invalid evidence capability ID');
            requireThat(!has(check, 'scope') || (isCapabilityId(check.capability) && isStableTargetId(check.scope)), 'evidence scope requires a capability and a stable target ID');
            const capability = check.capability as string | undefined;
            segments(check.path, capability);
            const ops = ['equals', 'approx', 'contains', 'notContains', 'range', 'count', 'sameAs', 'notSameAs'].filter((op) => has(check, op));
            requireThat(ops.length === 1, 'each check requires exactly one comparison');
            if (ops[0] === 'approx') {
                keys(check.approx, ['value', 'tolerance'], 'approx');
                requireThat(finite(check.approx.value) && finite(check.approx.tolerance) && check.approx.tolerance >= 0, 'invalid approximation');
            } else if (ops[0] === 'sameAs' || ops[0] === 'notSameAs') {
                const reference = check[ops[0]];
                keys(reference, ['step', 'path', 'capability', 'scope', 'as'], ops[0]);
                requireThat(has(reference, 'step') || has(reference, 'path') || has(reference, 'capability') || has(reference, 'scope'), 'state reference needs a step, path, capability or scope');
                if (has(reference, 'step')) requireThat(text(reference.step) && reference.step !== step.id && ids.has(reference.step), 'state reference step must reference an earlier step');
                requireThat(!has(reference, 'capability') || isCapabilityId(reference.capability), 'invalid reference capability ID');
                requireThat(!has(reference, 'scope') || (isCapabilityId(reference.capability ?? capability)
                    && (reference.scope === null || isStableTargetId(reference.scope))), 'invalid reference evidence scope');
                segments(has(reference, 'path') ? reference.path : check.path, (reference.capability as string | undefined) ?? capability);
                requireThat(!has(reference, 'as') || reference.as === 'string', 'state reference as only supports string');
            } else if (ops[0] === 'range' || ops[0] === 'count') {
                const bounds = check[ops[0]];
                keys(bounds, ['min', 'max'], ops[0]);
                requireThat(finite(bounds.min) && finite(bounds.max) && bounds.min <= bounds.max, 'invalid range');
                if (ops[0] === 'count') requireThat(integer(bounds.min, 0, 100000) && integer(bounds.max, 0, 100000), 'invalid count bounds');
            } else if (ops[0] === 'contains' || ops[0] === 'notContains') {
                const match = check[ops[0]];
                requireThat(object(match) && Object.keys(match).length > 0, `${ops[0]} requires a non-empty partial object`);
                if (ops[0] === 'notContains') {
                    requireThat(check.capability === 'cocos.input-events@1' && check.path === '' && check.scope === undefined
                        && actions.length > 0, 'notContains requires a complete fresh input event window after an action');
                }
            }
        }
    }
    const goal = value as unknown as PlaytestGoal;
    scopedQueries(goal);
    return goal;
}

function* goalEvidenceReads(goal: PlaytestGoal) {
    for (const step of goal.steps) {
        for (const check of step.expect) {
            yield { step: step.id, path: check.path, capability: check.capability, scope: check.scope };
            const reference = check.sameAs ?? check.notSameAs;
            if (reference) yield {
                step: reference.step ?? step.id, path: reference.path ?? check.path,
                capability: reference.capability ?? check.capability,
                scope: reference.scope === null ? undefined : reference.scope ?? check.scope,
            };
        }
    }
}

function scopedQueries(goal: PlaytestGoal): Map<string, EvidenceQuery[]> {
    const queries = new Map<string, EvidenceQuery[]>();
    for (const { step, path, capability, scope } of goalEvidenceReads(goal)) {
        if (capability === undefined || scope === undefined) continue;
        const [field] = segments(path, capability);
        requireThat(field === undefined || (field.trim().length > 0 && !['__proto__', 'prototype', 'constructor'].includes(field)),
            `${step}: scoped checks must select an own top-level field or the entire entity`);
        const entries = queries.get(step) ?? [];
        const existing = entries.find((entry) => entry.capability === capability && entry.scope === scope);
        if (existing) {
            if (field === undefined) delete existing.fields;
            else if (existing.fields && !existing.fields.includes(field)) existing.fields.push(field);
            continue;
        }
        requireThat(entries.length < MAX_SCOPED_QUERIES, `${step}: at most ${MAX_SCOPED_QUERIES} distinct scoped queries can be observed together`);
        entries.push({ capability, scope, ...(field !== undefined && { fields: [field] }) });
        queries.set(step, entries);
    }
    for (const [step, entries] of queries) {
        requireThat(entries.every(({ fields }) => !fields || fields.length <= MAX_SCOPED_FIELDS),
            `${step}: a scoped query may select at most ${MAX_SCOPED_FIELDS} fields`);
    }
    return queries;
}

const IDENTITY_CAPTURE: CaptureSelection = { scene: false, samples: false, uiTrace: false };
const STRUCTURED_CAPTURE: CaptureSelection = { ...IDENTITY_CAPTURE, scene: true };
const SAMPLE_CAPTURE: CaptureSelection = { ...STRUCTURED_CAPTURE, samples: true };
const UI_TRACE_CAPTURE: CaptureSelection = { ...IDENTITY_CAPTURE, uiTrace: true };
const FULL_CAPTURE: CaptureSelection = { ...SAMPLE_CAPTURE, uiTrace: true };
const IDENTITY_FIELDS = new Set(['schemaVersion', 'runId', 'frame', 'build', 'engineVersion', 'projectId', 'events', 'eventsTruncated', 'lifecycle']);
const RENDER_METADATA = new Set(['backend', 'canvasPx', 'viewportCssPx', 'dpr', 'diagnosticOverlays', 'drawCalls', 'triangles', 'screenSamples', 'pixelTrace', 'screenRegions', 'rhiTrace']);
const AUTO_SAMPLE_FIELDS = new Set(['samples', 'regions', 'regionsTruncated', 'sampleSelection']);
const NODE_FIELDS = new Set(['name', 'id', 'sourceUuid', 'active', 'layer', 'position', 'scale', 'rotationEuler', 'worldPosition',
    'screenBounds', 'screenGeometry', 'path', 'namePath', 'text', 'interactable']);
const ARRAY_INDEX = /^(0|[1-9]\d*)$/;

function sceneCapture([field, ...tail]: string[]): CaptureSelection {
    if (field === 'generation') return IDENTITY_CAPTURE;
    if (field === 'aliases') return STRUCTURED_CAPTURE;
    let nodePath = field === 'byId' ? tail.slice(1) : field === 'tree' ? tail : [];
    while (nodePath[0] === 'children' && ARRAY_INDEX.test(nodePath[1] ?? '')) nodePath = nodePath.slice(2);
    const [property, componentIndex, componentField] = nodePath;
    if (NODE_FIELDS.has(property)) return STRUCTURED_CAPTURE;
    if (property === 'components' && ARRAY_INDEX.test(componentIndex ?? '') && componentField) {
        return componentField === 'meshGeometry' ? { ...STRUCTURED_CAPTURE, uiTrace: true } : STRUCTURED_CAPTURE;
    }
    // A complete node/component can contain Label meshGeometry linked by the UI trace.
    return FULL_CAPTURE;
}

function captureForRead(path: string, capability?: string, scope?: string): CaptureSelection {
    if (scope !== undefined) return capability === 'cocos.scene-entity@1' ? IDENTITY_CAPTURE : FULL_CAPTURE;
    const fields = segments(path, capability);
    switch (capability) {
    case 'cocos.scene@1': return fields[0] === 'generation' ? STRUCTURED_CAPTURE : sceneCapture(fields);
    case 'cocos.gameplay@1': case 'cocos.interaction@1': return STRUCTURED_CAPTURE;
    case 'cocos.input-events@1': case 'cocos.webgl2-point-trace@1':
    case 'cocos.webgl2-region-color@1': case 'cocos.webgl2-rhi-trace@1': return IDENTITY_CAPTURE;
    case 'cocos.ui-submissions@1': return UI_TRACE_CAPTURE;
    case 'cocos.webgl2-framebuffer-samples@1': return SAMPLE_CAPTURE;
    case undefined: break;
    default: return FULL_CAPTURE;
    }
    const [root, field] = fields;
    if (IDENTITY_FIELDS.has(root)) return IDENTITY_CAPTURE;
    if (root === 'scene') return sceneCapture(fields.slice(1));
    if (root === 'gameplay' || root === 'gameplayTruncated' || root === 'interaction') return STRUCTURED_CAPTURE;
    if (root === 'render') {
        if (RENDER_METADATA.has(field)) return IDENTITY_CAPTURE;
        if (AUTO_SAMPLE_FIELDS.has(field)) return SAMPLE_CAPTURE;
        if (field === 'uiTrace') return UI_TRACE_CAPTURE;
    }
    // Unknown providers or broad legacy selectors may depend on the entire snapshot.
    return FULL_CAPTURE;
}

export function planGoalCapture(goal: PlaytestGoal): Map<string, CaptureSelection> {
    const captures = new Map(goal.steps.map(({ id }) => [id, { ...IDENTITY_CAPTURE }]));
    for (const { step, path, capability, scope } of goalEvidenceReads(goal)) {
        const capture = captures.get(step)!;
        const needed = captureForRead(path, capability, scope);
        capture.scene ||= needed.scene;
        capture.samples ||= needed.samples;
        capture.uiTrace ||= needed.uiTrace;
    }
    return captures;
}

export function observationExpression(capture: CaptureSelection | undefined, {
    queries, screenPoints, pixelTrace, screenRegions, captureRhi,
}: FrameCaptureOptions = {}): string {
    const api = 'globalThis.__cocosPlaytest';
    const unscoped = pixelTrace ? `typeof ${api}.observeWithPixelTrace === 'function'
        ? ${api}.observeWithPixelTrace(${JSON.stringify(pixelTrace)})
        : ${api}.observe().then(value => ({ ...value, render: { ...value.render, pixelTrace: { status: 'unavailable', reason: 'pixel-trace-api-unavailable' } } }))`
        : `${api}.observe()`;
    const extra = { ...(queries?.length && { queries }), ...(screenPoints && { screenPoints }), ...(pixelTrace && { pixelTrace }) };
    const legacy = queries?.length || screenPoints ? `typeof ${api}.observeScoped === 'function'
        ? ${api}.observeScoped(${JSON.stringify({ queries: [], ...extra })}) : (${unscoped})` : unscoped;
    // A broad comparison of legacy observation objects expects their original shape.
    if (!screenRegions && !captureRhi && (!capture || (capture.scene && capture.samples && capture.uiTrace))) return legacy;
    return `typeof ${api}.observeSelected === 'function'
        ? ${api}.observeSelected(${JSON.stringify({ ...(capture ?? FULL_CAPTURE), ...extra,
            ...(screenRegions && { screenRegions }), ...(captureRhi && { captureRhi }) })}) : (${legacy})`;
}

function partialMatch(actual: unknown, expected: Obj): boolean {
    return object(actual) && Object.entries(expected).every(([key, value]) => has(actual, key) &&
        (object(value) ? partialMatch(actual[key], value) : isDeepStrictEqual(actual[key], value)));
}
interface PathValue { found: boolean; value: unknown; capabilityIssue?: CapabilityIssue; }
function lookup(state: unknown, path: string, capability?: string): PathValue {
    let actual: unknown = state;
    for (const key of segments(path, capability)) {
        if ((!object(actual) && !Array.isArray(actual)) || !has(actual, key) || (Array.isArray(actual) && !/^(0|[1-9]\d*)$/.test(key))) return { found: false, value: undefined };
        actual = (actual as Obj)[key];
    }
    return { found: true, value: actual };
}
function readCheckValue(state: RuntimeObservation | undefined, path: string, capability?: string, evidenceScope?: string, afterSeq?: number): PathValue {
    if (capability === undefined) return lookup(state, path);
    const missing = (status: CapabilityIssue['status'], reason: string): PathValue =>
        ({ found: false, value: undefined, capabilityIssue: { status, reason } });
    const envelope = state?.evidence;
    if (envelope === undefined) return missing('missing', 'evidence-envelope-unavailable');
    if (!object(envelope) || envelope.schemaVersion !== 1 || !object(envelope.capabilities)) return missing('invalid', 'unsupported-evidence-envelope');
    let capabilities = envelope.capabilities;
    if (evidenceScope !== undefined) {
        const scoped = envelope.scopes;
        if (!object(scoped) || !has(scoped, evidenceScope)) return missing('missing', 'scoped-evidence-unavailable');
        const selected = scoped[evidenceScope];
        if (!object(selected)) return missing('invalid', 'invalid-scoped-evidence');
        capabilities = selected;
    }
    if (!has(capabilities, capability)) return missing('missing', 'capability-not-advertised');
    const entry = capabilities[capability];
    if (!object(entry)) return missing('invalid', 'invalid-capability-entry');
    const hasRetainedEventWindow = entry.status === 'partial' && entry.reason === 'input-event-history-truncated'
        && capability === 'cocos.input-events@1' && entry.dataPath === '/events' && path === '' && afterSeq !== undefined
        && !!state?.events.some(({ seq }) => seq === afterSeq + 1)
        && state.events.filter(({ seq }) => seq > afterSeq).every(({ seq }, index) => seq === afterSeq + index + 1);
    if (!hasRetainedEventWindow && (entry.status === 'partial' || entry.status === 'unavailable')) {
        return missing(entry.status, text(entry.reason) ? entry.reason : 'capability-data-incomplete');
    }
    if ((!hasRetainedEventWindow && entry.status !== 'available') || !absolutePointer(entry.dataPath)) return missing('invalid', 'invalid-capability-data-path');
    if (evidenceScope !== undefined && entry.dataPath !== `/evidence/scopedData/${evidenceScope}/${capability}`) {
        return missing('invalid', 'scoped-capability-data-path-mismatch');
    }
    const root = lookup(state, entry.dataPath);
    if (!root.found) return missing('invalid', 'capability-data-path-missing');
    return lookup(root.value, path, capability);
}
function compare(state: RuntimeObservation, check: GoalCheck, afterSeq?: number, snapshots: Map<string, RuntimeObservation> = new Map()): CheckResult {
    const op = has(check, 'equals') ? 'equals' : has(check, 'approx') ? 'approx' : has(check, 'range') ? 'range' : has(check, 'count') ? 'count' : has(check, 'sameAs') ? 'sameAs' : has(check, 'notSameAs') ? 'notSameAs' : has(check, 'notContains') ? 'notContains' : 'contains';
    const observesEventJournal = check.capability === undefined ? check.path === 'events' || check.path === '/events'
        : check.capability === 'cocos.input-events@1' && check.path === '';
    const scope = (op === 'contains' || op === 'notContains') && afterSeq !== undefined && observesEventJournal ? { afterSeq } : undefined;
    const { found, value: actual, capabilityIssue } = readCheckValue(state, check.path, check.capability, check.scope, scope?.afterSeq);
    const reference = check.sameAs ?? check.notSameAs;
    const other = reference ? readCheckValue(reference.step ? snapshots.get(reference.step) : state, reference.path ?? check.path,
        reference.capability ?? check.capability, reference.scope === null ? undefined : reference.scope ?? check.scope) : undefined;
    const expected = reference ? (reference.as === 'string' && other?.found ? String(other.value) : other?.value) : check[op];
    const visible = scope && Array.isArray(actual) ? actual.filter((event: unknown) => object(event) && finite(event.seq) && event.seq > scope.afterSeq) : actual;
    const candidates = Array.isArray(visible) ? visible : object(visible) ? Object.values(visible) : [];
    const matched: unknown = op === 'contains' || op === 'notContains'
        ? candidates.find((item) => partialMatch(item, (check.contains ?? check.notContains)!)) : undefined;
    const measuredCount = op === 'count' && (Array.isArray(actual) || object(actual)) ? Object.keys(actual).length : undefined;
    const passed = found && (op === 'sameAs' ? other?.found === true && isDeepStrictEqual(actual, expected) : op === 'notSameAs' ? other?.found === true && !isDeepStrictEqual(actual, expected) : op === 'equals' ? isDeepStrictEqual(actual, expected) : op === 'approx'
        ? finite(actual) && Math.abs(actual - check.approx!.value) <= check.approx!.tolerance
        : op === 'range' ? finite(actual) && actual >= check.range!.min && actual <= check.range!.max
        : op === 'count' ? measuredCount !== undefined && measuredCount >= check.count!.min && measuredCount <= check.count!.max
        : op === 'notContains' ? scope !== undefined && Array.isArray(visible) && matched === undefined : matched !== undefined);
    return { path: check.path, op, expected, ...(check.capability !== undefined && { capability: check.capability }),
        ...(check.scope !== undefined && { evidenceScope: check.scope }),
        ...(capabilityIssue && { capabilityIssue }), ...(other?.capabilityIssue && { referenceCapabilityIssue: other.capabilityIssue }),
        ...(reference ? { reference, ...(!other?.found ? { referenceMissing: true as const } : {}) } : {}), ...(found ? { actual: focused(visible) } : { missing: true as const }), passed,
        ...(measuredCount !== undefined ? { measuredCount } : {}), ...(scope ? { scope } : {}), ...(matched !== undefined ? { matched: focused(matched) } : {}) };
}
function focused(value: unknown): unknown {
    const bytes = Buffer.from(JSON.stringify(value));
    return bytes.length <= 2048 ? value : { truncated: true, bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), preview: bytes.toString('utf8', 0, 1000) };
}
function marker(value: RuntimeObservation): ObservationMarker {
    return { runId: value.runId, frame: value.frame, sceneGeneration: value.scene.generation, lastEventSeq: value.events.reduce((max, event) => Math.max(max, event.seq), 0) };
}
function collectInputEvidence(value: RuntimeObservation, afterSeq: number): NonNullable<GoalStepResult['inputEvidence']> {
    const recent = value.events.filter(({ seq, kind }) => seq > afterSeq &&
        ['browser-pointer', 'ui-input', 'ui-event', 'input'].includes(String(kind)));
    const limit = 12;
    return { afterSeq, historyIncomplete: (value.events[0]?.seq ?? afterSeq + 1) > afterSeq + 1,
        detailsOmitted: recent.length > limit,
        events: recent.length > limit ? [...recent.slice(0, 6), ...recent.slice(-6)] : recent };
}
function buildIdentity(build: Obj): string | undefined {
    const id = build.buildId ?? build.id ?? build.candidateId;
    return text(id) ? id : undefined;
}

function keyboardKey(key: string): { key: string; code: string; windowsVirtualKeyCode: number; nativeVirtualKeyCode: number } | undefined {
    const special: Record<string, [string, number, string?]> = {
        ArrowLeft: ['ArrowLeft', 37], ArrowUp: ['ArrowUp', 38], ArrowRight: ['ArrowRight', 39], ArrowDown: ['ArrowDown', 40],
        Enter: ['Enter', 13], Escape: ['Escape', 27], Space: ['Space', 32, ' '], Tab: ['Tab', 9], Backspace: ['Backspace', 8],
    };
    const entry = special[key] ?? (/^[a-zA-Z]$/.test(key) ? [`Key${key.toUpperCase()}`, key.toUpperCase().charCodeAt(0)] as [string, number]
        : /^[0-9]$/.test(key) ? [`Digit${key}`, key.charCodeAt(0)] as [string, number] : undefined);
    return entry ? { key: entry[2] ?? key, code: entry[0], windowsVirtualKeyCode: entry[1], nativeVirtualKeyCode: entry[1] } : undefined;
}

interface Browser { send(method: string, params?: Obj): Promise<Obj>; close(): Promise<void>; }
async function openBrowser(report: VerifyGoalResult, timeout: number): Promise<Browser> {
    requireThat(typeof WebSocket === 'function', 'Node.js 22+ with built-in WebSocket required');
    const candidates = process.env.CHROME_PATH ? [process.env.CHROME_PATH] : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
        : process.platform === 'win32' ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
            .filter((dir): dir is string => !!dir).map((dir) => join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'))
            : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
    let executable: string | undefined;
    for (const path of candidates) if (await access(path).then(() => true, () => false)) { executable = path; break; }
    requireThat(executable, 'Chrome not found; set CHROME_PATH');
    const profile = await mkdtemp(join(tmpdir(), 'cocos-playtest-'));
    const software = process.env.PREVIEW_SOFTWARE_GPU === '1';
    report.browserGraphics = software ? 'swiftshader-requested' : 'chrome-default';
    const child = spawn(executable, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
        '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--force-color-profile=srgb', ...(software ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let spawnError: Error | undefined;
    let tail = '';
    child.on('error', (error) => { spawnError = error; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { tail = (tail + chunk).slice(-3000); });
    let socket: WebSocket | undefined;
    const pending = new Map<number, { timer: ReturnType<typeof setTimeout>; method: string; done(value: Obj): void; fail(error: Error): void }>();
    const close = async (): Promise<void> => {
        if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
        for (const request of pending.values()) { clearTimeout(request.timer); request.fail(new Error('Chrome is closing')); }
        pending.clear();
        if (child.pid && child.exitCode === null && child.signalCode === null) {
            const exited = new Promise<boolean>((done) => child.once('exit', () => done(true)));
            child.kill();
            if (!await Promise.race([exited, delay(1800, false, { ref: false })])) {
                child.kill('SIGKILL');
                await Promise.race([exited, delay(1800, false, { ref: false })]);
            }
        }
        await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    };
    try {
        const deadline = Date.now() + timeout;
        let port = '';
        do {
            if (spawnError) throw spawnError;
            requireThat(child.exitCode === null && child.signalCode === null, `Chrome exited at startup (${child.exitCode ?? child.signalCode})`);
            const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return ''; throw error; });
            [port] = file.split('\n');
            if (/^\d+$/.test(port)) break;
            await delay(30);
        } while (Date.now() < deadline);
        requireThat(/^\d+$/.test(port), 'Chrome debugging port timed out');
        const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(timeout) });
        requireThat(response.ok, `Chrome target returned HTTP ${response.status}`);
        const target = await response.json() as Obj;
        requireThat(typeof target.webSocketDebuggerUrl === 'string', 'Chrome target has no DevTools URL');
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        socket = ws;
        await new Promise<void>((done, fail) => {
            const timer = setTimeout(() => fail(new Error('DevTools connection timed out')), timeout);
            ws.addEventListener('open', () => { clearTimeout(timer); done(); }, { once: true });
            ws.addEventListener('error', () => { clearTimeout(timer); fail(new Error('DevTools connection failed')); }, { once: true });
        });
        const diagnostic = (domain: string, level: string, message: unknown): void => {
            if (report.diagnostics.length < 50) report.diagnostics.push({ domain, level, message: String(message).slice(0, 1000) });
            else report.diagnosticsTruncated = true;
            if (level === 'error') report.browserErrorCount = (report.browserErrorCount ?? 0) + 1;
        };
        ws.addEventListener('close', () => {
            for (const request of pending.values()) { clearTimeout(request.timer); request.fail(new Error('DevTools connection closed')); }
            pending.clear();
        });
        ws.addEventListener('message', ({ data }) => {
            // CDP payloads are only accepted from the loopback browser we started.
            const msg = JSON.parse(String(data)) as { id?: number; result?: Obj; error?: { message: string }; method?: string; params?: any };
            const request = msg.id === undefined ? undefined : pending.get(msg.id);
            if (request) {
                clearTimeout(request.timer); pending.delete(msg.id!);
                if (msg.error) request.fail(new Error(`${request.method}: ${msg.error.message}`)); else request.done(msg.result ?? {});
            } else if (msg.method === 'Runtime.exceptionThrown') diagnostic('page', 'error', msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
            else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(msg.params.type))
                diagnostic('console', msg.params.type === 'warning' ? 'warning' : 'error', msg.params.args.map((arg: any) => arg.value ?? arg.description ?? arg.type).join(' '));
            else if (msg.method === 'Log.entryAdded' && ['error', 'warning'].includes(msg.params.entry.level)) {
                const { source, level, text: message, url } = msg.params.entry;
                if (!(source === 'network' && /\/favicon\.ico(?:[?#]|$)/.test(url ?? ''))) diagnostic(`browser:${source}`, level, message);
            }
        });
        let id = 0;
        return { close, send(method, params = {}) {
            const requestId = ++id;
            return new Promise<Obj>((done, fail) => {
                const timer = setTimeout(() => { pending.delete(requestId); fail(new Error(`${method}: timed out`)); }, timeout);
                pending.set(requestId, { timer, method, done, fail });
                try { ws.send(JSON.stringify({ id: requestId, method, params })); }
                catch (error) { clearTimeout(timer); pending.delete(requestId); fail(new Error(messageOf(error))); }
            });
        } };
    } catch (error) { if (tail) report.browserStderrTail = tail; await close(); throw error; }
}
async function evaluate(browser: Browser, expression: string): Promise<unknown> {
    const output = await browser.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (output.exceptionDetails) {
        const details = output.exceptionDetails as { exception?: { description: string }; text?: string };
        throw new Error(details.exception?.description ?? details.text ?? 'runtime evaluation failed');
    }
    return (output.result as { value?: unknown }).value;
}
async function focusGameCanvas(browser: Browser, baseline: ObservationMarker): Promise<NonNullable<GoalActionResult['focus']>> {
    await browser.send('Page.bringToFront');
    const surface = await evaluate(browser, 'globalThis.__cocosPlaytest.inputSurface?.()');
    requireThat(object(surface) && integer(surface.canvasIndex, 0, 10000) && typeof surface.id === 'string'
        && surface.runId === baseline.runId && surface.sceneGeneration === baseline.sceneGeneration
        && integer(surface.frame, baseline.frame, Number.MAX_SAFE_INTEGER), 'running game canvas identity is unavailable or stale');
    const document = await browser.send('DOM.getDocument', { depth: 0 });
    const root = document.root as Obj;
    const matches = await browser.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'canvas' });
    requireThat(Array.isArray(matches.nodeIds) && integer(matches.nodeIds[surface.canvasIndex], 1, Number.MAX_SAFE_INTEGER), 'running game canvas is no longer in the document');
    await browser.send('DOM.focus', { nodeId: matches.nodeIds[surface.canvasIndex] });
    const state = await evaluate(browser, `(() => { const canvas = document.querySelectorAll('canvas')[${surface.canvasIndex}]; return { id: canvas?.id ?? '', visible: !document.hidden, documentFocused: document.hasFocus(), canvasFocused: document.activeElement === canvas }; })()`);
    requireThat(object(state) && state.id === surface.id && state.visible === true && state.documentFocused === true && state.canvasFocused === true, 'game canvas did not receive visible keyboard focus');
    return { canvasIndex: surface.canvasIndex, id: surface.id, visible: true, documentFocused: true, canvasFocused: true };
}

function validateObservation(value: unknown): RuntimeObservation {
    requireThat(object(value) && value.schemaVersion === 1 && text(value.runId) && integer(value.frame, 0, Number.MAX_SAFE_INTEGER) &&
        object(value.scene) && integer(value.scene.generation, 0, Number.MAX_SAFE_INTEGER) && object(value.build) && Object.keys(value.build).length > 0 && object(value.render) &&
        Array.isArray(value.events) && value.events.length <= 1000, 'invalid runtime observation');
    if (has(value, 'evidence')) {
        const { evidence, ...core } = value;
        const coreBytes = jsonBytes(core, MAX_JSON_BYTES, 'runtime observation');
        const evidenceBytes = jsonBytes(evidence, MAX_EVIDENCE_BYTES, 'runtime evidence');
        requireThat(coreBytes.length + evidenceBytes.length + 12 <= MAX_JSON_BYTES, 'runtime observation exceeds byte limit');
    } else jsonBytes(value, MAX_JSON_BYTES, 'runtime observation');
    let seq = -1;
    for (const event of value.events) {
        requireThat(object(event) && integer(event.seq, 0, Number.MAX_SAFE_INTEGER) && event.seq > seq, 'events require strictly increasing integer seq');
        seq = event.seq;
    }
    return value as RuntimeObservation;
}

/** Drives real browser input, retaining the actual runtime observation on either outcome. */
export async function verifyGoal(options: VerifyGoalOptions): Promise<VerifyGoalResult> {
    const report: VerifyGoalResult = { schemaVersion: 1, status: 'error', url: options.url, startedAt: new Date().toISOString(), steps: [], diffs: [], diagnostics: [] };
    let browser: Browser | undefined;
    try {
        const startTimeout = options.startupTimeoutMs ?? 15000;
        const stepTimeout = options.stepTimeoutMs ?? 3000;
        requireThat(integer(startTimeout, 1, 60000) && integer(stepTimeout, 1, 60000), 'invalid replay timeout');
        const url = new URL(options.url);
        requireThat(['http:', 'https:'].includes(url.protocol), 'URL must use HTTP(S)');
        requireThat(options.expectedBuildId === undefined || text(options.expectedBuildId), 'expectedBuildId must be non-empty');
        const goal = validateGoal(options.goal);
        report.goalSha256 = createHash('sha256').update(jsonBytes(goal, 128 * 1024, 'goal')).digest('hex');
        report.viewport = goal.viewport;
        report.randomSeed = goal.seed;
        const touchSession = goal.steps.some((step) => (step.actions ?? (step.action ? [step.action] : [])).some((action) => action.type === 'swipe'));
        report.inputMode = touchSession ? 'touch-keyboard' : 'mouse-keyboard';
        browser = await openBrowser(report, startTimeout);
        const activeBrowser = browser;
        await Promise.all(['Page.enable', 'Runtime.enable', 'Log.enable'].map((method) => activeBrowser.send(method)));
        await browser.send('Page.bringToFront');
        if (touchSession) await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
        await browser.send('Emulation.setDeviceMetricsOverride', { ...goal.viewport, deviceScaleFactor: 1, mobile: false });
        if (goal.seed !== undefined) await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { let state = ${goal.seed}; Math.random = () => { state = (state + 0x6D2B79F5) >>> 0; let t = state; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; Object.defineProperty(globalThis, '__cocosPlaytestSeed', {value:${goal.seed}}); })();` });
        const navigation = await browser.send('Page.navigate', { url: url.href });
        requireThat(!navigation.errorText, `navigation failed: ${navigation.errorText}`);
        const readyDeadline = Date.now() + startTimeout;
        let ready = false;
        do {
            try { ready = await evaluate(browser, "typeof globalThis.__cocosPlaytest?.observe === 'function' && typeof globalThis.__cocosPlaytest?.target === 'function'") === true; }
            catch (error) { if (!/execution context was destroyed|cannot find (?:default )?execution context/i.test(messageOf(error))) throw error; }
            if (ready) break;
            requireThat(!report.browserErrorCount, 'browser errors before runtime ready');
            await delay(40);
        } while (Date.now() < readyDeadline);
        requireThat(ready, '__cocosPlaytest runtime API unavailable');
        let lastFrame = -1;
        let lastGeneration = -1;
        let buildBytes: Buffer | undefined;
        const observe = async (capture: CaptureSelection, inputs?: FrameCaptureOptions): Promise<RuntimeObservation> => {
            const expression = observationExpression(options.fullInspection ? undefined : capture, inputs);
            const value = validateObservation(await evaluate(activeBrowser, expression));
            report.lastObservation = value;
            requireThat(!report.runId || value.runId === report.runId, 'runtime runId changed during replay');
            requireThat(value.frame > lastFrame, 'runtime observation did not advance to a new completed frame');
            requireThat(value.scene.generation >= lastGeneration, 'runtime scene generation regressed');
            const bytes = jsonBytes(value.build, 128 * 1024, 'build identity');
            requireThat(buildBytes === undefined || bytes.equals(buildBytes), 'runtime build changed during replay');
            if (options.expectedBuildId !== undefined) requireThat(buildIdentity(value.build) === options.expectedBuildId, 'runtime build identity does not match expectedBuildId');
            requireThat(!report.browserErrorCount, 'browser errors during replay');
            lastFrame = value.frame; lastGeneration = value.scene.generation; buildBytes = bytes;
            return value;
        };
        const first = await observe(IDENTITY_CAPTURE);
        report.runId = first.runId; report.build = first.build; report.initial = marker(first);
        const snapshots = new Map<string, RuntimeObservation>();
        const scopes = scopedQueries(goal);
        const captures = planGoalCapture(goal);
        const scopedTargets = new Set([...scopes.values()].flatMap((queries) => queries.map(({ scope }) => scope)));
        for (const step of goal.steps) {
            const row: GoalStepResult = { id: step.id, status: 'error', checks: [] };
            report.steps.push(row);
            if (step.setup) {
                const scenario = step.setup.scenario;
                const setup = await evaluate(activeBrowser, `globalThis.__cocosPlaytest.prepareScenario?.(${JSON.stringify(scenario)}) ?? null`);
                const confirmed = object(setup) && setup.status === 'ready' && setup.scenario === scenario
                    && setup.runId === report.runId && integer(setup.frame, lastFrame, Number.MAX_SAFE_INTEGER)
                    && integer(setup.sceneGeneration, lastGeneration, Number.MAX_SAFE_INTEGER);
                row.setup = confirmed ? setup : { scenario, status: 'unavailable',
                    reason: object(setup) && text(setup.reason) ? setup.reason : 'whitebox-scenario-unconfirmed' };
                if (!confirmed) {
                    row.status = report.status = 'failed';
                    row.failure = String(row.setup.reason);
                    report.diffs = [{ step: step.id, path: '$setup', op: 'equals', expected: scenario, actual: row.setup, passed: false }];
                    return report;
                }
            }
            const baseline = await observe(IDENTITY_CAPTURE);
            if (step.setup) {
                requireThat(row.setup && baseline.frame >= Number(row.setup.frame)
                    && baseline.scene.generation >= Number(row.setup.sceneGeneration), 'Whitebox setup was not followed by the requested runtime');
            }
            const baselineMarker = marker(baseline);
            row.baseline = baselineMarker;
            const actions = step.actions ?? (step.action ? [step.action] : []);
            if (step.actions) row.actions = [];
            const inputSequenceStarted = performance.now();
            let previousClickStarted: number | undefined;
            let lastTargetFrame = baseline.frame;
            for (const [index, action] of actions.entries()) {
                // Resolve at dispatch time; never await observe or a settle frame
                // between these actions. This allows a real rapid reset race to
                // be exercised rather than hiding it behind screenshot latency.
                if (action.type !== 'key') await browser.send('Page.bringToFront');
                const point = action.type === 'key' ? keyboardKey(action.key)! : action.type === 'tap' ? { x: action.x, y: action.y } : await evaluate(browser,
                    `globalThis.__cocosPlaytest.target(${JSON.stringify(action.target)}${action.type === 'click' && action.localPoint ? `, ${JSON.stringify(action.localPoint)}` : ''})`);
                const receipt: GoalActionResult = { ...action, input: action.type === 'key' ? 'cdp-keyboard' : (action.type === 'swipe' || touchSession) ? 'cdp-touch' : 'cdp-mouse', resolved: point ?? null };
                if (step.actions) row.actions!.push(receipt);
                else row.action = receipt;
                if (action.type === 'click' || action.type === 'swipe') {
                    requireThat(point == null || (object(point) && finite(point.x) && finite(point.y)), 'invalid runtime target payload');
                    const needsStable = scopedTargets.has(action.target) || (action.type === 'click' && action.requireStable === true);
                    const wrongIdentity = object(point) && needsStable && point.stableTarget !== action.target;
                    if (!object(point) || !finite(point.x) || !finite(point.y) || wrongIdentity
                        || point.x < 0 || point.x >= goal.viewport.width || point.y < 0 || point.y >= goal.viewport.height) {
                        if (wrongIdentity) receipt.targetIssue = 'stable-target-identity-unconfirmed';
                        else if (point == null && isStableTargetId(action.target)) {
                            const targetStatus = await evaluate(browser, `globalThis.__cocosPlaytest.stableTargetStatus?.(${JSON.stringify(action.target)}) ?? null`);
                            if (object(targetStatus) && text(targetStatus.reason)) receipt.targetIssue = targetStatus.reason;
                        }
                        row.status = 'failed'; row.failure = receipt.targetIssue ?? 'target unavailable or outside viewport';
                        report.diffs = [{ step: step.id, path: step.actions ? `$actions.${index}.target` : '$action.target',
                            op: 'equals', expected: action.target, actual: point ?? null, passed: false }];
                        report.status = 'failed'; return report;
                    }
                    if (action.type === 'click' && action.localPoint) {
                        requireThat(object(point.localPoint) && point.localPoint.x === action.localPoint.x && point.localPoint.y === action.localPoint.y,
                            'runtime does not attest to the requested UI-local click point');
                    }
                    if (step.actions || ['runId', 'frame', 'sceneGeneration'].some((key) => has(point, key))) {
                        requireThat(text(point.runId) && integer(point.frame, 0, Number.MAX_SAFE_INTEGER)
                            && integer(point.sceneGeneration, 0, Number.MAX_SAFE_INTEGER), 'incomplete runtime target identity');
                        requireThat(point.runId === baseline.runId, 'runtime runId changed while resolving input target');
                        requireThat(point.sceneGeneration === baseline.scene.generation, 'scene changed while resolving input target');
                        requireThat(point.frame >= lastTargetFrame, 'runtime input target frame is stale');
                        lastTargetFrame = point.frame;
                    }
                }
                const clickStarted = performance.now();
                receipt.dispatch = { sequence: index + 1, startedAfterMs: clickStarted - inputSequenceStarted,
                    elapsedMs: 0, sincePreviousStartMs: previousClickStarted === undefined ? null : clickStarted - previousClickStarted };
                try {
                    if (action.type === 'key') {
                        receipt.focus = await focusGameCanvas(browser, row.baseline!);
                        for (const type of ['keyDown', 'keyUp']) await browser.send('Input.dispatchKeyEvent', { type, ...(point as Obj) });
                    } else if (action.type === 'swipe') {
                        const origin = point as {x:number;y:number};
                        const dx = action.direction === 'left' ? -action.distance : action.direction === 'right' ? action.distance : 0;
                        const dy = action.direction === 'up' ? -action.distance : action.direction === 'down' ? action.distance : 0;
                        requireThat(origin.x + dx >= 0 && origin.x + dx < goal.viewport.width && origin.y + dy >= 0 && origin.y + dy < goal.viewport.height, 'swipe endpoint outside viewport');
                        const duration = action.durationMs ?? 180;
                        const parts = Math.max(2, Math.ceil(duration / 30));
                        await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: origin.x, y: origin.y, id: 1 }] });
                        try {
                            for (let part = 1; part <= parts; part++) {
                                await delay(duration / parts);
                                await browser.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: origin.x + dx * part / parts, y: origin.y + dy * part / parts, id: 1 }] });
                            }
                        } finally { await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
                    } else if (touchSession) {
                        const coords = point as {x:number;y:number};
                        await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: coords.x, y: coords.y, id: 1 }] });
                        await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    } else {
                        const coords = point as {x:number;y:number};
                        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await browser.send('Input.dispatchMouseEvent', {
                            type, x: coords.x, y: coords.y, pointerType: 'mouse',
                            ...(type === 'mouseMoved' ? {} : { button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }),
                        });
                    }
                } finally { receipt.dispatch.elapsedMs = performance.now() - clickStarted; }
                previousClickStarted = clickStarted;
            }
            const holdMs = step.holdMs ?? 0;
            const deadline = Date.now() + Math.max(stepTimeout, holdMs + 3000);
            let passingSince: number | undefined;
            let passingFrame = -1;
            let distinctFrames = 0;
            do {
                const value = await observe(captures.get(step.id)!, {
                    pixelTrace: step.pixelTrace, queries: scopes.get(step.id), screenPoints: step.screenPoints,
                    screenRegions: step.screenRegions, captureRhi: step.captureRhi,
                });
                if (value.frame > baseline.frame) {
                    row.observation = marker(value);
                    if (step.pixelTrace && object(value.render.pixelTrace)) row.pixelTrace = value.render.pixelTrace;
                    if (step.captureRhi && object(value.render.rhiTrace)) row.rhiTrace = value.render.rhiTrace;
                    if (step.screenRegions && object(value.render.screenRegions)) row.screenRegions = value.render.screenRegions;
                    if (actions.length) row.inputEvidence = collectInputEvidence(value, baselineMarker.lastEventSeq);
                    row.checks = step.expect.map((check) => compare(value, check, actions.length ? baselineMarker.lastEventSeq : undefined, snapshots));
                    if (row.checks.every((check) => check.passed)) {
                        passingSince ??= Date.now();
                        if (value.frame !== passingFrame) { passingFrame = value.frame; ++distinctFrames; }
                        const elapsedMs = Date.now() - passingSince;
                        row.stability = { requiredMs: holdMs, elapsedMs, distinctFrames };
                        if (elapsedMs >= holdMs && distinctFrames >= 2) { row.status = 'passed'; snapshots.set(step.id, value); break; }
                    } else {
                        passingSince = undefined;
                        passingFrame = -1;
                        distinctFrames = 0;
                        row.stability = { requiredMs: holdMs, elapsedMs: 0, distinctFrames: 0 };
                    }
                }
                await delay(35);
            } while (Date.now() < deadline);
            if (row.status !== 'passed') {
                requireThat(row.observation, `${step.id}: no new completed frame`);
                row.status = 'failed'; report.status = 'failed';
                report.diffs = row.checks.filter((check) => !check.passed).map((check) => ({ step: step.id, ...check }));
                if (report.diffs.length === 0) report.diffs.push({ step: step.id, path: '$stability', op: 'equals',
                    expected: { holdMs, distinctFrames: 2 }, actual: row.stability ?? null, passed: false });
                return report;
            }
        }
        report.status = 'passed';
    } catch (error) {
        report.status = 'error'; report.failure = { message: messageOf(error), step: report.steps.at(-1)?.id ?? null };
        if (browser) try {
            const status = await evaluate(browser, 'globalThis.__cocosPlaytest?.status?.() ?? null');
            if (object(status)) { jsonBytes(status, 32768, 'runtime failure status'); report.runtimeStatus = status; }
        } catch { /* Preserve the original failure even when the page or context is gone. */ }
    }
    finally {
        try { await browser?.close(); } catch (error) { report.cleanupError = messageOf(error); report.status = 'error'; }
        report.finishedAt = new Date().toISOString();
        await mkdir(options.outputDir, { recursive: true });
        await writeFile(join(options.outputDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    }
    return report;
}
