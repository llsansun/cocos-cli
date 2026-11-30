const { readFile, realpath, stat } = require('node:fs/promises');
const { homedir } = require('node:os');
const { isAbsolute, join, relative } = require('node:path');
const vscode = require('vscode');
const { PlaytestJobs, resolveCli } = require('./runner.cjs');

const TOOL = 'cocos_pink_playtest';

async function activeProject() {
    if (!vscode.workspace.isTrusted) throw new Error('This Cocos workspace must be trusted before running Playtest.');
    const folders = vscode.workspace.workspaceFolders || [];
    const editor = vscode.window.activeTextEditor?.document.uri;
    const folder = folders.length === 1 ? folders[0] : editor && vscode.workspace.getWorkspaceFolder(editor);
    if (folder?.uri.scheme !== 'file') {
        throw new Error('Open a local Cocos project, or focus a file in the intended project within this window.');
    }
    return realpath(folder.uri.fsPath);
}

async function pinkSettings(directory) {
    try {
        return JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw error;
    }
}

function catalogEngine(user, local) {
    const type = local['cocos.engine.type'] || user['cocos.engine.type'] || 'official';
    const catalog = user[type === 'custom' ? 'cocos.customEngine' : 'cocos.officialEngine'];
    const name = local['cocos.engine.dirName'] || user['cocos.engine.dirName'];
    if (isAbsolute(catalog || '') && typeof name === 'string' && /^[a-zA-Z0-9._-]+$/.test(name) && name !== '.' && name !== '..') {
        return join(catalog, name);
    }
}

async function configuredCli(project) {
    const cfg = vscode.workspace.getConfiguration('cocosPlaytest', vscode.Uri.file(project));
    const [user, local] = await Promise.all([pinkSettings(join(homedir(), '.pink')), pinkSettings(join(project, '.pink'))]);
    const engine = local['cocos.enginePath'] || user['cocos.enginePath'] || catalogEngine(user, local);
    const cliRoot = cfg.get('cliRoot') || engine;
    const explicitPath = cfg.get('enginePath');
    const enginePath = explicitPath || (engine && join(engine, 'packages', 'engine'));
    if (enginePath && engine) {
        const enginePackage = join(enginePath, 'package.json');
        if (!await stat(enginePackage).then((entry) => entry.isFile(), () => false)) {
            throw new Error(`PinK's selected engine is not an SDK with packages/engine: ${engine}`);
        }
    }
    return resolveCli(cliRoot, cfg.get('nodePath'), enginePath);
}

function activate(context) {
    const jobs = new PlaytestJobs(context.globalStorageUri.fsPath);
    const output = vscode.window.createOutputChannel('Cocos Playtest');
    context.subscriptions.push(jobs, output);
    context.subscriptions.push(vscode.lm.registerTool(TOOL, {
        prepareInvocation({ input }) {
            return {
                invocationMessage: input.action === 'start' ? '启动 Cocos 试玩并采集结构化数据' : '处理 Cocos 试玩请求',
            };
        },
        async invoke({ input }, token) {
            const project = await activeProject();
            let result;
            if (input.action === 'start') {
                const cli = await configuredCli(project);
                if (token.isCancellationRequested) throw new Error('Playtest cancelled.');
                result = await jobs.start(project, cli, input);
                output.appendLine(`Started ${result.jobId} in ${project} with Cocos ${cli.engineVersion}, CLI ${cli.cliVersion}.`);
            } else {
                const job = jobs.get(input.jobId, project);
                switch (input.action) {
                case 'next': result = await jobs.next(job, token); break;
                case 'read': result = await jobs.read(job, input); break;
                case 'submit': result = await jobs.submit(job, input); break;
                case 'cancel': result = jobs.cancel(job); break;
                default: throw new Error('Unsupported Playtest action.');
                }
                if (result.phase && result.phase !== 'pending') {
                    output.appendLine(`${job.id}: ${result.phase} ${result.status || result.round || ''}`.trim());
                }
            }
            return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(result))]);
        },
    }));
    output.appendLine('Cocos Playtest /playtest tool registered.');
}

module.exports = { activate };
