import { compileEffect, evaluateEffect } from '../src/lib/playtest/effect';
import type { CheckResult, GoalStepResult, VerifyGoalResult } from '../src/lib/playtest/browser';

const viewport = { width: 960, height: 540 };
const scope = { afterSeq: 4 };
const observation = { runId: 'test-run', frame: 8, sceneGeneration: 1, lastEventSeq: 6 };
const click = { click: 'settlement.open' };
const tap = { tap: { x: 42, y: 53 } };
const visible = { type: 'screenColor', point: { x: 600, y: 250 }, rgba: [25, 125, 242, 255] };
const hiddenButton = { type: 'activation', target: 'settlement.background', occurred: false };
const label = { type: 'text', target: 'settlement.score', equals: 'Score: 0' };
const step = (expect: unknown[], actions?: unknown[]) => ({ id: 'inspect', expect, ...(actions && { actions }) });
const input = (...steps: unknown[]) => ({ schemaVersion: 1, kind: 'game-effect', viewport, steps });

function observed(compiled: ReturnType<typeof compileEffect>, actual: Array<Partial<CheckResult>>, status: GoalStepResult['status']): VerifyGoalResult {
    const goal = compiled.goal.steps[0];
    const checks = goal.expect.map((check, i): CheckResult => ({
        path: check.path,
        ...(check.capability && { capability: check.capability }),
        ...(check.scope && { evidenceScope: check.scope }),
        op: 'equals', expected: null, passed: true, ...actual[i],
    }));
    return { schemaVersion: 1, status, url: 'http://127.0.0.1/', startedAt: '2026-01-01T00:00:00Z',
        steps: [{ id: goal.id, observation, status, checks }], diffs: [], diagnostics: [] };
}

describe('Cocos adapter for game effect contracts', () => {
    it('compiles semantic target identity, fresh input, actual color and text without exposing adapter fields in the input', () => {
        const effect = input(step([hiddenButton, visible, label], [tap]), { id: 'open', actions: [click], expect: [label] });
        const compiled = compileEffect(effect);
        expect(compiled.goal.steps[0]).toMatchObject({ actions: [{ type: 'tap', x: 42, y: 53 }], holdMs: 200,
            screenPoints: [{ id: 'effect-1', x: 600, y: 250 }], expect: [
                { contains: { kind: 'browser-pointer', detail: { trusted: true, onGameCanvas: true, eventType: 'pointerup' } } },
                { capability: 'cocos.scene-entity@1', scope: 'target:settlement.background', path: '/id', equals: 'target:settlement.background' },
                { capability: 'cocos.scene-entity@1', scope: 'target:settlement.background', path: '/activationKind', equals: 'button-click' },
                { notContains: { kind: 'ui-event', detail: { eventType: 'click', authoredTargetId: 'target:settlement.background' } } },
                { path: '/render/screenSamples/effect-1/status' },
                { path: '/render/screenSamples/effect-1/frame', sameAs: { path: '/frame' } },
                { path: '/render/screenSamples/effect-1/sceneGeneration', sameAs: { path: '/scene/generation' } },
                ...visible.rgba.map((value) => ({ approx: { value, tolerance: 0 } })),
                { capability: 'cocos.scene-entity@1', scope: 'target:settlement.score', path: '/text', equals: 'Score: 0' },
            ] });
        expect(compiled.goal.steps[1].actions).toEqual([{ type: 'click', target: 'target:settlement.open', requireStable: true }]);
        expect(compiled.assertions[0].map(({ expected }) => expected)).toEqual([hiddenButton, visible, label]);
    });

    it('rejects effects with adapter overrides, off-screen probes, or inadequate negative input windows', () => {
        expect(() => compileEffect(input(step([{ ...label, path: '/gameplay/score' }])))).toThrow(/unsupported fields/);
        expect(() => compileEffect(input(step([{ ...visible, point: { x: viewport.width, y: 0 } }])))).toThrow(/inside the viewport/);
        expect(() => compileEffect(input(step([hiddenButton], [tap, tap])))).toThrow(/exactly one action/);
        expect(() => compileEffect(input({ ...step([hiddenButton], [tap]), holdMs: 0 }))).toThrow(/at least 200 ms/);
    });

    it.each([
        { edge: 'left', actual: 16, limit: { min: 16 }, expectedInset: 16 },
        { edge: 'top', actual: 16, limit: { min: 16 }, expectedInset: 16 },
        { edge: 'right', actual: 944, limit: { max: 944 }, expectedInset: 16 },
        { edge: 'bottom', actual: 524, limit: { max: 524 }, expectedInset: 16 },
    ])('measures the viewport inset from the $edge edge in CSS pixels', ({ edge, actual, limit, expectedInset }) => {
        const compiled = compileEffect(input(step([{ type: 'viewportInset', target: 'settlement.confirm', edge, minPx: 16 }])));
        expect(compiled.goal.steps[0].screenPoints).toBeUndefined();
        expect(compiled.goal.steps[0].expect).toMatchObject([{
            capability: 'cocos.scene-entity@1', scope: 'target:settlement.confirm', path: `/screenBounds/${edge}`, range: limit,
        }]);
        expect(evaluateEffect(compiled, observed(compiled, [{ actual }], 'passed')).steps[0].assertions[0])
            .toMatchObject({ status: 'passed', actual: { insetPx: expectedInset } });
    });

    it('reports off-screen or unavailable projected bounds without requiring color data', () => {
        const inset = { type: 'viewportInset', target: 'settlement.confirm', edge: 'bottom', minPx: 16 };
        const compiled = compileEffect(input(step([inset])));
        expect(evaluateEffect(compiled, observed(compiled, [{ actual: 548, passed: false }], 'failed')).steps[0].assertions[0])
            .toMatchObject({ status: 'failed', actual: { insetPx: -8 } });
        expect(evaluateEffect(compiled, observed(compiled, [{ missing: true, passed: false }], 'failed')).status).toBe('insufficient-evidence');
        expect(() => compileEffect(input(step([{ ...inset, edge: 'center' }])))).toThrow(/viewportInset.edge/);
        expect(() => compileEffect(input(step([{ ...inset, minPx: 541 }])))).toThrow(/viewportInset.minPx/);
    });

    it('distinguishes a real background activation from missing pointer delivery or incomplete event receipts', () => {
        const compiled = compileEffect(input(step([hiddenButton], [tap])));
        const ok = [{ scope }, { actual: 'target:settlement.background' }, { actual: 'button-click' }, { scope }];
        expect(evaluateEffect(compiled, observed(compiled, ok, 'passed')).steps[0].assertions[0]).toMatchObject({ status: 'passed', actual: { occurred: false } });
        expect(evaluateEffect(compiled, observed(compiled, [ok[0], ok[1], ok[2], { scope, passed: false }], 'failed')).steps[0].assertions[0])
            .toMatchObject({ status: 'failed', actual: { occurred: true } });
        expect(evaluateEffect(compiled, observed(compiled, [{ scope, passed: false }, ok[1], ok[2], ok[3]], 'failed')).steps[0].assertions[0])
            .toMatchObject({ status: 'insufficient-evidence', reason: 'fresh-canvas-input-unconfirmed' });
        expect(evaluateEffect(compiled, observed(compiled, [ok[0], ok[1], { actual: null, passed: false }, ok[3]], 'failed')).steps[0].assertions[0])
            .toMatchObject({ status: 'insufficient-evidence', reason: 'activation-kind-unsupported' });
        const partial = { passed: false, missing: true as const, capabilityIssue: { status: 'partial' as const, reason: 'input-event-history-truncated' } };
        expect(evaluateEffect(compiled, observed(compiled, [ok[0], ok[1], ok[2], partial], 'failed')).status).toBe('insufficient-evidence');
        expect(evaluateEffect(compiled, observed(compiled, [ok[0], { passed: false, missing: true }, ok[2], ok[3]], 'failed')).status).toBe('insufficient-evidence');
    });

    it('uses same-frame RGBA evidence to distinguish a visual mismatch from unavailable or stale samples', () => {
        const compiled = compileEffect(input(step([visible])));
        const actual = [{ actual: 'ok' }, { actual: 8 }, { actual: 1 }, ...visible.rgba.map((channel) => ({ actual: channel }))];
        expect(evaluateEffect(compiled, observed(compiled, actual, 'passed')).status).toBe('passed');
        const wrongColor = actual.map((row, i) => i === 3 ? { actual: 246, passed: false } : row);
        expect(evaluateEffect(compiled, observed(compiled, wrongColor, 'failed')).steps[0].assertions[0])
            .toMatchObject({ status: 'failed', actual: [246, 125, 242, 255] });
        const stale = actual.map((row, i) => i === 1 ? { actual: 7, passed: false } : row);
        expect(evaluateEffect(compiled, observed(compiled, stale, 'failed')).steps[0].assertions[0])
            .toMatchObject({ status: 'insufficient-evidence', reason: 'same-frame-screen-sample-unconfirmed' });
        const unavailable = [{ actual: 'unavailable', passed: false }, ...actual.slice(1).map(() => ({ missing: true as const, passed: false }))];
        expect(evaluateEffect(compiled, observed(compiled, unavailable, 'failed')).steps[0].assertions[0])
            .toMatchObject({ status: 'insufficient-evidence', reason: 'composited-screen-sample-unavailable' });
    });
});
