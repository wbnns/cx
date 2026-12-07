import { describe, it, expect } from 'vitest';
import { scheduledTimeoutMs, DEFAULT_SCHEDULED_TIMEOUT_MS } from '../src/daemon/modes/scheduled.js';

describe('scheduledTimeoutMs', () => {
  it('defaults to 60 minutes', () => {
    expect(scheduledTimeoutMs({})).toBe(DEFAULT_SCHEDULED_TIMEOUT_MS);
    expect(scheduledTimeoutMs({ resource_limits: {} })).toBe(3_600_000);
  });

  it('uses resource_limits.max_duration_seconds', () => {
    expect(scheduledTimeoutMs({ resource_limits: { max_duration_seconds: 7200 } })).toBe(7_200_000);
  });
});
