import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [planFile] = process.argv.slice(2);
if (!planFile) throw new Error('Usage: build.mjs <automatic-project-plan.json>');
const plan = JSON.parse(await readFile(planFile, 'utf8'));
if (plan.schemaVersion !== 1 || plan.kind !== 'cocos-project-web-build') throw new Error('Unsupported automatic build plan');
const cli = createRequire(join(plan.cliRoot, 'package.json'));
const buildId = process.env.COCOS_PLAYTEST_BUILD_ID;
if (!buildId) throw new Error('COCOS_PLAYTEST_BUILD_ID is required');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const output = resolve(plan.project, plan.webRoot);
if (!output.startsWith(`${plan.project}/`)) throw new Error('Automatic output escapes the project');
const provenance = { schemaVersion: 1, buildId, projectId: plan.projectId, engine: plan.engine, engineFingerprint: null,
    engineCompatibility: [], startScene: plan.entryScene, importer: 'cocos-cli AssetDB + scripting + Web builder' };

async function walk(root, rel = '', out = []) {
    for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
        const path = join(rel, entry.name);
        if (entry.isSymbolicLink()) throw new Error(`Engine source symlink requires explicit supported build setup: ${path}`);
        if (entry.isDirectory()) await walk(root, path, out);
        else if (entry.isFile()) out.push(path);
    }
    return out;
}
async function fingerprintEngine() {
    const files = [];
    for (const root of ['cocos', 'exports', 'pal', 'editor/assets']) {
        for (const path of await walk(join(plan.engine, root))) files.push(join(root, path));
    }
    files.push('package.json', 'package-lock.json', 'cc.config.json', 'predefine.ts', 'DebugInfos.json', 'EngineErrorMap.md');
    const full = createHash('sha256');
    const compiler = createHash('sha256');
    for (const file of files.sort()) {
        const bytes = await readFile(join(plan.engine, file));
        full.update(file); full.update(bytes);
        // Internal textures/metadata belong to build provenance but do not
        // change the editor JavaScript compiler output cached in engine/bin.
        if ((!file.startsWith('editor/assets/') || file.startsWith('editor/assets/chunks/') || file.startsWith('editor/assets/effects/')) &&
            !['DebugInfos.json', 'EngineErrorMap.md'].includes(file)) {
            compiler.update(file); compiler.update(bytes);
        }
    }
    const recipe = await readFile(join(plan.cliRoot, 'packages/engine-compiler/dist/core/compiler.js'));
    full.update(recipe); full.update('cocos-playtest-full-engine-inputs-v1');
    compiler.update(recipe); compiler.update('cocos-playtest-node-engine-compiler-recipe-v1');
    return { fingerprint: full.digest('hex'), compilerFingerprint: compiler.digest('hex') };
}

function normalizePreviewHost(html) {
    // Only the standard generated desktop page has these markers and nesting.
    // Custom DOM hosts keep their own layout and are identified in provenance.
    const standard = /<title>\s*Cocos Creator \|/i.test(html) &&
        /<h1\b[^>]*class=["']header["'][^>]*>/i.test(html) &&
        /<p\b[^>]*class=["']footer["'][^>]*>\s*Created with\s*<a\b[^>]*href=["']https:\/\/www\.cocos\.com\/products["']/i.test(html) &&
        /<div\b[^>]*id=["']GameDiv["'][^>]*>\s*<div\b[^>]*id=["']Cocos3dGameContainer["'][^>]*>\s*<canvas\b[^>]*id=["']GameCanvas["'][^>]*>[\s\S]*?<\/canvas>\s*<\/div>\s*<\/div>/i.test(html);
    if (!standard) {
        provenance.previewHost = 'original-page';
        return html;
    }
    provenance.previewHost = 'canvas-only-viewport';
    provenance.previewHostScope = 'standard generated desktop Web test output; published/source page unchanged';
    const style = `<style id="cocos-playtest-viewport">
` +
        `html, body { width:100%!important; height:100%!important; margin:0!important; padding:0!important; overflow:hidden!important; }
` +
        `body > h1.header, body > p.footer { display:none!important; }
` +
        `#GameDiv { position:fixed!important; inset:0!important; width:100%!important; height:100%!important; margin:0!important; padding:0!important; border:0!important; border-radius:0!important; box-shadow:none!important; }
` +
        `#GameDiv > #Cocos3dGameContainer, #GameDiv > #Cocos3dGameContainer > #GameCanvas { width:100%!important; height:100%!important; margin:0!important; padding:0!important; border:0!important; border-radius:0!important; box-shadow:none!important; }
` +
        `#GameCanvas { display:block!important; }
</style>
`;
    return html.replace(/<\/head>/i, `${style}</head>`).replace(/(<div\b[^>]*id=["']GameDiv["'][^>]*\bcc_exact_fit_screen=)["']false["']/i, '$1"true"');
}

function normalizeGeneratedApplication(indexSource, applicationSource) {
    // This is the current official launcher compiled by the Web builder, not a
    // project script. Unknown/custom launchers fail closed instead of editing
    // arbitrary showFPS expressions or hiding runtime scene content.
    const knownIndex = /^System\.register\(\[(["'])\.\/application\.js\1\]/.test(indexSource.trimStart()) &&
        /new Application\(\)/.test(indexSource) && /application\.init\(engine\)/.test(indexSource) && /application\.start\(\)/.test(indexSource);
    const constructor = /function Application\(\)\s*\{\s*_classCallCheck\(this,\s*Application\);\s*this\.settingsPath\s*=\s*(["'])src\/settings\.json\1;\s*this\.showFPS\s*=\s*(true|false);\s*\}/g;
    const matches = [...applicationSource.matchAll(constructor)];
    const assignments = [...applicationSource.matchAll(/\bthis\.showFPS\s*=/g)];
    const knownApplication = /^System\.register\(\[\]/.test(applicationSource.trimStart()) &&
        /_export\(["']Application["'],\s*Application\s*=/.test(applicationSource) && /_createClass\(Application,/.test(applicationSource) &&
        /cc\.game\.onPostBaseInitDelegate\.add\(this\.onPostInitBase\.bind\(this\)\)/.test(applicationSource) &&
        /cc\.game\.onPostSubsystemInitDelegate\.add\(this\.onPostSystemInit\.bind\(this\)\)/.test(applicationSource) &&
        /profiling:\s*\{\s*showFPS:\s*this\.showFPS\s*\}/.test(applicationSource) &&
        /cc\.game\.init\(\{/.test(applicationSource) && /cc\.game\.run\(\)/.test(applicationSource);
    if (!knownIndex || !knownApplication || matches.length !== 1 || assignments.length !== 1) {
        throw new Error('Unsupported or ambiguous generated Application launcher; profiler overlay policy was not applied to custom code');
    }
    const originalDebugShowFPS = matches[0][2] === 'true';
    const normalized = applicationSource.replace(constructor, (body) => body.replace(/this\.showFPS\s*=\s*(?:true|false);/, 'this.showFPS = false;'));
    provenance.diagnosticOverlays = { profilerStats: false, originalDebugShowFPS,
        policy: 'known-generated-test-application', path: 'application.js',
        originalSha256: digest(applicationSource), sha256: digest(normalized) };
    return normalized;
}

try {
    if (plan.sourceMode) {
        // CLI serializer source imports cross-file const enums from engine DTS.
        // Isolated transpilers retain a nonexistent runtime namespace here; use
        // the actual TypeScript checker/emitter used by normal CLI builds.
        const ts = cli('typescript');
        const configFile = join(plan.cliRoot, 'tsconfig.json');
        const raw = ts.readConfigFile(configFile, ts.sys.readFile);
        if (raw.error) throw new Error(ts.flattenDiagnosticMessageText(raw.error.messageText, '\n'));
        const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, plan.cliRoot, undefined, configFile);
        const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: false, noEmitOnError: false,
            declaration: false, declarationMap: false, inlineSources: false, inlineSourceMap: false, sourceMap: false });
        const diagnostics = ts.getPreEmitDiagnostics(program);
        provenance.cliSourceDiagnosticCount = diagnostics.length;
        provenance.cliSourceDiagnostics = diagnostics.map((item) => ({ code: item.code,
            file: item.file ? relative(plan.cliRoot, item.file.fileName) : null,
            message: ts.flattenDiagnosticMessageText(item.messageText, '\n') })).slice(0, 30);
        if (provenance.cliSourceDiagnosticCount) console.warn(`CLI source has ${provenance.cliSourceDiagnosticCount} existing TypeScript diagnostics; bounded details are preserved in build provenance.`);
        const emitted = new Map();
        const originalTs = Module._extensions['.ts'];
        Module._extensions['.ts'] = (module, filename) => {
            if (!filename.startsWith(join(plan.cliRoot, 'src') + '/')) {
                if (!originalTs) throw new Error(`Source module outside configured CLI program: ${filename}`);
                return originalTs(module, filename);
            }
            if (!emitted.has(filename)) {
                const source = program.getSourceFile(filename);
                if (!source) throw new Error(`CLI source was not in the checked program: ${filename}`);
                program.emit(source, (file, content) => { if (file.endsWith('.js')) emitted.set(filename, content); });
                if (!emitted.has(filename)) throw new Error(`TypeScript did not emit CLI source ${filename}`);
            }
            module._compile(emitted.get(filename), filename);
        };
        // The existing builder forks extensionless source workers. Reuse actual
        // checker-emitted CLI modules in their Node preload instead of relying
        // on a parent-only TypeScript hook or rechecking the program per worker.
        const hostRoot = join(dirname(output), 'cli-source-host');
        await mkdir(hostRoot, { recursive: true });
        for (const source of program.getSourceFiles()) {
            if (!source.fileName.startsWith(join(plan.cliRoot, 'src') + '/') || source.isDeclarationFile || !source.fileName.endsWith('.ts')) continue;
            if (!emitted.has(source.fileName)) program.emit(source, (file, content) => { if (file.endsWith('.js')) emitted.set(source.fileName, content); });
            const code = emitted.get(source.fileName);
            if (!code) continue;
            const target = join(hostRoot, relative(join(plan.cliRoot, 'src'), source.fileName).replace(/\.ts$/, '.js'));
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, code);
        }
        const preload = join(hostRoot, 'source-preload.cjs');
        await writeFile(preload, `const fs=require('fs'),path=require('path'),Module=require('module');\n` +
            `const root=${JSON.stringify(join(plan.cliRoot, 'src'))},cache=${JSON.stringify(hostRoot)};\n` +
            `Module._extensions['.ts']=function(mod,file){if(!file.startsWith(root+path.sep))throw new Error('Unsupported source worker '+file);const rel=path.relative(root,file).replace(/\\.ts$/,'.js');mod._compile(fs.readFileSync(path.join(cache,rel),'utf8'),file);if(file===path.join(root,'global.ts'))mod.exports.GlobalPaths.enginePath=${JSON.stringify(join(dirname(output), 'engine'))};};\n`);
        process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(preload)}`.trim();
        provenance.cliSourceExecution = 'TypeScript Program CommonJS emit (const-enum aware)';
    }
    process.env.PATH = `${join(plan.cliRoot, 'node_modules/.bin')}:${process.env.PATH ?? ''}`;
    const extension = plan.sourceMode ? '.ts' : '.js';
    const prefix = plan.sourceMode ? 'src' : 'dist';
    const { GlobalPaths } = cli(join(plan.cliRoot, prefix, `global${extension}`));
    const { fingerprint, compilerFingerprint } = await fingerprintEngine();
    provenance.engineFingerprint = fingerprint;
    provenance.engineCompilerFingerprint = compilerFingerprint;
    const stamp = join(plan.engine, 'bin/.cache/playtest-auto-compiler.json');
    let cached;
    try { cached = JSON.parse(await readFile(stamp, 'utf8')); } catch {}
    const compiledMap = join(plan.engine, 'bin/.cache/dev-cli/editor/import-map.json');
    if (cached?.fingerprint !== compilerFingerprint || !await stat(compiledMap).then(() => true, () => false)) {
        const { compileEngine } = cli(join(plan.cliRoot, 'packages/engine-compiler/dist/index.js'));
        await compileEngine(plan.engine);
        await mkdir(dirname(stamp), { recursive: true });
        await writeFile(stamp, JSON.stringify({ fingerprint: compilerFingerprint }));
    }

    // Current QuickCompiler encodes virtual PAL keys as filesystem IDs although
    // the compiled engine still imports their declared bare virtual names.
    const engineConfig = JSON.parse(await readFile(join(plan.engine, 'cc.config.json'), 'utf8'));
    const map = JSON.parse(await readFile(compiledMap, 'utf8'));
    for (const rule of engineConfig.moduleOverrides ?? []) {
        if (!rule.isVirtualModule) continue;
        for (const name of Object.keys(rule.overrides ?? {})) {
            const encoded = `q-bundled:///fs/${name.split('/').map(encodeURIComponent).join('/')}`;
            if (map.imports?.[encoded] && !provenance.engineCompatibility.some((item) => item.name === name)) {
                if (map.imports[name] && map.imports[name] !== map.imports[encoded]) throw new Error(`Conflicting virtual import alias: ${name}`);
                map.imports[name] = map.imports[encoded];
                provenance.engineCompatibility.push({ kind: 'virtual-import-alias', name, target: map.imports[name] });
            }
        }
    }
    await writeFile(compiledMap, JSON.stringify(map, null, 2));

    // Importers may upgrade metadata. Keep both project source and shared
    // internal engine assets outside their write targets during onboarding.
    const workspace = dirname(output);
    const importProject = join(workspace, 'project');
    const importEngine = join(workspace, 'engine');
    await rm(importProject, { recursive: true, force: true });
    await rm(importEngine, { recursive: true, force: true });
    await mkdir(importProject, { recursive: true });
    await mkdir(importEngine, { recursive: true });
    for (const source of plan.sourceFiles) {
        const target = join(importProject, source);
        await mkdir(dirname(target), { recursive: true });
        await cp(join(plan.project, source), target);
    }
    for (const item of await readdir(plan.engine, { withFileTypes: true })) {
        if (item.name === 'editor') continue;
        const from = join(plan.engine, item.name);
        const to = join(importEngine, item.name);
        // Rollup node-resolve rejects real paths outside its engine-root jail.
        // Preserve source/config identity inside the private facade; only large
        // generated/dependency/native trees remain shared read-through links.
        if (item.isFile() || ['cocos', 'exports', 'pal', 'vendor', '@types'].includes(item.name)) {
            await cp(from, to, { recursive: item.isDirectory(), preserveTimestamps: true });
        } else await symlink(from, to, item.isDirectory() ? 'dir' : 'file');
    }
    await mkdir(join(importEngine, 'editor'));
    for (const item of await readdir(join(plan.engine, 'editor'), { withFileTypes: true })) {
        if (item.name === 'library') continue;
        const from = join(plan.engine, 'editor', item.name);
        const to = join(importEngine, 'editor', item.name);
        if (item.name === 'assets') await cp(from, to, { recursive: true, preserveTimestamps: true });
        else await symlink(from, to, item.isDirectory() ? 'dir' : 'file');
    }
    GlobalPaths.enginePath = importEngine;
    provenance.importWorkspace = { project: importProject, engine: importEngine, internalAssets: 'private copied metadata + library' };
    process.chdir(importProject);

    const { CocosAPI } = cli(join(plan.cliRoot, prefix, `api/index${extension}`));
    const result = await CocosAPI.buildProject(importProject, 'web-desktop', {
        debug: true, outputName: 'web', buildPath: dirname(output),
        startScene: plan.entryScene.url, scenes: plan.scenes.map(({ url, uuid }) => ({ url, uuid })),
        skipCompressTexture: true, packAutoAtlas: false,
        packages: { 'web-desktop': { useWebGPU: false, resolution: { designWidth: plan.viewport.width, designHeight: plan.viewport.height } } },
    });
    if (result.code !== 0) throw new Error(`Cocos Web build failed: ${JSON.stringify(result)}`);
    const entry = join(output, 'index.html');
    const html = normalizePreviewHost(await readFile(entry, 'utf8'));
    if (provenance.previewHost === 'canvas-only-viewport') {
        const application = join(output, 'application.js');
        const normalized = normalizeGeneratedApplication(await readFile(join(output, 'index.js'), 'utf8'), await readFile(application, 'utf8'));
        await writeFile(application, normalized);
    }
    if (!html.includes('System.import') && !html.includes('importmap')) throw new Error('Built Web page has no supported Cocos module bootstrap');
    await cp(process.env.COCOS_PLAYTEST_RUNTIME ?? join(plan.cliRoot, 'static/playtest/runtime.mjs'), join(output, 'playtest-runtime.mjs'));
    for (const module of ['pixel-trace.mjs', 'region-evidence.mjs', 'rhi-trace.mjs']) {
        await cp(join(dirname(fileURLToPath(import.meta.url)), module), join(output, module));
    }
    await cp(join(dirname(fileURLToPath(import.meta.url)), 'boot.mjs'), join(output, 'playtest-boot.mjs'));
    await writeFile(join(output, 'playtest.build.json'), JSON.stringify(provenance, null, 2));
    await writeFile(entry, html.replace(/<\/body>/i, '<script type="module" src="./playtest-boot.mjs"></script>\n</body>'));
    console.log(JSON.stringify({ output, buildId, engineFingerprint: provenance.engineFingerprint, provenanceFile: join(output, 'playtest.build.json'), build: result }));
    process.exit(0);
} catch (error) {
    console.error(error?.stack ?? error);
    console.error('Automatic Cocos build stopped. No missing asset, script, importer or runtime was substituted.');
    process.exit(1);
}
