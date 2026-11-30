import type { CheckResult, GoalAction, GoalCheck, GoalStepResult, PlaytestGoal, ScreenRegion, VerifyGoalResult } from './browser';

type Point = { x: number; y: number };
type Color = ScreenRegion['rgba'];
type Region = Point & { width: number; height: number };
type ViewportEdge = 'left' | 'top' | 'right' | 'bottom';
type EffectAssertion = { type: 'activation'; target: string; occurred: boolean }
    | { type: 'text'; target: string; equals: string }
    | { type: 'viewportInset'; target: string; edge: ViewportEdge; minPx: number }
    | { type: 'screenColor'; point: Point; rgba: Color; tolerance?: number }
    | { type: 'screenRegionColor'; region: Region; rgba: Color; tolerance?: number; minCoverage: number };
type EffectStatus = 'passed' | 'failed' | 'insufficient-evidence';

interface PlannedAssertion { expected: EffectAssertion; checks: number[]; }
export interface CompiledEffect {
    goal: PlaytestGoal;
    assertions: PlannedAssertion[][];
}
interface EffectResult {
    expected: EffectAssertion;
    status: EffectStatus;
    actual?: unknown;
    reason?: string;
    checks: number[];
}
export interface EffectReport {
    schemaVersion: 1;
    kind: 'game-effect-report';
    status: EffectStatus;
    steps: Array<{ id: string; status: EffectStatus; observation?: GoalStepResult['observation']; assertions: EffectResult[];
        setup?: GoalStepResult['setup']; rhi?: { status: EffectStatus; reason?: string; frameTag?: number; counts?: unknown } }>;
}

const INPUT_CAPABILITY = 'cocos.input-events@1';
const ENTITY_CAPABILITY = 'cocos.scene-entity@1';
const MIN_ABSENCE_WINDOW_MS = 200;
const matchesKey = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

function check(value: unknown, message: string): asserts value {
    if (!value) throw new Error(message);
}
function shape(value: unknown, allowed: string[], name: string): Record<string, unknown> {
    check(!!value && typeof value === 'object' && !Array.isArray(value), `${name} must be an object`);
    check(Object.keys(value).every((key) => allowed.includes(key)), `${name} has unsupported fields`);
    return value as Record<string, unknown>;
}
function numberIn(value: unknown, min: number, max: number): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function targetKey(value: unknown): string {
    check(typeof value === 'string' && value.trim() === value && matchesKey.test(value), 'Effect target must be a semantic key');
    return value;
}
function cssPoint(value: unknown, viewport: PlaytestGoal['viewport'], name: string): Point {
    const { x, y } = shape(value, ['x', 'y'], name);
    check(numberIn(x, 0, viewport.width) && x < viewport.width && numberIn(y, 0, viewport.height) && y < viewport.height,
        `${name} must be inside the viewport in CSS pixels`);
    return { x, y };
}
function edgeOrigin(edge: ViewportEdge, viewport: PlaytestGoal['viewport']): number {
    return edge === 'right' ? viewport.width : edge === 'bottom' ? viewport.height : 0;
}
function readColor(value: unknown, name: string): Color {
    check(Array.isArray(value) && value.length === 4
        && Array.from(value).every((channel) => numberIn(channel, 0, 255) && Number.isInteger(channel)),
    `${name}.rgba must contain four integer channels from 0 to 255`);
    return [...value] as Color;
}
function readAssertion(value: unknown, viewport: PlaytestGoal['viewport']): EffectAssertion {
    const kind = value && typeof value === 'object' ? (value as { type?: unknown }).type : undefined;
    if (kind === 'activation') {
        const { target, occurred } = shape(value, ['type', 'target', 'occurred'], 'activation');
        check(typeof occurred === 'boolean', 'activation.occurred must be boolean');
        return { type: kind, target: targetKey(target), occurred };
    }
    if (kind === 'text') {
        const { target, equals } = shape(value, ['type', 'target', 'equals'], 'text');
        check(typeof equals === 'string' && equals.length <= 512, 'text.equals must be a string of at most 512 characters');
        return { type: kind, target: targetKey(target), equals };
    }
    if (kind === 'viewportInset') {
        const { target, edge, minPx } = shape(value, ['type', 'target', 'edge', 'minPx'], 'viewportInset');
        check(edge === 'left' || edge === 'top' || edge === 'right' || edge === 'bottom', 'viewportInset.edge must be left, top, right or bottom');
        const extent = edge === 'left' || edge === 'right' ? viewport.width : viewport.height;
        check(numberIn(minPx, 0, extent), 'viewportInset.minPx must be within the viewport extent in CSS pixels');
        return { type: kind, target: targetKey(target), edge, minPx };
    }
    if (kind === 'screenRegionColor') {
        const { region, rgba, tolerance, minCoverage } = shape(value, ['type', 'region', 'rgba', 'tolerance', 'minCoverage'], kind);
        const { x, y, width, height } = shape(region, ['x', 'y', 'width', 'height'], `${kind}.region`);
        const point = cssPoint({ x, y }, viewport, `${kind}.region`);
        check(numberIn(width, 0, viewport.width) && numberIn(height, 0, viewport.height)
            && width > 0 && height > 0 && point.x + width <= viewport.width && point.y + height <= viewport.height,
        `${kind}.region must be a positive rectangle inside the viewport`);
        check(numberIn(minCoverage, 0, 1) && minCoverage > 0, `${kind}.minCoverage must be greater than 0 and at most 1`);
        check(tolerance === undefined || (numberIn(tolerance, 0, 255) && Number.isInteger(tolerance)), `${kind}.tolerance must be a byte`);
        return { type: kind, region: { ...point, width, height }, rgba: readColor(rgba, kind),
            ...(tolerance !== undefined && { tolerance }), minCoverage };
    }
    check(kind === 'screenColor', 'Unknown effect assertion type');
    const { point, rgba, tolerance } = shape(value, ['type', 'point', 'rgba', 'tolerance'], 'screenColor');
    const location = cssPoint(point, viewport, 'screenColor.point');
    check(tolerance === undefined || numberIn(tolerance, 0, 255), 'screenColor.tolerance must be from 0 to 255');
    return { type: kind, point: location, rgba: readColor(rgba, kind), ...(tolerance !== undefined && { tolerance }) };
}
function compileAction(value: unknown, viewport: PlaytestGoal['viewport']): GoalAction {
    const action = shape(value, ['click', 'tap'], 'effect action');
    check(Object.keys(action).length === 1, 'An effect action requires one click or tap');
    return Object.hasOwn(action, 'click') ? { type: 'click', target: `target:${targetKey(action.click)}`, requireStable: true }
        : { type: 'tap', ...cssPoint(action.tap, viewport, 'action.tap') };
}

/** Adapts a player-facing effect to runtime checks without exposing their paths in the effect input. */
export function compileEffect(input: unknown): CompiledEffect {
    const effect = shape(input, ['schemaVersion', 'kind', 'viewport', 'steps'], 'effect');
    check(effect.schemaVersion === 1 && effect.kind === 'game-effect', 'Expected game-effect schemaVersion 1');
    const { width, height } = shape(effect.viewport, ['width', 'height'], 'effect.viewport');
    check(numberIn(width, 1, 4096) && Number.isInteger(width) && numberIn(height, 1, 4096) && Number.isInteger(height),
        'Effect viewport dimensions must be integers from 1 to 4096');
    const viewport = { width, height };
    check(Array.isArray(effect.steps) && effect.steps.length >= 1 && effect.steps.length <= 100, 'Effect must have 1 to 100 steps');
    const ids = new Set<string>();
    const assertions: PlannedAssertion[][] = [];
    const steps = Array.from(effect.steps, (step) => {
        const { id, actions, holdMs, expect, setup, captureRhi } = shape(step, ['id', 'actions', 'holdMs', 'expect', 'setup', 'captureRhi'], 'effect step');
        const scenario = setup === undefined ? undefined : targetKey(shape(setup, ['scenario'], 'effect setup').scenario);
        check(captureRhi === undefined || captureRhi === true, 'captureRhi must be true when supplied');
        check(typeof id === 'string' && id.trim() && id.length <= 300 && !ids.has(id), 'Effect step IDs must be nonempty and unique');
        ids.add(id);
        check(actions === undefined || (Array.isArray(actions) && actions.length >= 1 && actions.length <= 20), `${id}: use 1 to 20 actions`);
        check(holdMs === undefined || numberIn(holdMs, 0, 5000), `${id}: holdMs must be from 0 to 5000`);
        check(Array.isArray(expect) && expect.length >= 1 && expect.length <= 30, `${id}: use 1 to 30 effect assertions`);
        const plannedActions = actions === undefined ? undefined : Array.from(actions, (action) => compileAction(action, viewport));
        const expected = Array.from(expect, (entry) => readAssertion(entry, viewport));
        const expectsActivation = expected.some((entry) => entry.type === 'activation');
        check(!expectsActivation || plannedActions?.length === 1, `${id}: activation checks require exactly one action`);
        const expectsAbsence = expected.some((entry) => entry.type === 'activation' && !entry.occurred);
        check(!expectsAbsence || holdMs === undefined || holdMs >= MIN_ABSENCE_WINDOW_MS,
            `${id}: missing activation requires a window of at least ${MIN_ABSENCE_WINDOW_MS} ms`);

        const checks: GoalCheck[] = [];
        const points = new Map<string, Point & { id: string }>();
        const regions = new Map<string, ScreenRegion>();
        const entities = new Set<string>();
        const add = (entry: GoalCheck) => checks.push(entry) - 1;
        const pointer = expectsActivation ? add({ capability: INPUT_CAPABILITY, path: '', contains: {
            kind: 'browser-pointer', detail: { eventType: 'pointerup', trusted: true, onGameCanvas: true },
        } }) : -1;
        assertions.push(expected.map((entry): PlannedAssertion => {
            if (entry.type === 'activation') {
                entities.add(entry.target);
                const target = `target:${entry.target}`;
                const event = { kind: 'ui-event', detail: { eventType: 'click', authoredTargetId: target } };
                return { expected: entry, checks: [pointer,
                    add({ capability: ENTITY_CAPABILITY, scope: target, path: '/id', equals: target }),
                    add({ capability: ENTITY_CAPABILITY, scope: target, path: '/activationKind', equals: 'button-click' }),
                    add({ capability: INPUT_CAPABILITY, path: '', ...(entry.occurred ? { contains: event } : { notContains: event }) }),
                ] };
            }
            if (entry.type === 'text') {
                entities.add(entry.target);
                return { expected: entry, checks: [add({ capability: ENTITY_CAPABILITY, scope: `target:${entry.target}`, path: '/text', equals: entry.equals })] };
            }
            if (entry.type === 'viewportInset') {
                entities.add(entry.target);
                const origin = edgeOrigin(entry.edge, viewport);
                const range = origin === 0 ? { min: entry.minPx, max: Number.MAX_VALUE }
                    : { min: -Number.MAX_VALUE, max: origin - entry.minPx };
                return { expected: entry, checks: [add({ capability: ENTITY_CAPABILITY, scope: `target:${entry.target}`,
                    path: `/screenBounds/${entry.edge}`, range })] };
            }
            if (entry.type === 'screenRegionColor') {
                const key = JSON.stringify([entry.region, entry.rgba, entry.tolerance ?? 0]);
                let region = regions.get(key);
                if (!region) {
                    region = { id: `region-${regions.size + 1}`, ...entry.region, rgba: entry.rgba, tolerance: entry.tolerance ?? 0 };
                    regions.set(key, region);
                }
                const base = `/render/screenRegions/${region.id}`;
                return { expected: entry, checks: [
                    add({ path: `${base}/status`, equals: 'ok' }),
                    add({ path: `${base}/frame`, sameAs: { path: '/frame' } }),
                    add({ path: `${base}/sceneGeneration`, sameAs: { path: '/scene/generation' } }),
                    add({ path: `${base}/totalPixels`, range: { min: 1, max: 65536 } }),
                    add({ path: `${base}/matchedPixels`, range: { min: 0, max: 65536 } }),
                    add({ path: `${base}/coverage`, range: { min: entry.minCoverage, max: 1 } }),
                ] };
            }
            const key = `${entry.point.x},${entry.point.y}`;
            let point = points.get(key);
            if (!point) {
                point = { id: `effect-${points.size + 1}`, ...entry.point };
                points.set(key, point);
            }
            const base = `/render/screenSamples/${point.id}`;
            return { expected: entry, checks: [
                add({ path: `${base}/status`, equals: 'ok' }),
                add({ path: `${base}/frame`, sameAs: { path: '/frame' } }),
                add({ path: `${base}/sceneGeneration`, sameAs: { path: '/scene/generation' } }),
                ...entry.rgba.map((value, channel) => add({ path: `${base}/rgba/${channel}`, approx: { value, tolerance: entry.tolerance ?? 0 } })),
            ] };
        }));
        if (captureRhi) {
            add({ path: '/render/rhiTrace/status', equals: 'complete' });
            add({ path: '/render/rhiTrace/frameTag', sameAs: { path: '/frame' } });
            add({ path: '/render/rhiTrace/sceneGeneration', sameAs: { path: '/scene/generation' } });
        }
        check(regions.size <= 4, `${id}: use at most four screen color regions per step`);
        check(points.size <= 4, `${id}: use at most four screen color points per step`);
        check(entities.size <= 8, `${id}: use at most eight semantic targets per step`);
        check(checks.length <= 30, `${id}: effect predicates expand to more than 30 runtime comparisons; split the step`);
        return { id, ...(plannedActions && { actions: plannedActions }),
            ...(holdMs !== undefined ? { holdMs } : expectsAbsence ? { holdMs: MIN_ABSENCE_WINDOW_MS } : {}),
            ...(points.size && { screenPoints: [...points.values()] }),
            ...(regions.size && { screenRegions: [...regions.values()] }),
            ...(scenario && { setup: { scenario } }), ...(captureRhi && { captureRhi: true as const }), expect: checks };
    });
    return { goal: { schemaVersion: 1, viewport, steps }, assertions };
}

function status(results: Array<{ status: EffectStatus }>): EffectStatus {
    if (results.some((result) => result.status === 'failed')) return 'failed';
    return results.every((result) => result.status === 'passed') ? 'passed' : 'insufficient-evidence';
}
const available = (receipt: CheckResult | undefined): receipt is CheckResult =>
    receipt !== undefined && !receipt.missing && !receipt.capabilityIssue && !receipt.referenceMissing && !receipt.referenceCapabilityIssue;

function assess(plan: PlannedAssertion, step: GoalStepResult | undefined, checks: GoalCheck[], viewport: PlaytestGoal['viewport']): EffectResult {
    const expected = plan.expected;
    const result = (status: EffectStatus, actual?: unknown, reason?: string): EffectResult =>
        ({ expected, status, ...(actual !== undefined && { actual }), ...(reason && { reason }), checks: plan.checks });
    if (!step?.observation) return result('insufficient-evidence', undefined, step?.failure ?? 'step-not-observed');
    const receipts = plan.checks.map((index) => {
        const row = step.checks[index], rule = checks[index];
        return row?.path === rule.path && row.capability === rule.capability && row.evidenceScope === rule.scope ? row : undefined;
    });
    if (expected.type === 'screenColor' && available(receipts[0]) && receipts[0].actual !== 'ok') {
        return result('insufficient-evidence', undefined, 'composited-screen-sample-unavailable');
    }
    if (expected.type === 'screenRegionColor' && available(receipts[0]) && receipts[0].actual !== 'ok') {
        const id = checks[plan.checks[0]].path.split('/')[3];
        const region = step.screenRegions?.[id] as { reason?: unknown } | undefined;
        return result('insufficient-evidence', undefined, typeof region?.reason === 'string' ? region.reason : 'screen-region-unavailable');
    }
    if (!receipts.every(available)) {
        const issue = receipts.find((row) => row?.capabilityIssue || row?.referenceCapabilityIssue);
        return result('insufficient-evidence', undefined,
            issue?.capabilityIssue?.reason ?? issue?.referenceCapabilityIssue?.reason ?? 'required-observation-unavailable');
    }
    const [first, second, third, fourth] = receipts;
    let actual: unknown;
    let passed: boolean;
    if (expected.type === 'activation') {
        if (!second.passed) return result('insufficient-evidence', undefined, 'semantic-target-identity-unconfirmed');
        if (!third.passed) return result('insufficient-evidence', undefined, 'activation-kind-unsupported');
        if (!first.passed || step.inputEvidence?.historyIncomplete || !first.scope || !fourth.scope || first.scope.afterSeq !== fourth.scope.afterSeq) {
            return result('insufficient-evidence', undefined, 'fresh-canvas-input-unconfirmed');
        }
        actual = { occurred: expected.occurred === fourth.passed };
        passed = fourth.passed;
    } else if (expected.type === 'text') {
        if (typeof first.actual !== 'string') return result('insufficient-evidence', undefined, 'text-unavailable');
        actual = first.actual;
        passed = first.passed;
    } else if (expected.type === 'viewportInset') {
        if (typeof first.actual !== 'number' || !Number.isFinite(first.actual)) {
            return result('insufficient-evidence', undefined, 'projected-bounds-unavailable');
        }
        const origin = edgeOrigin(expected.edge, viewport);
        const inset = origin === 0 ? first.actual : origin - first.actual;
        actual = { insetPx: Number(inset.toFixed(2)) };
        passed = first.passed;
    } else if (expected.type === 'screenRegionColor') {
        const totalPixels = fourth.actual;
        const matchedPixels = receipts[4].actual;
        const coverage = receipts[5].actual;
        if (first.actual !== 'ok' || !second.passed || !third.passed
            || !numberIn(totalPixels, 1, 65536) || !Number.isInteger(totalPixels)
            || !numberIn(matchedPixels, 0, totalPixels) || !Number.isInteger(matchedPixels)
            || coverage !== matchedPixels / totalPixels) {
            return result('insufficient-evidence', undefined, 'same-frame-screen-region-unconfirmed');
        }
        actual = { totalPixels, matchedPixels, coverage };
        passed = receipts[5].passed;
    } else {
        if (first.actual !== 'ok' || !receipts[1].passed || !receipts[2].passed) {
            return result('insufficient-evidence', undefined, 'same-frame-screen-sample-unconfirmed');
        }
        const rgba = receipts.slice(3).map((row) => row.actual);
        if (!rgba.every((channel) => numberIn(channel, 0, 255) && Number.isInteger(channel))) {
            return result('insufficient-evidence', undefined, 'screen-color-unavailable');
        }
        actual = rgba;
        passed = receipts.every((row) => row.passed);
    }
    if (!passed) return result('failed', actual);
    return step.status === 'passed' ? result('passed', actual) : result('insufficient-evidence', actual, 'observation-not-stable');
}

/** Keeps the semantic verdict separate from the adapter's raw browser diagnostics. */
export function evaluateEffect(compiled: CompiledEffect, report: VerifyGoalResult): EffectReport {
    const observed = new Map(report.steps?.map((step) => [step.id, step]));
    const steps = compiled.goal.steps.map(({ id, expect, captureRhi }, index) => {
        const step = observed.get(id);
        const assertions = compiled.assertions[index].map((plan) => assess(plan, step, expect, compiled.goal.viewport));
        const trace = captureRhi ? step?.rhiTrace : undefined;
        const rhi: EffectReport['steps'][number]['rhi'] = !captureRhi ? undefined
            : trace?.status === 'complete' && step?.observation && trace.frameTag === step.observation.frame
                && trace.sceneGeneration === step.observation.sceneGeneration
                ? { status: 'passed', frameTag: step.observation.frame, counts: trace.counts }
                : { status: 'insufficient-evidence', reason: typeof trace?.reason === 'string' ? trace.reason : 'same-frame-rhi-trace-unconfirmed' };
        return { id, status: status(rhi ? [...assertions, rhi] : assertions),
            ...(step?.observation && { observation: step.observation }), ...(step?.setup && { setup: step.setup }), ...(rhi && { rhi }), assertions };
    });
    const verdict = status(steps);
    return { schemaVersion: 1, kind: 'game-effect-report',
        status: verdict === 'passed' && report.status !== 'passed' ? 'insufficient-evidence' : verdict, steps };
}
