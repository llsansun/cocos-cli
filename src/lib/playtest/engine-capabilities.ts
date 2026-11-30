import { lstat, readFile } from 'node:fs/promises';
import type { Command } from 'commander';

type JsonObject = Record<string, unknown>;
interface Capability {
    id: string;
    tool: string;
    description: string;
    tags: readonly string[];
    inputs: readonly string[];
    requires: readonly string[];
    result: string;
    mutates: 'none' | 'opened-scene' | 'project-assets';
}

const openedScene = ['Cocos CLI MCP attached to the candidate project', 'Intended scene or Prefab open'] as const;
const catalog: readonly Capability[] = [
    { id: 'cocos.scene.open@1', tool: 'scene-open', description: 'Open a scene or Prefab for authoring',
        tags: ['scene', 'prefab', 'ui', '场景', '预制体'], inputs: ['options.dbURLOrUUID'],
        requires: ['Cocos CLI MCP attached to the candidate project', 'Scene or Prefab asset resolves in AssetDB'],
        result: 'Opened scene or Prefab identity', mutates: 'none' },
    { id: 'cocos.scene.create-by-asset@1', tool: 'scene-create-node-by-asset', description: 'Create a scene node from a project asset such as a Prefab',
        tags: ['prefab', 'ui', 'modal', 'instantiate', 'dialog', '预制体', '弹窗'],
        inputs: ['options.path', 'options.dbURL', 'options.name?', 'options.workMode?'],
        requires: [...openedScene, 'AssetDB URL resolves'], result: 'Created node details and path', mutates: 'opened-scene' },
    { id: 'cocos.scene.create-by-type@1', tool: 'scene-create-node-by-type', description: 'Create a node of a supported type in the scene',
        tags: ['node', 'ui', 'modal', 'dialog', '节点', '弹窗'],
        inputs: ['options.path', 'options.nodeType', 'options.name?', 'options.workMode?'],
        requires: openedScene, result: 'Created node details and path', mutates: 'opened-scene' },
    { id: 'cocos.scene.add-component@1', tool: 'scene-add-component', description: 'Attach a built-in or project component to an existing node',
        tags: ['component', 'ui', 'interaction', 'button', '组件', '交互', '按钮'],
        inputs: ['addComponentInfo.nodePath', 'addComponentInfo.component'],
        requires: [...openedScene, 'Node and component resolve'], result: 'Added component details', mutates: 'opened-scene' },
    { id: 'cocos.scene.set-component-properties@1', tool: 'scene-set-component-property', description: 'Set selected component properties',
        tags: ['component', 'properties', 'ui', 'text', 'label', '布局', '文字'],
        inputs: ['setPropertyOptions.componentPath', 'setPropertyOptions.properties'],
        requires: [...openedScene, 'Component path and writable properties resolve'], result: 'Property update result', mutates: 'opened-scene' },
    { id: 'cocos.scene.save@1', tool: 'scene-save', description: 'Save the opened scene or Prefab into project assets',
        tags: ['scene', 'prefab', 'save', '持久化', '保存'], inputs: [],
        requires: openedScene, result: 'Saved asset receipt', mutates: 'project-assets' },
];

function object(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toolCall(name: string, definition?: JsonObject) {
    return { transport: 'mcp' as const, method: 'tools/call' as const, name,
        ...(object(definition?.inputSchema) && { inputSchema: definition.inputSchema }),
        ...(object(definition?.outputSchema) && { outputSchema: definition.outputSchema }),
    };
}

/** Uses the advertised tool list from the selected server when it is available. */
export function queryEngineCapabilities({ query, tools }: { query?: string; tools?: unknown } = {}) {
    const terms = query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    let advertised: Map<string, JsonObject> | undefined;
    if (tools !== undefined) {
        const list = object(tools) && object(tools.result) ? tools.result : tools;
        if (!object(list) || !Array.isArray(list.tools) || !list.tools.every((tool) => object(tool) && typeof tool.name === 'string')) {
            throw new Error('Expected a Cocos CLI MCP tools/list result');
        }
        advertised = new Map(list.tools.map((tool) => [tool.name, tool]));
    }
    const capabilities = catalog.filter(({ id, tool, description, tags }) => (!advertised || advertised.has(tool))
        && terms.every((term) => [id, tool, description, ...tags].some((entry) => entry.toLowerCase().includes(term))));
    const curated = new Set(catalog.map(({ tool }) => tool));
    const otherTools = advertised && terms.length ? [...advertised].filter(([name, { title, description }]) => !curated.has(name)
        && terms.every((term) => [name, title, description].some((entry) => typeof entry === 'string' && entry.toLowerCase().includes(term)))) : undefined;
    return {
        schemaVersion: 1,
        host: 'cocos-cli-editor',
        availability: advertised ? 'advertised-by-host' : 'source-registered',
        capabilities: capabilities.map(({ tool, ...entry }) => ({ ...entry, call: toolCall(tool, advertised?.get(tool)) })),
        ...(otherTools && {
            otherTools: otherTools.slice(0, 12).map(([name, entry]) => ({
                ...(typeof entry.title === 'string' && { title: entry.title.slice(0, 300) }),
                ...(typeof entry.description === 'string' && { description: entry.description.slice(0, 1200) }),
                call: toolCall(name, entry),
            })),
            otherToolsTruncated: otherTools.length > 12,
        }),
    };
}

export function registerEngineCapabilityCommand(program: Command): void {
    program.command('playtest-capabilities')
        .description('Search Cocos authoring operations independently of game effect acceptance')
        .option('--query <text>', 'Operation name, stable ID, or search words')
        .option('--tools-file <path>', 'Saved tools/list response from the selected Cocos CLI MCP host')
        .action(async ({ query, toolsFile }: { query?: string; toolsFile?: string }) => {
            try {
                let tools: unknown;
                if (toolsFile !== undefined) {
                    const info = await lstat(toolsFile);
                    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error('tools-file must be a regular file of at most 8 MiB');
                    tools = JSON.parse(await readFile(toolsFile, 'utf8'));
                }
                console.log(JSON.stringify(queryEngineCapabilities({ query, tools }), null, 2));
            } catch (error) {
                console.error(error instanceof Error ? error.message : String(error));
                process.exitCode = 2;
            }
        });
}
