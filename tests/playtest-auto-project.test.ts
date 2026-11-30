import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { preparePlaytestProject } from '../src/lib/playtest/project';

const SCENES = {
    home: { path: 'assets/scenes/Home.scene', uuid: 'd291a9d6-705f-4e6f-9742-e5bf4a9be015' },
    game: { path: 'assets/scenes/Game.scene', uuid: 'f1c64726-41d2-48c2-b90f-488f3ab9fa86' },
};

describe('automatic playtest discovery for ordinary Creator projects', () => {
    let root: string;
    let project: string;
    let engine: string;
    let output: string;

    async function put(path: string, contents: string | object): Promise<void> {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
    }

    async function addScene(scene: { path: string; uuid: string }): Promise<void> {
        await put(join(project, scene.path), [
            { __type__: 'cc.SceneAsset', _name: basename(scene.path, '.scene'), scene: { __id__: 1 } },
            { __type__: 'cc.Scene', _name: basename(scene.path, '.scene'), _children: [], _components: [] },
        ]);
        await put(join(project, `${scene.path}.meta`), { importer: 'scene', uuid: scene.uuid, subMetas: {} });
    }

    async function snapshot(directory: string): Promise<Record<string, string>> {
        const entries: Record<string, string> = {};
        async function walk(path: string): Promise<void> {
            for (const entry of await readdir(path, { withFileTypes: true })) {
                const file = join(path, entry.name);
                const key = relative(directory, file).replaceAll('\\', '/');
                if (entry.isDirectory()) { entries[`${key}/`] = 'directory'; await walk(file); }
                else if (entry.isFile()) entries[key] = createHash('sha256').update(await readFile(file)).digest('hex');
                else entries[key] = 'non-regular';
            }
        }
        await walk(directory);
        return entries;
    }

    const prepare = (scene?: string) => preparePlaytestProject({ project, output, engine, ...(scene ? { scene } : {}) });

    beforeEach(async () => {
        // Use a canonical temp root: macOS /var may itself be a symlink.
        root = await realpath(await mkdtemp(join(tmpdir(), 'cocos-playtest-discovery-')));
        project = join(root, 'ordinary-project');
        engine = join(root, 'engine');
        output = join(root, 'run-output');
        await mkdir(output);
        await put(join(engine, 'package.json'), { name: 'cocos-creator', version: '4.0.0-beta.2' });
        await put(join(engine, 'cc.config.json'), { features: {} });
        await put(join(project, 'package.json'), { name: 'ordinary-game', uuid: 'c04293cd-60a0-441c-a936-adb218f831f0', creator: { version: '3.8.7' } });
        await put(join(project, 'assets/scripts/Game.ts'), 'export class OrdinaryGame {}\n');
        await put(join(project, 'assets/scripts/Game.ts.meta'), { importer: 'typescript', uuid: '52ec757c-cdce-448f-b453-a22b182c893d' });
        await addScene(SCENES.game);
    });

    afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

    it('prepares a normal scene/meta project without installing a config or adapter into it', async () => {
        const before = await snapshot(project);
        const { plan, config } = await prepare();
        expect(plan.projectId).toBe('c04293cd-60a0-441c-a936-adb218f831f0');
        expect(plan.creatorVersion).toBe('3.8.7');
        expect(plan.entryScene).toEqual({ ...SCENES.game, url: `db://${SCENES.game.path}` });
        expect(plan.sceneChoice).toBe('only-scene');
        expect(plan.sourceFiles).toEqual(expect.arrayContaining(['package.json', SCENES.game.path, `${SCENES.game.path}.meta`, 'assets/scripts/Game.ts']));
        expect(config.editableFiles).toContain('assets/scripts/Game.ts');
        expect(config.editableFiles).not.toContain('assets/scripts/Game.ts.meta');
        expect(await snapshot(project)).toEqual(before);
        expect((await readdir(output)).sort()).toEqual(['project.config.json', 'project.plan.json']);
        expect(JSON.parse(await readFile(join(output, 'project.plan.json'), 'utf8'))).toEqual(plan);
        expect(JSON.parse(await readFile(join(output, 'project.config.json'), 'utf8'))).toEqual(config);
        expect(config.build.args).toEqual([join(plan.cliRoot, 'static/playtest/build.mjs'), join(output, 'project.plan.json')]);
    });

    it.each([
        ['uuid', SCENES.home.uuid],
        ['asset URL', `db://${SCENES.home.path}`],
        ['asset path', SCENES.home.path],
    ])('selects the launch scene declared in project settings by %s', async (_kind, startScene) => {
        await addScene(SCENES.home);
        await put(join(project, 'settings/v2/packages/project.json'), { general: { launchScene: startScene } });
        const { plan } = await prepare();
        expect(plan.entryScene.path).toBe(SCENES.home.path);
        expect(plan.entryScene.uuid).toBe(SCENES.home.uuid);
        expect(plan.sceneChoice).toBe('project-setting:settings/v2/packages/project.json');
        expect(plan.warnings.some(warning => /multiple scenes|--scene/i.test(warning))).toBe(false);
    });

    it('makes a fallback scene choice and its ambiguity visible', async () => {
        await addScene(SCENES.home);
        const { plan } = await prepare();
        expect(plan.scenes.map(scene => scene.path)).toEqual([SCENES.game.path, SCENES.home.path]);
        expect(plan.entryScene.path).toBe(SCENES.game.path);
        expect(plan.sceneChoice).toBe('lexically-first-scene');
        expect(plan.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/multiple scenes.*--scene/i)]));
    });

    it.each([SCENES.game.path, `db://${SCENES.game.path}`, SCENES.game.uuid])('lets an explicit scene override saved project settings (%s)', async scene => {
        await addScene(SCENES.home);
        await put(join(project, 'settings/v2/packages/builder.json'), { common: { startScene: SCENES.home.uuid } });
        const { plan } = await prepare(scene);
        expect(plan.entryScene.path).toBe(SCENES.game.path);
        expect(plan.sceneChoice).toBe('explicit-scene');
    });

    it('inventories source inputs without exposing caches, build outputs or unrelated root secrets as repair material', async () => {
        const included = {
            'assets/config/rules.json': '{"speed":2}',
            'assets/scripts/types.d.ts': 'declare interface Rules { speed: number }\n',
            'assets/prefabs/Card.prefab': '[{"__type__":"cc.Prefab"}]',
            'assets/images/card.png': 'fixture-image-bytes',
            'assets/materials/card.mtl': '[{"__type__":"cc.Material"}]',
            'settings/v2/packages/project.json': '{"general":{"designResolution":{"width":720,"height":720}}}',
            'extensions/tools/index.ts': 'export const tool = true;\n',
            'tsconfig.json': '{"compilerOptions":{"strict":true}}',
            'package-lock.json': '{"lockfileVersion":3}',
        };
        const excluded = [
            'temp/generated.ts', 'library/generated.json', 'build/runtime.js', 'node_modules/pkg/index.js',
            '.git/config', '.env', '.env.local', 'private-key.pem', 'config.local.json', 'playtest-dist/runtime.mjs',
            '.playtest-engine/engine/cc.js',
        ];
        for (const [file, contents] of Object.entries(included)) await put(join(project, file), contents);
        for (const file of excluded) await put(join(project, file), 'ordinary test fixture, not real credentials\n');
        const before = await snapshot(project);
        const { plan, config } = await prepare();
        expect(plan.sourceFiles).toEqual(expect.arrayContaining(Object.keys(included)));
        for (const file of excluded) { expect(plan.sourceFiles).not.toContain(file); expect(config.editableFiles).not.toContain(file); }
        expect(config.editableFiles).toEqual(expect.arrayContaining(['assets/scripts/Game.ts', 'assets/config/rules.json', 'assets/prefabs/Card.prefab', 'assets/materials/card.mtl', SCENES.game.path]));
        for (const file of ['assets/scripts/types.d.ts', 'assets/images/card.png', 'extensions/tools/index.ts', 'settings/v2/packages/project.json', 'package.json', 'package-lock.json', 'tsconfig.json']) {
            expect(config.editableFiles).not.toContain(file);
        }
        expect(await snapshot(project)).toEqual(before);
    });

    it('does not silently substitute another scene for an explicit unknown UUID', async () => {
        const before = await snapshot(project);
        await expect(prepare('08196b1b-9b82-476f-b8bd-f8238f99502d')).rejects.toThrow(/selected scene.*not.*project asset/i);
        expect(await snapshot(project)).toEqual(before);
        expect(await readdir(output)).toEqual([]);
    });

    it('rejects a scene whose metadata has no usable UUID instead of fabricating one', async () => {
        await put(join(project, `${SCENES.game.path}.meta`), { importer: 'scene', subMetas: {} });
        await expect(prepare()).rejects.toThrow(/scene.*no uuid/i);
        expect(await readdir(output)).toEqual([]);
    });

    it('rejects a scene whose metadata is missing', async () => {
        await rm(join(project, `${SCENES.game.path}.meta`));
        await expect(prepare()).rejects.toThrow(/ENOENT|\.scene\.meta/i);
        expect(await readdir(output)).toEqual([]);
    });

    it('rejects a nested source-directory symlink that would import another project', async () => {
        const external = join(root, 'external-source');
        await mkdir(external);
        await put(join(external, 'Hidden.ts'), 'export const shouldNotBeDisclosed = true;\n');
        await symlink(external, join(project, 'assets/linked'), process.platform === 'win32' ? 'junction' : 'dir');
        await expect(prepare()).rejects.toThrow(/symlink/i);
        expect(await readdir(output)).toEqual([]);
    });

    it('rejects a symlink at a source root as well as links beneath that root', async () => {
        const external = join(root, 'external-assets');
        await mkdir(external);
        await put(join(external, 'Hidden.ts'), 'export const outside = true;\n');
        await rm(join(project, 'extensions'), { recursive: true, force: true });
        await symlink(external, join(project, 'extensions'), process.platform === 'win32' ? 'junction' : 'dir');
        await expect(prepare()).rejects.toThrow(/symlink/i);
        expect(await readdir(output)).toEqual([]);
    });

    it('does not overwrite an existing output plan or alter project sources on collision', async () => {
        const prior = '{"owner":"previous-run"}\n';
        await put(join(output, 'project.plan.json'), prior);
        const before = await snapshot(project);
        await expect(prepare()).rejects.toThrow(/EEXIST|already exists/i);
        expect(await readFile(join(output, 'project.plan.json'), 'utf8')).toBe(prior);
        expect(await snapshot(project)).toEqual(before);
    });
});
