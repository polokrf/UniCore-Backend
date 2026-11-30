import { describe, expect, it } from 'vitest';
import {
  parseBkashDate,
  tryParseBkashDate,
} from '../../src/utils/parseBikashDate';

describe('bKash date parsing', () => {
  it('parses the documented GMT+offset format', () => {
    const parsed = tryParseBkashDate('2026-11-30T12:34:56:789 GMT+0600');

    expect(parsed?.toISOString()).toBe('2026-11-30T06:34:56.789Z');
  });

  it('parses standard ISO dates for compatibility', () => {
    const parsed = tryParseBkashDate('2026-11-30T00:00:00.000Z');

    expect(parsed?.toISOString()).toBe('2026-11-30T00:00:00.000Z');
  });

  it('returns null for missing or invalid values', () => {
    expect(tryParseBkashDate()).toBeNull();
    expect(tryParseBkashDate('not-a-date')).toBeNull();
  });

  it('falls back to the current time in the backward-compatible wrapper', () => {
    const before = Date.now();
    const parsed = parseBkashDate('not-a-date');
    const after = Date.now();

    expect(parsed.getTime()).toBeGreaterThanOrEqual(before);
    expect(parsed.getTime()).toBeLessThanOrEqual(after);
  });
});
