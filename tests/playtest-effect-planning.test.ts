import { parseEffectRequirements, summarizeEffectCoverage, validateEffectPlan } from '../src/lib/playtest/effect-planning';

const viewport = { width: 960, height: 540 };
const open = { click: 'settlement.open' };
const background = { tap: { x: 35, y: 80 } };
const visible = { type: 'screenColor', point: { x: 500, y: 225 }, rgba: [25, 125, 242, 255] };
const suppressed = { type: 'activation', target: 'settlement.background', occurred: false };
const label = { type: 'text', target: 'settlement.score', equals: 'Score: 0' };
const independentRequirements = {
    schemaVersion: 1,
    requirements: [
        { id: 'dialog.visible', text: 'Open the dialog and check its actual center color.', must: [{ expect: visible, actions: [open] }] },
        { id: 'dialog.blocked', text: 'A background click cannot activate the game or update the score.',
            must: [{ expect: suppressed, actions: [background] }, { expect: label, actions: [background] }] },
    ],
};

function response() {
    return {
        schemaVersion: 1, requestId: 'request-test',
        effect: { schemaVersion: 1, kind: 'game-effect', viewport: { ...viewport }, steps: [
            { id: 'open', actions: [open], expect: [{ ...visible, tolerance: 0 }] },
            { id: 'try-background', actions: [background], expect: [label, suppressed] },
        ] },
        coverage: [{ requirementId: 'dialog.visible', steps: ['open'] }, { requirementId: 'dialog.blocked', steps: ['try-background'] }],
    };
}

const requirements = parseEffectRequirements(independentRequirements);

describe('player effect planning with independently declared obligations', () => {
    it('preserves the semantic input and binds exact obligations to their observed step and assertion', () => {
        const planned = validateEffectPlan(response(), 'request-test', viewport, requirements);
        expect(planned.effect).toEqual(response().effect);
        expect(planned.goal.steps[1].actions).toEqual([{ type: 'tap', x: 35, y: 80 }]);
        expect(planned.coverage).toMatchObject([
            { requirementId: 'dialog.visible', matches: [{ mustIndex: 0, stepId: 'open', assertionIndex: 0 }] },
            { requirementId: 'dialog.blocked', matches: [{ mustIndex: 0, stepId: 'try-background', assertionIndex: 1 },
                { mustIndex: 1, stepId: 'try-background', assertionIndex: 0 }] },
        ]);
    });

    it('rejects a weakened color tolerance, a shifted click, and an omitted no-activation assertion', () => {
        const weakColor = response();
        weakColor.effect.steps[0].expect[0] = { ...visible, tolerance: 1 };
        expect(() => validateEffectPlan(weakColor, 'request-test', viewport, requirements)).toThrow(/dialog\.visible.*must\[0\]/);

        const unrelatedTap = response();
        unrelatedTap.effect.steps[1].actions[0] = { tap: { x: 60, y: 80 } };
        expect(() => validateEffectPlan(unrelatedTap, 'request-test', viewport, requirements)).toThrow(/dialog\.blocked.*must\[0\]/);

        const omittedActivation = response();
        omittedActivation.effect.steps[1].expect.pop();
        expect(() => validateEffectPlan(omittedActivation, 'request-test', viewport, requirements)).toThrow(/dialog\.blocked.*must\[0\]/);
    });

    it('locks the required viewport inset before compiling the scoped bounds check', () => {
        const inset = { type: 'viewportInset', target: 'settlement.confirm', edge: 'bottom', minPx: 16 };
        const required = parseEffectRequirements({ schemaVersion: 1, requirements: [
            { id: 'confirm.inset', text: 'Keep the confirmation button 16 CSS px above the bottom edge.', must: [{ expect: inset }] },
        ] });
        const planned = response();
        const layoutPlan = { ...planned, effect: { ...planned.effect, steps: [{ id: 'open', actions: [open], expect: [inset] }] },
            coverage: [{ requirementId: 'confirm.inset', steps: ['open'] }] };
        expect(validateEffectPlan(layoutPlan, 'request-test', viewport, required).goal.steps[0].expect[0])
            .toMatchObject({ path: '/screenBounds/bottom', scope: 'target:settlement.confirm', range: { max: 524 } });
        layoutPlan.effect.steps[0].expect[0] = { ...inset, minPx: 8 };
        expect(() => validateEffectPlan(layoutPlan, 'request-test', viewport, required)).toThrow(/confirm\.inset.*must\[0\]/);
    });

    it('rejects dropped, mistaken and duplicate requirement coverage IDs and steps', () => {
        const dropped = response();
        dropped.coverage.pop();
        expect(() => validateEffectPlan(dropped, 'request-test', viewport, requirements)).toThrow(/omitted requirement IDs: dialog\.blocked/);

        const duplicate = response();
        duplicate.coverage.push(duplicate.coverage[0]);
        expect(() => validateEffectPlan(duplicate, 'request-test', viewport, requirements)).toThrow(/duplicate effect coverage requirement ID/);

        const unrelated = response();
        unrelated.coverage[0].requirementId = 'dialog.ignored';
        expect(() => validateEffectPlan(unrelated, 'request-test', viewport, requirements)).toThrow(/Unknown or duplicate effect coverage/);

        const badStep = response();
        badStep.coverage[1].steps = ['missing'];
        expect(() => validateEffectPlan(badStep, 'request-test', viewport, requirements)).toThrow(/distinct existing steps/);
    });

    it('rejects foreign requests, changed viewports and adapter-level overrides', () => {
        expect(() => validateEffectPlan(response(), 'someone-else', viewport, requirements)).toThrow(/another request/);
        expect(() => validateEffectPlan(response(), 'request-test', { width: 800, height: 540 }, requirements)).toThrow(/viewport.*inspection/);
        expect(() => validateEffectPlan({ ...response(), goal: {} }, 'request-test', viewport, requirements)).toThrow(/unsupported fields/);
        expect(() => parseEffectRequirements({ schemaVersion: 1, requirements: [{ id: 'color', text: 'expected color',
            must: [{ expect: { ...visible, path: '/render/screenSamples' } }] }] })).toThrow(/unsupported fields/);
    });

    it('supports obligations that leave action selection to the planner but still require the exact semantic assertion', () => {
        const openActions = parseEffectRequirements({ schemaVersion: 1,
            requirements: [{ id: 'dialog.blocked', text: 'No background activation', must: [{ expect: suppressed }] }] });
        const planned = response();
        planned.coverage.shift();
        expect(validateEffectPlan(planned, 'request-test', viewport, openActions).coverage[0].matches)
            .toEqual([{ mustIndex: 0, stepId: 'try-background', assertionIndex: 1 }]);
        expect(openActions[0].must[0]).toEqual({ expect: suppressed });
    });
});

describe('requirement-level effect replay verdicts', () => {
    const { coverage } = validateEffectPlan(response(), 'request-test', viewport, requirements);
    const observation = { runId: 'game-run', frame: 30, sceneGeneration: 1, lastEventSeq: 4 };
    function report(steps: unknown[], status = 'passed') {
        return { schemaVersion: 1, kind: 'game-effect-report', status, steps };
    }

    it('matches a step by ID and each declaration by its assertion ordinal', () => {
        const result = summarizeEffectCoverage(coverage, report([
            { id: 'try-background', observation, assertions: [{ status: 'passed' }, { status: 'passed' }] },
            { id: 'open', observation, assertions: [{ status: 'passed' }] },
        ]));
        expect(result.map(({ status }) => status)).toEqual(['passed', 'passed']);
        expect(result[1].matches).toEqual([
            { mustIndex: 0, stepId: 'try-background', assertionIndex: 1, status: 'passed' },
            { mustIndex: 1, stepId: 'try-background', assertionIndex: 0, status: 'passed' },
        ]);
    });

    it('retains evidence reasons and lets a measured failure outrank a missing assertion', () => {
        const result = summarizeEffectCoverage(coverage, report([
            { id: 'try-background', observation, assertions: [{ status: 'insufficient-evidence', reason: 'text-unavailable' }, { status: 'failed' }] },
        ], 'failed'));
        expect(result[0]).toMatchObject({ status: 'insufficient-evidence', matches: [{ reason: 'effect-step-unavailable' }] });
        expect(result[1]).toMatchObject({ status: 'failed', matches: [
            { status: 'failed' }, { status: 'insufficient-evidence', reason: 'text-unavailable' },
        ] });
    });

    it('never passes without observed, individually valid assertion receipts', () => {
        const duplicated = { id: 'open', observation, assertions: [{ status: 'passed' }] };
        const result = summarizeEffectCoverage(coverage, report([
            duplicated, duplicated, { id: 'try-background', observation: {}, assertions: [{ status: 'passed' }, { status: 'other' }] },
        ]));
        expect(result[0]).toMatchObject({ status: 'insufficient-evidence', matches: [{ reason: 'ambiguous-effect-step' }] });
        expect(result[1]).toMatchObject({ status: 'insufficient-evidence', matches: [
            { reason: 'effect-assertion-unavailable' }, { reason: 'effect-step-unobserved' },
        ] });
        expect(summarizeEffectCoverage(coverage, undefined).every(({ status }) => status === 'insufficient-evidence')).toBe(true);
        expect(summarizeEffectCoverage([{ ...coverage[0], matches: [] }], report([duplicated]))[0].status).toBe('insufficient-evidence');
    });
});
