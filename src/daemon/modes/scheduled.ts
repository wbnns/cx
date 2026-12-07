import { CronExpressionParser } from 'cron-parser';
import { spawnClaude } from '../../execution/claude-process.js';
import { buildContext } from '../../execution/context-builder.js';
import { appendMemoryEntry } from '../../memory/hot.js';
import { writeRunLog } from '../../storage/run-logger.js';
import { shouldCompact, compactMemory } from '../../memory/compactor.js';
import { dispatch } from '../../notifications/dispatcher.js';
import { loadSecrets } from '../../secrets/loader.js';
import { registerProcess, unregisterProcess, isRunning } from '../process-registry.js';
import { getTools, getScheduleExpression, getScheduleTimezone } from '../../core/frontmatter-accessors.js';
import type { AgentFile, DaemonAgentState, CxConfig, RunResult } from '../../types/index.js';

export function getNextRun(schedule: string, timezone?: string): Date | null {
  try {
    const options: Record<string, unknown> = {};
    if (timezone) options.tz = timezone;
    const interval = CronExpressionParser.parse(schedule, options);
    return interval.next().toDate();
  } catch {
    return null;
  }
}

export function isDue(schedule: string, lastCheck: Date, timezone?: string): boolean {
  try {
    const options: Record<string, unknown> = { currentDate: lastCheck };
    if (timezone) options.tz = timezone;
    const interval = CronExpressionParser.parse(schedule, options);
    const nextAfterLastCheck = interval.next().toDate();
    return nextAfterLastCheck <= new Date();
  } catch {
    return false;
  }
}

/**
 * True when the agent's final output ends with an `ERROR: ...` line.
 * Agents use this convention to report a failed run even though the
 * Claude process itself exited cleanly.
 */
/** Default run limit for a scheduled agent: 60 minutes. */
export const DEFAULT_SCHEDULED_TIMEOUT_MS = 3_600_000;

/**
 * Run limit for one scheduled run: `resource_limits.max_duration_seconds` from the
 * agent's frontmatter when set, else 60 minutes.
 */
export function scheduledTimeoutMs(frontmatter: { resource_limits?: { max_duration_seconds?: number } }): number {
  const s = frontmatter.resource_limits?.max_duration_seconds;
  return s && s > 0 ? Math.round(s * 1000) : DEFAULT_SCHEDULED_TIMEOUT_MS;
}

export function reportsError(output: string): boolean {
  const lines = output.trimEnd().split('\n');
  const last = lines[lines.length - 1]?.trim() ?? '';
  return last.startsWith('ERROR:');
}

export async function executeScheduledRun(
  config: CxConfig,
  agent: AgentFile,
  agentState: DaemonAgentState,
): Promise<RunResult> {
  if (isRunning(agent.frontmatter.name)) {
    throw new Error(`Agent ${agent.frontmatter.name} is already running`);
  }

  const prompt = await buildContext({
    agent,
    cxPath: config.cx_path,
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
    timeoutMs: scheduledTimeoutMs(agent.frontmatter),
  });

  if (!result.is_error && reportsError(result.result)) {
    result.is_error = true;
  }

  // Post-run tasks
  await writeRunLog(config.cx_path, agent.frontmatter, result);

  await appendMemoryEntry(config.cx_path, agent.frontmatter.name, {
    timestamp: new Date().toISOString(),
    type: 'run_result',
    content: `**Status**: ${result.is_error ? 'ERROR' : 'SUCCESS'}\n**Cost**: $${result.total_cost_usd.toFixed(4)}\n\n${result.result.slice(0, 2000)}`,
  });

  // Check compaction
  if (await shouldCompact(config.cx_path, agent.frontmatter.name)) {
    try {
      await compactMemory(config.cx_path, agent.frontmatter.name, config.claude_path);
    } catch {
      // Non-fatal
    }
  }

  // Notifications. A successful run whose result ends with NO_POST sends nothing.
  const lastLine = result.result.trimEnd().split('\n').pop()?.trim() ?? '';
  if (!result.is_error && lastLine === 'NO_POST') {
    return result;
  }
  await dispatch(config, agent.frontmatter, {
    event: result.is_error ? 'failure' : 'completion',
    agent: agent.frontmatter,
    message: result.is_error
      ? `Run failed: ${result.result.slice(-1500)}`
      : `Run completed in ${(result.duration_ms / 1000).toFixed(1)}s ($${result.total_cost_usd.toFixed(4)})\n\n${result.result.slice(0, 3000)}`,
  });

  return result;
}
