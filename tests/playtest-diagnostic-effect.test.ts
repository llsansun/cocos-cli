import { validateGoal } from '../src/lib/playtest/browser';
import type { CheckResult, GoalStepResult, VerifyGoalResult } from '../src/lib/playtest/browser';
import { compileEffect, evaluateEffect } from '../src/lib/playtest/effect';
import { parseEffectRequirements, validateEffectPlan } from '../src/lib/playtest/effect-planning';

const viewport = { width: 640, height: 480 };
const scenario = { scenario: 'settlement.ready' };
const regionColor = {
    type: 'screenRegionColor', region: { x: 320, y: 160, width: 32, height: 32 },
    rgba: [34, 197, 94, 255], tolerance: 2, minCoverage: 0.98,
};
const observation = { runId: 'game-run', frame: 23, sceneGeneration: 3, lastEventSeq: 8 };
const trace = { status: 'complete', frameTag: observation.frame, sceneGeneration: observation.sceneGeneration, counts: { draws: 2 } };

function contract(step: Record<string, unknown> = {}) {
    return { schemaVersion: 1, kind: 'game-effect', viewport,
        steps: [{ id: 'settlement-visible', expect: [regionColor], ...step }] };
}

function report(compiled: ReturnType<typeof compileEffect>, values: Array<Partial<CheckResult>>, step: Partial<GoalStepResult> = {}): VerifyGoalResult {
    const goal = compiled.goal.steps[0];
    const checks = goal.expect.map((check, index): CheckResult => ({
        path: check.path, op: check.sameAs ? 'sameAs' : check.range ? 'range' : 'equals',
        expected: check.equals ?? check.range ?? check.sameAs, passed: true, ...values[index],
    }));
    const status = step.status ?? (checks.every(({ passed }) => passed) ? 'passed' : 'failed');
    return { schemaVersion: 1, status, url: 'http://127.0.0.1/', startedAt: '2026-01-01T00:00:00Z',
        steps: [{ id: goal.id, checks, status, observation, ...step }], diffs: [], diagnostics: [] };
}

const regionReceipts = (matched: number): Array<Partial<CheckResult>> => [
    { actual: 'ok' }, { actual: observation.frame }, { actual: observation.sceneGeneration },
    { actual: 1024 }, { actual: matched }, { actual: matched / 1024, passed: matched / 1024 >= regionColor.minCoverage },
];

describe('bounded framebuffer region effects', () => {
    it('compiles and validates the unchanged requested region, same-frame receipts, and minimum coverage', () => {
        const compiled = compileEffect(contract());
        const validated = validateGoal(compiled.goal);
        expect(validated.steps[0].screenRegions).toEqual([{ id: 'region-1', ...regionColor.region, rgba: regionColor.rgba, tolerance: 2 }]);
        expect(validated.steps[0].expect).toEqual([
            { path: '/render/screenRegions/region-1/status', equals: 'ok' },
            { path: '/render/screenRegions/region-1/frame', sameAs: { path: '/frame' } },
            { path: '/render/screenRegions/region-1/sceneGeneration', sameAs: { path: '/scene/generation' } },
            { path: '/render/screenRegions/region-1/totalPixels', range: { min: 1, max: 65536 } },
            { path: '/render/screenRegions/region-1/matchedPixels', range: { min: 0, max: 65536 } },
            { path: '/render/screenRegions/region-1/coverage', range: { min: regionColor.minCoverage, max: 1 } },
        ]);
        expect(evaluateEffect(compiled, report(compiled, regionReceipts(1010))).status).toBe('passed');
        const bad = evaluateEffect(compiled, report(compiled, regionReceipts(1)));
        expect(bad.steps[0].assertions[0]).toMatchObject({ expected: regionColor, status: 'failed',
            actual: { totalPixels: 1024, matchedPixels: 1, coverage: 1 / 1024 } });
    });

    it.each([
        [1, observation.frame - 1, false],
        [2, observation.sceneGeneration - 1, false],
        [3, 0, false],
        [3, 1024.5, true],
        [4, 2048, true],
        [5, 0.99, true],
    ] as const)('rejects inconsistent region receipt at index %i with value %d', (index, actual, passed) => {
        const compiled = compileEffect(contract());
        const receipts = regionReceipts(1024);
        receipts[index] = { actual, passed };
        expect(evaluateEffect(compiled, report(compiled, receipts)).steps[0].assertions[0]).toMatchObject({
            status: 'insufficient-evidence', reason: 'same-frame-screen-region-unconfirmed',
        });
    });

    it('keeps the precise runtime reason when readback is unavailable', () => {
        const compiled = compileEffect(contract());
        const unavailable = { status: 'unavailable', reason: 'framebuffer-region-budget-exceeded' };
        const receipts = [{ actual: 'unavailable', passed: false }];
        const result = evaluateEffect(compiled, report(compiled, receipts, { screenRegions: { 'region-1': unavailable } }));
        expect(result.status).toBe('insufficient-evidence');
        expect(result.steps[0].assertions[0]).toMatchObject({ status: 'insufficient-evidence', reason: unavailable.reason });
    });

    it('rejects a reserved region ID before observation rather than failing inside the runtime', () => {
        const { goal } = compileEffect(contract());
        const [{ screenRegions, ...step }] = goal.steps;
        expect(() => validateGoal({ ...goal, steps: [{ ...step, screenRegions: [{ ...screenRegions![0], id: 'constructor' }] }] }))
            .toThrow(/screen region IDs must be safe and unique/);
    });
});

describe('RHI and whitebox setup requirements', () => {
    it('requires completion and the current frame and scene generation for an opted-in capture', () => {
        const compiled = compileEffect(contract({ captureRhi: true, setup: scenario }));
        const goal = validateGoal(compiled.goal);
        expect(goal.steps[0]).toMatchObject({ captureRhi: true, setup: scenario });
        expect(goal.steps[0].expect.slice(-3)).toEqual([
            { path: '/render/rhiTrace/status', equals: 'complete' },
            { path: '/render/rhiTrace/frameTag', sameAs: { path: '/frame' } },
            { path: '/render/rhiTrace/sceneGeneration', sameAs: { path: '/scene/generation' } },
        ]);
        expect(evaluateEffect(compiled, report(compiled, regionReceipts(1024), { rhiTrace: trace })).steps[0].rhi)
            .toEqual({ status: 'passed', frameTag: observation.frame, counts: { draws: 2 } });
        for (const bad of [{ ...trace, frameTag: 22 }, { ...trace, sceneGeneration: 2 }, { ...trace, status: 'partial', reason: 'json-budget' }]) {
            const result = evaluateEffect(compiled, report(compiled, regionReceipts(1024), { rhiTrace: bad }));
            expect(result.status).toBe('insufficient-evidence');
            expect(result.steps[0].rhi).toMatchObject({ status: 'insufficient-evidence',
                reason: 'reason' in bad ? bad.reason : 'same-frame-rhi-trace-unconfirmed' });
        }
    });

    it('rejects invalid setup IDs and non-true capture switches in both contract forms', () => {
        const compiled = compileEffect(contract());
        expect(() => compileEffect(contract({ setup: { scenario: '../settlement' } }))).toThrow(/semantic key/);
        expect(() => compileEffect(contract({ captureRhi: false }))).toThrow(/must be true/);
        expect(() => validateGoal({ ...compiled.goal, steps: [{ ...compiled.goal.steps[0], setup: { scenario: '../settlement' } }] }))
            .toThrow(/registered whitebox scenario/);
        expect(() => validateGoal({ ...compiled.goal, steps: [{ ...compiled.goal.steps[0], captureRhi: false }] }))
            .toThrow(/must be true/);
    });

    it('locks the exact declared region, setup, RHI capture and action when binding plan coverage', () => {
        const actions = [{ tap: { x: 100, y: 100 } }];
        const controls = { actions, setup: scenario, captureRhi: true };
        const requirements = parseEffectRequirements({ schemaVersion: 1, requirements: [{ id: 'settlement.color',
            text: 'Verify the loaded settling view, masked color and RHI.', must: [{ expect: regionColor, ...controls }] }] });
        const plan = (overrides: Record<string, unknown> = {}) => ({ requestId: 'diagnostic-plan', effect: contract({ ...controls, ...overrides }),
            coverage: [{ requirementId: 'settlement.color', steps: ['settlement-visible'] }] });
        expect(validateEffectPlan(plan(), 'diagnostic-plan', viewport, requirements).coverage[0].matches)
            .toEqual([{ mustIndex: 0, stepId: 'settlement-visible', assertionIndex: 0 }]);
        for (const change of [{ captureRhi: undefined }, { setup: { scenario: 'settlement.other' } },
            { actions: [{ tap: { x: 101, y: 100 } }] }, { expect: [{ ...regionColor, minCoverage: 0.97 }] }]) {
            expect(() => validateEffectPlan(plan(change), 'diagnostic-plan', viewport, requirements)).toThrow(/settlement\.color.*must\[0\]/);
        }
    });
});
