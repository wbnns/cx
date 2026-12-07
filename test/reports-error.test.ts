import { describe, it, expect } from 'vitest';
import { reportsError } from '../src/daemon/modes/scheduled.js';

describe('reportsError', () => {
  it('detects a final ERROR: line', () => {
    expect(reportsError('Summary\n\nERROR: git clone failed (exit 128)')).toBe(true);
  });

  it('ignores trailing whitespace after the ERROR: line', () => {
    expect(reportsError('Summary\nERROR: push failed\n\n  ')).toBe(true);
  });

  it('ignores ERROR: lines that are not last', () => {
    expect(reportsError('ERROR: retried\nRecovered, all good')).toBe(false);
  });

  it('returns false for normal output', () => {
    expect(reportsError('Upstream sync: no changes.')).toBe(false);
    expect(reportsError('')).toBe(false);
  });
});
