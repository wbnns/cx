import { describe, it, expect } from 'vitest';
import { watcherTimeoutMs, DEFAULT_WATCHER_TIMEOUT_MS } from '../src/daemon/modes/watcher.js';

describe('watcherTimeoutMs', () => {
  it('defaults to 10 minutes', () => {
    expect(watcherTimeoutMs({})).toBe(DEFAULT_WATCHER_TIMEOUT_MS);
    expect(watcherTimeoutMs({ resource_limits: {} })).toBe(600_000);
  });

  it('uses resource_limits.max_duration_seconds', () => {
    expect(watcherTimeoutMs({ resource_limits: { max_duration_seconds: 5400 } })).toBe(5_400_000);
  });
});
