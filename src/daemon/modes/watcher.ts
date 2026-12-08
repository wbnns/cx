import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnClaude } from '../../execution/claude-process.js';
import { buildContext } from '../../execution/context-builder.js';
import { appendMemoryEntry } from '../../memory/hot.js';
import { writeRunLog } from '../../storage/run-logger.js';
import { dispatch } from '../../notifications/dispatcher.js';
import { loadSecrets } from '../../secrets/loader.js';
import { getWatchersDir } from '../../core/paths.js';
import { getWatchScript, getTools } from '../../core/frontmatter-accessors.js';
import { reportsError } from './scheduled.js';
import type { AgentFile, DaemonAgentState, CxConfig } from '../../types/index.js';

const MAX_CONSECUTIVE_FAILURES = 3;
const SCRIPT_TIMEOUT_MS = 30000;

/** Default run limit for a watcher-triggered run: 10 minutes. */
export const DEFAULT_WATCHER_TIMEOUT_MS = 600_000;

/**
 * Run limit for one watcher-triggered run: `resource_limits.max_duration_seconds` from
 * the agent's frontmatter when set, else 10 minutes.
 */
export function watcherTimeoutMs(frontmatter: { resource_limits?: { max_duration_seconds?: number } }): number {
  const s = frontmatter.resource_limits?.max_duration_seconds;
  return s && s > 0 ? Math.round(s * 1000) : DEFAULT_WATCHER_TIMEOUT_MS;
}

export interface WatcherResult {
  triggered: boolean;
  context?: Record<string, unknown>;
  error?: string;
}

export async function runWatcherCheck(
  cxPath: string,
  agent: AgentFile,
): Promise<WatcherResult> {
  const scriptName = getWatchScript(agent.frontmatter);
  if (!scriptName) throw new Error('No watcher script configured');

  const scriptPath = join(getWatchersDir(cxPath), scriptName);
  // Resolve from process.argv[1] (the daemon entry point at dist/daemon/index.js)
  // so this works regardless of whether tsup chunks this code or inlines it.
  const distRoot = dirname(dirname(realpathSync(process.argv[1])));
  const harnessPath = join(distRoot, 'daemon', 'watcher-harness.js');

  const secrets = await loadSecrets(agent.frontmatter.env_ref);

  return new Promise<WatcherResult>((resolve) => {
    const child = fork(harnessPath, [scriptPath], {
      timeout: SCRIPT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        ...secrets,
        CX_WATCHER_CONFIG: JSON.stringify({
          agent_name: agent.frontmatter.name,
          last_check: new Date().toISOString(),
        }),
      },
    });

    let stdout = '';
    child.stdout?.on('data', (data: Buffer) => { stdout += data.toString(); });

    child.on('message', (msg: unknown) => {
      resolve(msg as WatcherResult);
    });

    child.on('exit', (code) => {
      if (code !== 0) {
        resolve({ triggered: false, error: `Script exited with code ${code}: ${stdout}` });
      }
    });

    child.on('error', (err) => {
      resolve({ triggered: false, error: err.message });
    });

    setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ triggered: false, error: 'Script timed out' });
    }, SCRIPT_TIMEOUT_MS);
  });
}

function resolveVar(name: string, context: Record<string, unknown>): unknown {
  let current: unknown = context;
  for (const key of name.split('.')) {
    if (current == null || typeof current !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

const COMPARISON_RE = /^([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*(==|!=|>=|<=|>|<)\s*(.+)$/;

export function evaluateTriggerCondition(
  condition: string,
  context: Record<string, unknown>,
): boolean {
  if (!condition) return true; // No condition = always trigger
  try {
    const trimmed = condition.trim();
    const match = trimmed.match(COMPARISON_RE);
    if (match) {
      const left = resolveVar(match[1], context);
      const rawRight = match[3].trim();
      const right = Number(rawRight);
      if (Number.isNaN(right)) return false;
      switch (match[2]) {
        case '>':  return Number(left) > right;
        case '>=': return Number(left) >= right;
        case '<':  return Number(left) < right;
        case '<=': return Number(left) <= right;
        case '==': return Number(left) === right;
        case '!=': return Number(left) !== right;
        default: return false;
      }
    }
    // Single variable — truthy check
    if (/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/.test(trimmed)) {
      return Boolean(resolveVar(trimmed, context));
    }
    return false;
  } catch {
    return false;
  }
}

export function isInCooldown(agentState: DaemonAgentState): boolean {
  if (!agentState.cooldown_until) return false;
  return new Date(agentState.cooldown_until) > new Date();
}

export async function executeWatcherRun(
  config: CxConfig,
  agent: AgentFile,
  agentState: DaemonAgentState,
  watcherContext?: string,
): Promise<void> {
  const prompt = await buildContext({
    agent,
    cxPath: config.cx_path,
    watcherContext,
    includeArchives: true,
  });

  const env = await loadSecrets(agent.frontmatter.env_ref);

  const result = await spawnClaude({
    claudePath: config.claude_path,
    prompt,
    model: agent.frontmatter.model ?? config.default_model,
    tools: getTools(agent.frontmatter),
    mcpConfigPath: agent.frontmatter.mcp_config,
    env,
    timeoutMs: watcherTimeoutMs(agent.frontmatter),
  });

  if (!result.is_error && reportsError(result.result)) {
    result.is_error = true;
  }

  await writeRunLog(config.cx_path, agent.frontmatter, result);

  await appendMemoryEntry(config.cx_path, agent.frontmatter.name, {
    timestamp: new Date().toISOString(),
    type: 'run_result',
    content: `**Triggered by watcher**\n**Status**: ${result.is_error ? 'ERROR' : 'SUCCESS'}\n**Cost**: $${result.total_cost_usd.toFixed(4)}\n\n${result.result.slice(0, 2000)}`,
  });

  // Deduplicate notifications: skip dispatch if result is identical to previous run
  const resultHash = createHash('sha256').update(result.result).digest('hex');
  const isDuplicate = agentState._lastResultHash === resultHash;
  agentState._lastResultHash = resultHash;

  if (isDuplicate && !result.is_error) {
    return; // Skip duplicate notification
  }

  await dispatch(config, agent.frontmatter, {
    event: result.is_error ? 'failure' : 'completion',
    agent: agent.frontmatter,
    message: result.is_error
      ? `Watcher run failed: ${result.result.slice(0, 200)}`
      : `Watcher run completed ($${result.total_cost_usd.toFixed(4)})\n\n${result.result.slice(0, 3000)}`,
  });
}
