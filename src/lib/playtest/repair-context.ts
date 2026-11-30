import { createHash } from 'node:crypto';

type JsonObject = Record<string, unknown>;
interface FullRepairRequest {
    schemaVersion: number;
    requestId: string;
    project: string;
    goalSha256: string;
    goal: unknown;
    feedback: JsonObject;
    sources: Record<string, { sha256: string; content: string }>;
    repairScope?: unknown;
}
interface ArtifactReference { path: string; sha256: string; }
interface RepairArtifacts {
    goal: ArtifactReference;
    report: ArtifactReference;
    sources: ArtifactReference;
    effect?: ArtifactReference;
}
export type RepairContextMode = 'full' | 'focused';

const object = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);
const wire = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function bounded(value: unknown, maxBytes: number): unknown {
    if (value === undefined) return undefined;
    const json = JSON.stringify(value);
    const bytes = Buffer.byteLength(json);
    if (bytes <= maxBytes) return value;
    return { omitted: 'request-budget', bytes, sha256: createHash('sha256').update(json).digest('hex') };
}

/** The legacy wire format stays byte-identical for existing Agent integrations. */
export function serializeRepairRequest(mode: RepairContextMode, full: FullRepairRequest, artifacts?: RepairArtifacts) {
    const legacy = wire(full);
    const legacyRequestBytes = Buffer.byteLength(legacy);
    if (mode === 'full') return { body: legacy, requestBytes: legacyRequestBytes, legacyRequestBytes };
    if (!artifacts) throw new Error('Focused repair requires pinned artifact references');

    const { feedback } = full;
    const diffs = Array.isArray(feedback.diffs) ? feedback.diffs : [];
    const rows = diffs.slice(0, 16).filter(object).map(({ step, path, capability, evidenceScope, op, expected, actual, missing, capabilityIssue, referenceCapabilityIssue }) =>
        ({ step, path, capability, evidenceScope, op, expected: bounded(expected, 512), actual: bounded(actual, 512), missing,
            capabilityIssue: bounded(capabilityIssue, 256), referenceCapabilityIssue: bounded(referenceCapabilityIssue, 256) }));
    const diagnostics = typeof feedback.diagnostics === 'string' ? feedback.diagnostics.slice(-2048)
        : Array.isArray(feedback.diagnostics) ? bounded(feedback.diagnostics.slice(-8), 2048) : undefined;
    const body = wire({
        schemaVersion: full.schemaVersion,
        requestId: full.requestId,
        kind: 'repair',
        contextMode: 'focused',
        project: full.project,
        goalSha256: full.goalSha256,
        ...(full.repairScope !== undefined && { repairScope: full.repairScope }),
        feedback: { status: feedback.status, sourceBuildId: feedback.sourceBuildId,
            failure: bounded(feedback.failure, 1024), diffs: rows, diffCount: diffs.length, diagnostics,
            ...(object(feedback.effect) && { effect: { status: feedback.effect.status, steps: bounded(feedback.effect.steps, 4096) } }),
        },
        artifacts,
        sources: Object.fromEntries(Object.entries(full.sources).map(([path, source]) => [path, { sha256: source.sha256 }])),
        implementation: { discover: { command: 'playtest-capabilities' } },
        instructions: [
            'Read only the relevant project-relative sources or pinned artifacts. Check their SHA-256 before proposing edits.',
            'Return the usual requestId and edits. Keep the frozen goal and effect unchanged.',
        ],
    });
    return { body, requestBytes: Buffer.byteLength(body), legacyRequestBytes };
}
