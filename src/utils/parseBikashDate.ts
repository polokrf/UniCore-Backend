const BKASH_DATE_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}):(\d{3})\s*GMT([+-]\d{2})(\d{2})$/;

const parseDocumentedBkashDate = (dateStr: string): Date | null => {
  const match = dateStr.match(BKASH_DATE_PATTERN);
  if (!match) return null;

  const [, base, ms, tzHour, tzMin] = match;
  const parsed = new Date(`${base}.${ms}${tzHour}:${tzMin}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Strict helper for callers that must supply their own trusted fallback time.
 * Accepts bKash's documented `YYYY-MM-DDTHH:mm:ss:SSS GMT+HHMM` format and
 * returns null for missing or invalid input instead of silently using "now".
 */
export const tryParseBkashDate = (dateStr?: string): Date | null => {
  if (!dateStr) return null;

  const documented = parseDocumentedBkashDate(dateStr);
  if (documented) return documented;

  // Still accept other standard, parseable date strings for compatibility.
  const fallback = new Date(dateStr);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
};

/**
 * Backward-compatible wrapper. Prefer {@link tryParseBkashDate} when a wrong
 * timestamp is worse than an explicit fallback supplied by the caller.
 */
export const parseBkashDate = (dateStr?: string): Date =>
  tryParseBkashDate(dateStr) ?? new Date();
