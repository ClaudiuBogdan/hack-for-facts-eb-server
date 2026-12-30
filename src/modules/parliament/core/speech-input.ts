/**
 * Normalize a member-speech `q`: trim, LOWER-CASE, and treat empty as ABSENT
 * (undefined). Pure + idempotent — the resolver threads the SAME normalized value into
 * both the repo call and the connection's cursor fhash so paging never mismatches on
 * the search term. Lower-casing is load-bearing for cursor identity: the predicate is
 * `ILIKE` (case-insensitive), so 'Lege' and 'lege' are the SAME effective query and
 * MUST share the fhash — normalizing to one canonical form guarantees they do.
 */
export const normalizeSpeechQ = (q: string | null | undefined): string | undefined => {
  if (q === null || q === undefined) return undefined;
  const t = q.trim().toLowerCase();
  return t === '' ? undefined : t;
};

/** Parse 'YYYY-MM-DD' to a UTC epoch-day integer; null when malformed/impossible. */
export const utcEpochDay = (s: unknown): number | null => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(s)) return null;
  const [y = 0, m = 0, d = 0] = s.split('-').map(Number);
  const ms = Date.UTC(y, m - 1, d);
  const dt = new Date(ms);
  // Round-trip check rejects impossible dates ('2026-02-30' would roll to March).
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return ms / 86_400_000;
};

/**
 * Cardinality cap on `mandateKey` values (eq + in, deduped). Each mandate is a
 * bounded index slice (median 72 turns, worst ~35k), so a HANDFUL of mandates is
 * still bounded — but an uncapped `in:` list would let a caller reassemble a
 * near-global scan out of thousands of "bounds" (codex round-3 MAJOR).
 */
export const SPEECHES_MANDATE_KEYS_MAX = 20;
/** Length cap of one mandate key in the ranked search; the longest has 11 characters. */
export const SPEECH_SEARCH_MANDATE_KEY_MAX = 64;
