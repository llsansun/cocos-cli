import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import type { PlaytestProjectConfig } from './index';

interface SceneEntry { path: string; url: string; uuid: string; }
export interface AutoPlaytestOptions {
    project: string;
    output: string;
    engine?: string;
    scene?: string;
    viewport?: { width: number; height: number };
}
export interface AutoPlaytestPlan {
    schemaVersion: 1;
    kind: 'cocos-project-web-build';
    project: string;
    projectId: string;
    creatorVersion: string | null;
    engine: string;
    cliRoot: string;
    sourceMode: boolean;
    scenes: SceneEntry[];
    entryScene: SceneEntry;
    sceneChoice: string;
    viewport: { width: number; height: number };
    webRoot: string;
    sourceFiles: string[];
    editableFiles: string[];
    warnings: string[];
}
function requireThat(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}
const sourceRoots = ['assets', 'settings', 'extensions'];
const rootFiles = new Set(['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'tsconfig.json', 'cocos.config.json']);
const editable = new Set(['.ts', '.js', '.json', '.scene', '.prefab', '.mtl', '.effect', '.chunk', '.anim']);
async function json(path: string): Promise<any> {
    return JSON.parse(await readFile(path, 'utf8'));
}
async function present(path: string): Promise<boolean> {
    return realpath(path).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
    });
}
async function inventory(project: string): Promise<string[]> {
    const files: string[] = [];
    async function walk(directory: string): Promise<void> {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const absolute = join(directory, entry.name);
            requireThat(!entry.isSymbolicLink(), `Automatic playtest does not follow source symlinks: ${absolute}`);
            if (entry.isDirectory()) await walk(absolute);
            else if (entry.isFile()) files.push(relative(project, absolute).split(sep).join('/'));
            requireThat(files.length <= 10000, 'Project exceeds 10,000 inventoried source files');
        }
    }
    for (const directory of sourceRoots) {
        const root = join(project, directory);
        if (!await present(root)) continue;
        const info = await lstat(root);
        requireThat(!info.isSymbolicLink() && info.isDirectory(), `Source root must be a regular directory without symlinks: ${root}`);
        await walk(root);
    }
    for (const entry of await readdir(project, { withFileTypes: true })) {
        if (rootFiles.has(entry.name)) {
            requireThat(entry.isFile(), `Project manifest must be a regular file: ${entry.name}`);
            files.push(entry.name);
        }
    }
    return files.sort();
}
function possibleStartScenes(value: unknown, values: string[] = []): string[] {
    if (!value || typeof value !== 'object') return values;
    for (const [key, item] of Object.entries(value)) {
        if (/^(startScene|launchScene|start-scene)$/i.test(key) && typeof item === 'string' && item) values.push(item);
        else if (item && typeof item === 'object') possibleStartScenes(item, values);
    }
    return values;
}

/** Discovers an ordinary Creator project; no source or game-specific adapter is written. */
export async function preparePlaytestProject(options: AutoPlaytestOptions): Promise<{ config: PlaytestProjectConfig; plan: AutoPlaytestPlan }> {
    const project = await realpath(resolve(options.project));
    const output = await realpath(resolve(options.output));
    const cliRoot = resolve(__dirname, '../../..');
    const engine = await realpath(resolve(options.engine ?? join(cliRoot, 'packages', 'engine')));
    const pkg = await json(join(project, 'package.json'));
    const enginePkg = await json(join(engine, 'package.json'));
    requireThat(typeof pkg.name === 'string' && typeof pkg.uuid === 'string', 'Expected a Cocos project package.json with name and uuid');
    requireThat(typeof enginePkg.version === 'string' && await present(join(engine, 'cc.config.json')), 'Engine path must be a Cocos engine checkout or SDK');
    const sourceFiles = await inventory(project);
    const scenes: SceneEntry[] = [];
    for (const path of sourceFiles.filter((file) => file.endsWith('.scene'))) {
        const meta = await json(join(project, `${path}.meta`));
        requireThat(typeof meta.uuid === 'string' && meta.uuid.length > 0, `Scene has no UUID: ${path}.meta`);
        scenes.push({ path, url: `db://${path}`, uuid: meta.uuid });
    }
    requireThat(scenes.length > 0, 'No Creator .scene assets were discovered');
    const matches = (choice: string): SceneEntry | undefined => scenes.find((scene) =>
        scene.path === choice.replaceAll('\\', '/') || scene.url === choice || scene.uuid === choice);
    let entryScene: SceneEntry | undefined;
    let sceneChoice = 'lexically-first-scene';
    if (options.scene) {
        entryScene = matches(options.scene);
        requireThat(entryScene, `Selected scene is not a project asset: ${options.scene}`);
        sceneChoice = 'explicit-scene';
    } else {
        for (const setting of sourceFiles.filter((file) => file.startsWith('settings/') && file.endsWith('.json'))) {
            for (const candidate of possibleStartScenes(await json(join(project, setting)))) {
                entryScene = matches(candidate);
                if (entryScene) { sceneChoice = `project-setting:${setting}`; break; }
            }
            if (entryScene) break;
        }
        entryScene ??= scenes[0];
        if (scenes.length === 1) sceneChoice = 'only-scene';
    }
    const viewport = options.viewport ?? { width: 960, height: 640 };
    requireThat(Number.isInteger(viewport.width) && Number.isInteger(viewport.height) && viewport.width > 0 && viewport.height > 0, 'Invalid goal viewport');
    const editableFiles = sourceFiles.filter((file) => file.startsWith('assets/') && editable.has(extname(file)) && !file.endsWith('.d.ts'));
    requireThat(editableFiles.length > 0, 'No editable game source files were found');
    const id = createHash('sha256').update(project).update('\0').update(output).digest('hex').slice(0, 12);
    const webRoot = `temp/playtest-auto/${id}/web`;
    const warnings = [
        'Uses the actual CLI AssetDB/scripting/Web builder; importer or dependency failures stop the run.',
        'No external service, native plugin, or device acceptance is inferred from this Web build.',
    ];
    if (sceneChoice === 'lexically-first-scene' && scenes.length > 1) warnings.push(`Multiple scenes exist; selected ${entryScene.path}. Use --scene to override.`);
    const plan: AutoPlaytestPlan = {
        schemaVersion: 1, kind: 'cocos-project-web-build', project, projectId: pkg.uuid, creatorVersion: pkg.creator?.version ?? null,
        engine, cliRoot, sourceMode: __filename.endsWith('.ts'), scenes, entryScene, sceneChoice, viewport, webRoot,
        sourceFiles, editableFiles, warnings,
    };
    const planPath = join(output, 'project.plan.json');
    await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx' });
    const buildScript = join(cliRoot, 'static/playtest/build.mjs');
    const config: PlaytestProjectConfig = {
        schemaVersion: 1, webRoot, entry: 'index.html', sourceFiles, editableFiles,
        build: { command: process.execPath, args: [buildScript, planPath], timeoutMs: 600000 },
    };
    await writeFile(join(output, 'project.config.json'), `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
    return { config, plan };
}
