/** Development-only adapter; auto-discovers the running Cocos scene by default. */
export interface PlaytestRuntimeOptions {
    /** Optional override; otherwise uses nearest Canvas/active screen Camera. */
    camera?: unknown;
    /** Optional additional semantic aliases; all discovered node paths work without this. */
    targets?: Map<string, unknown> | Record<string, unknown>;
    /** Optional deterministic UI-local samples; otherwise samples discovered UI renderers. */
    regions?: Record<string, { node: unknown; x?: number; y?: number }>;
    /** Optional project projection; otherwise observes bounded custom Component own data. */
    readState?: () => unknown;
    buildId: string;
    projectId?: string;
}
export interface PlaytestScreenPoint {
    id: string;
    x: number;
    y: number;
}
export interface PlaytestScreenRegion extends PlaytestScreenPoint {
    width: number;
    height: number;
    rgba: [number, number, number, number];
    tolerance: number;
}
export interface PlaytestEvidenceQuery {
    capability: string;
    scope: string;
    fields?: string[];
}
export interface PlaytestCaptureSelection {
    /** Collect full scene, interaction targets, and gameplay data. */
    scene: boolean;
    /** Collect scene-selected framebuffer samples. Implies scene capture. */
    samples: boolean;
    /** Request same-frame Batcher2D diagnostic evidence. */
    uiTrace: boolean;
    queries?: PlaytestEvidenceQuery[];
    screenPoints?: PlaytestScreenPoint[];
    pixelTrace?: PlaytestScreenPoint[];
    screenRegions?: PlaytestScreenRegion[];
    captureRhi?: true;
}
/** Additive capability on the installed globalThis.__cocosPlaytest probe. */
export interface PlaytestSelectableRuntime {
    observeSelected(options: PlaytestCaptureSelection): Promise<unknown>;
}
export interface PlaytestRuntimeHandle {
    record(kind: string, detail?: unknown): void;
    registerScenario(id: string, prepare: () => void): () => void;
    dispose(): void;
}
export declare function installCocosPlaytest(cc: unknown, options: PlaytestRuntimeOptions): PlaytestRuntimeHandle;
