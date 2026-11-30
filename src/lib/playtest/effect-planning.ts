import { isDeepStrictEqual } from 'node:util';
import { validateGoal } from './browser';
import type { PlaytestGoal } from './browser';
import { compileEffect } from './effect';
import type { CompiledEffect, EffectReport } from './effect';

type EffectAssertion = CompiledEffect['assertions'][number][number]['expected'];
type EffectAction = { click: string } | { tap: { x: number; y: number } };
type Viewport = PlaytestGoal['viewport'];
type StepControl = Pick<PlaytestGoal['steps'][number], 'setup' | 'captureRhi'>;

export interface EffectContract {
    schemaVersion: 1;
    kind: 'game-effect';
    viewport: Viewport;
    steps: Array<StepControl & { id: string; actions?: EffectAction[]; holdMs?: number; expect: EffectAssertion[] }>;
}

export interface EffectRequirement {
    id: string;
    text: string;
    must: Array<StepControl & { expect: EffectAssertion; actions?: EffectAction[] }>;
}

export interface EffectCoverage {
    requirementId: string;
    requirement: string;
    steps: string[];
    matches: Array<{ mustIndex: number; stepId: string; assertionIndex: number }>;
}

type EffectStatus = EffectReport['status'];

export interface EffectRequirementResult extends Omit<EffectCoverage, 'matches'> {
    status: EffectStatus;
    matches: Array<EffectCoverage['matches'][number] & { status: EffectStatus; reason?: string }>;
}

const MAX_VIEWPORT = { width: 4096, height: 4096 };
const requirementId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

function check(value: unknown, message: string): asserts value {
    if (!value) throw new Error(message);
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shape(value: unknown, fields: readonly string[], message: string): Record<string, unknown> {
    check(record(value) && Object.keys(value).every((key) => fields.includes(key)), message);
    return value;
}

function normalize(assertion: EffectAssertion): EffectAssertion {
    return assertion.type === 'screenColor' || assertion.type === 'screenRegionColor'
        ? { ...assertion, tolerance: assertion.tolerance ?? 0 } : assertion;
}

/** Validates a separately supplied list of obligations using the same vocabulary as effect contracts. */
export function parseEffectRequirements(input: unknown): EffectRequirement[] {
    const manifest = shape(input, ['schemaVersion', 'requirements'], 'Invalid effect requirement manifest');
    check(manifest.schemaVersion === 1 && Array.isArray(manifest.requirements)
        && manifest.requirements.length >= 1 && manifest.requirements.length <= 100,
    'Effect requirement manifest version 1 requires 1-100 requirements');
    const ids = new Set<string>();
    return Array.from(manifest.requirements, (value: unknown) => {
        const { id, text, must } = shape(value, ['id', 'text', 'must'], 'Invalid effect requirement entry');
        check(typeof id === 'string' && id === id.trim() && requirementId.test(id), 'Invalid effect requirement ID');
        check(!ids.has(id), `Duplicate effect requirement ID: ${id}`);
        ids.add(id);
        check(typeof text === 'string' && !!text.trim() && text.length <= 2000, `${id}: requirement text must contain 1-2000 characters`);
        check(Array.isArray(must) && must.length >= 1 && must.length <= 30, `${id}: must requires 1-30 effect obligations`);
        const obligations = Array.from(must, (entry: unknown, index) => {
            const { expect, actions, setup, captureRhi } = shape(entry, ['expect', 'actions', 'setup', 'captureRhi'], `${id} must[${index}]: invalid effect obligation`);
            try {
                // A temporary tap allows the effect compiler to check an activation's shape
                // when the developer did not prescribe an action. It never enters the plan.
                const fallback = record(expect) && expect.type === 'activation' ? [{ tap: { x: 0, y: 0 } }] : undefined;
                const validated = compileEffect({ schemaVersion: 1, kind: 'game-effect', viewport: MAX_VIEWPORT,
                    steps: [{ id: 'validate-obligation', actions: actions ?? fallback, setup, captureRhi, expect: [expect] }] });
                check(actions !== null, 'actions must be a list when supplied');
                const checkedStep = validated.goal.steps[0];
                return { expect: normalize(validated.assertions[0][0].expected),
                    ...(actions !== undefined && { actions: structuredClone(actions as EffectAction[]) }),
                    ...(checkedStep.setup && { setup: checkedStep.setup }), ...(checkedStep.captureRhi && { captureRhi: true as const }) };
            } catch (error: unknown) {
                throw new Error(`${id} must[${index}]: ${error instanceof Error ? error.message : String(error)}`);
            }
        });
        return { id, text, must: obligations };
    });
}

/** Compiles the connected Agent's semantic plan and proves its coverage against each declared obligation. */
export function validateEffectPlan(input: unknown, requestId: string, viewport: Viewport, requirements: EffectRequirement[]) {
    const response = shape(input, ['schemaVersion', 'requestId', 'effect', 'coverage'], 'Effect plan response has unsupported fields');
    check(response.schemaVersion === undefined || response.schemaVersion === 1, 'Unsupported effect plan response schemaVersion');
    check(response.requestId === requestId, 'Effect plan response belongs to another request');
    const compiled = compileEffect(response.effect);
    check(compiled.goal.viewport.width === viewport.width && compiled.goal.viewport.height === viewport.height,
        'Planned effect viewport must match inspection');
    const effect = structuredClone(response.effect) as EffectContract;
    check(Buffer.byteLength(`${JSON.stringify(effect, null, 2)}\n`) <= 128 * 1024, 'Planned effect exceeds 128 KiB');
    const goal = validateGoal(compiled.goal);
    check(Array.isArray(response.coverage) && response.coverage.length >= 1 && response.coverage.length <= 100,
        'Effect plan coverage requires 1-100 requirements');
    const pending = new Map(requirements.map((entry) => [entry.id, entry]));
    const steps = new Map(effect.steps.map((step, index) => [step.id, { step, assertions: compiled.assertions[index] }]));
    const coverage: EffectCoverage[] = Array.from(response.coverage, (entry: unknown) => {
        const { requirementId: id, steps: mapped } = shape(entry, ['requirementId', 'steps'], 'Invalid effect coverage row');
        const requirement = typeof id === 'string' && pending.get(id);
        check(requirement, `Unknown or duplicate effect coverage requirement ID: ${typeof id === 'string' ? id : '(missing)'}`);
        pending.delete(requirement.id);
        check(Array.isArray(mapped) && mapped.length >= 1 && mapped.length <= 100 && new Set(mapped).size === mapped.length
            && Array.from(mapped).every((step) => typeof step === 'string' && steps.has(step)),
        `${requirement.id}: effect coverage must reference distinct existing steps`);
        const matchedSteps = mapped as string[];
        const matches = requirement.must.map(({ expect, actions, setup, captureRhi }, mustIndex) => {
            for (const stepId of matchedSteps) {
                const { step, assertions } = steps.get(stepId)!;
                if (actions !== undefined && !isDeepStrictEqual(actions, step.actions)) continue;
                if (setup !== undefined && setup.scenario !== step.setup?.scenario) continue;
                if (captureRhi && step.captureRhi !== true) continue;
                const assertionIndex = assertions.findIndex((assertion) => isDeepStrictEqual(expect, normalize(assertion.expected)));
                if (assertionIndex >= 0) return { mustIndex, stepId, assertionIndex };
            }
            throw new Error(`${requirement.id}: effect plan does not preserve required assertion must[${mustIndex}] and its prescribed actions, setup or RHI capture`);
        });
        return { requirementId: requirement.id, requirement: requirement.text, steps: [...matchedSteps], matches };
    });
    check(pending.size === 0, `Effect plan omitted requirement IDs: ${[...pending.keys()].join(', ')}`);
    return { effect, goal, coverage };
}

function validStatus(value: unknown): value is EffectStatus {
    return value === 'passed' || value === 'failed' || value === 'insufficient-evidence';
}

function observed(value: unknown): boolean {
    return record(value) && typeof value.runId === 'string' && !!value.runId.trim()
        && [value.frame, value.sceneGeneration, value.lastEventSeq].every((field) => typeof field === 'number'
            && Number.isSafeInteger(field) && field >= 0);
}

/** Projects the frozen requirement bindings onto the semantic replay report. */
export function summarizeEffectCoverage(coverage: EffectCoverage[], report: unknown): EffectRequirementResult[] {
    const steps = new Map<string, Record<string, unknown> | null>();
    const validReport = record(report) && report.schemaVersion === 1 && report.kind === 'game-effect-report'
        && validStatus(report.status) && Array.isArray(report.steps);
    if (validReport) {
        for (const step of report.steps as unknown[]) {
            if (record(step) && typeof step.id === 'string') steps.set(step.id, steps.has(step.id) ? null : step);
        }
    }
    return coverage.map(({ matches, ...requirement }) => {
        const results = matches.map((match) => {
            const insufficient = (reason: string) => ({ ...match, status: 'insufficient-evidence' as const, reason });
            if (!validReport) return insufficient('effect-report-unavailable');
            const step = steps.get(match.stepId);
            if (step === null) return insufficient('ambiguous-effect-step');
            if (!step || !Array.isArray(step.assertions)) return insufficient('effect-step-unavailable');
            if (!Number.isInteger(match.assertionIndex) || match.assertionIndex < 0) return insufficient('effect-assertion-unavailable');
            const assertion: unknown = step.assertions[match.assertionIndex];
            if (!record(assertion) || !validStatus(assertion.status)) return insufficient('effect-assertion-unavailable');
            if (assertion.status !== 'insufficient-evidence' && !observed(step.observation)) return insufficient('effect-step-unobserved');
            const reason = typeof assertion.reason === 'string' && assertion.reason.trim() ? assertion.reason : undefined;
            return { ...match, status: assertion.status, ...(reason !== undefined && { reason }) };
        });
        const status = results.some((match) => match.status === 'failed') ? 'failed'
            : results.length > 0 && results.every((match) => match.status === 'passed') ? 'passed' : 'insufficient-evidence';
        return { ...requirement, status, matches: results };
    });
}
