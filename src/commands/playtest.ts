import { BaseCommand } from './base';
import { runPlaytest } from '../lib/playtest';
import { runPlaytestIntent } from '../lib/playtest/intent';
import { resumePlaytestIntent } from '../lib/playtest/resume';
import { registerEngineCapabilityCommand } from '../lib/playtest/engine-capabilities';
import { readFile } from 'node:fs/promises';
export class PlaytestCommand extends BaseCommand {
    register(): void {
        registerEngineCapabilityCommand(this.program);
        this.program.command('playtest')
            .description('Build a game, replay structured goals, and optionally iterate source repairs with an Agent')
            .requiredOption('-j, --project <path>', 'Existing Cocos game project')
            .option('--playtest-config <path>', 'Trusted project build and source-edit contract')
            .option('--resume <path>', 'Resume an unsuccessful intent run with its identical locked goal')
            .option('--request <text>', 'Natural-language game intent, planned by the connected Agent before acceptance')
            .option('--planning-timeout <ms>', 'Agent goal-planning timeout, default 600000 ms')
            .option('--request-file <path>', 'UTF-8 file containing the game intent')
            .option('--plan-effect', 'Plan a player-facing effect from an intent and an independent requirement manifest')
            .option('--requirements-file <path>', 'JSON requirement manifest for an intent run')
            .option('--goal <path>', 'Structured goal JSON, locked for the entire run')
            .option('--effect <path>', 'Player-facing effect contract JSON, locked for the entire run')
            .requiredOption('--output <path>', 'New directory for build/source/verification evidence')
            .option('--engine <path>', 'Cocos engine checkout for automatic project builds')
            .option('--scene <path-or-uuid>', 'Entry scene override for automatic discovery')
            .option('--inspect', 'Build and collect automatic runtime data without accepting a task goal')
            .option('--seed <integer>', 'Inspection random seed; acceptance seeds are stored in the goal')
            .option('--viewport <width>x<height>', 'Inspection viewport, default 1280x720')
            .option('--iterate', 'Accept version-checked source edits from a connected repair Agent')
            .option('--repair-context <mode>', 'Repair context format: full or focused')
            .option('--mailbox <path>', 'Private directory exchanging request-N.json and response-N.json')
            .option('--max-rounds <number>', 'Maximum build and verification rounds', '6')
            .action(async (options: any) => {
            try {
                const viewport = options.viewport ? /^(\d+)x(\d+)$/.exec(options.viewport) : undefined;
                if (options.viewport && !viewport) throw new Error('viewport must be WIDTHxHEIGHT');
                if (options.request !== undefined && options.requestFile !== undefined) throw new Error('Choose request or request-file');
                if (options.requirementsFile !== undefined && (options.resume || (options.request === undefined && options.requestFile === undefined))) {
                    throw new Error('requirements-file requires a new --request or --request-file run');
                }
                const request = options.requestFile ? await readFile(options.requestFile, 'utf8') : options.request;
                const args = { ...options, planningTimeoutMs: options.planningTimeout === undefined ? undefined : Number(options.planningTimeout), seed: options.seed === undefined ? undefined : Number(options.seed), viewport: viewport ? { width: Number(viewport[1]), height: Number(viewport[2]) } : undefined, config: options.playtestConfig, maxRounds: Number(options.maxRounds) };
                if (options.resume && request !== undefined) throw new Error('Resume cannot change the original request');
                if (options.effect && (request !== undefined || options.resume || options.inspect || options.goal)) throw new Error('effect requires a standalone effect acceptance run');
                if (options.planEffect && (request === undefined || !options.requirementsFile || options.resume || options.effect || options.goal || options.inspect)) {
                    throw new Error('plan-effect requires a new --request or --request-file run with --requirements-file');
                }
                const result = options.resume ? await resumePlaytestIntent(args) : request === undefined ? await runPlaytest(args) : await runPlaytestIntent({ ...args, request });
                console.log(JSON.stringify({ status: result.status, ...(result.effectStatus && { effectStatus: result.effectStatus }), rounds: result.rounds.length, reason: result.reason, output: options.output }));
                process.exitCode = ['passed', 'observed'].includes(result.status) ? 0 : result.status === 'error' ? 2 : 1;
            }
            catch (error: any) {
                console.error(`Playtest failed: ${error.message}`);
                process.exitCode = 2;
            }
        });
    }
}
