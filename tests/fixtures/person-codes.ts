/**
 * Codes on the platform's list of persons' codes (`core.person_codes`), for a throwaway database
 * with the real schema. The list is a view over the evidence for each code: a code is on it while
 * one of its entries is not taken back. A schema from before the list gets a stand-in with its one
 * column.
 */
type Query = (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>;

const ENTRY = `insert into core.person_evidence
    (code, reason, source, source_ref, rule, marker, since)
  values ($1, 'practice_marker', 'pnrr', 'fixture', 'practice/1', '1 cabinet individual', '2026-01-01')
  returning evidence_id::text as id`;

export const seedPersonCodes = async (
  q: Query,
  codes: { readonly listed: readonly string[]; readonly takenBack?: readonly string[] }
): Promise<void> => {
  const [found] = await q(
    `select to_regclass('core.person_codes')::text as list,
            to_regclass('core.person_evidence')::text as evidence`
  );
  if (found?.['list'] === null) {
    await q(`create table core.person_codes (code text primary key)`);
    for (const code of codes.listed) await q(`insert into core.person_codes values ($1)`, [code]);
    return;
  }
  if (found?.['evidence'] === null) {
    throw new Error('core.person_codes exists, but not what it is made of: seed it by its source');
  }
  for (const code of codes.listed) await q(ENTRY, [code]);
  for (const code of codes.takenBack ?? []) {
    const [entry] = await q(ENTRY, [code]);
    await q(
      `insert into core.person_evidence (code, reason, source, source_ref, since, lifts)
       values ($1, 'lifted', 'hand', 'fixture', '2026-01-02', $2::bigint)`,
      [code, entry?.['id']]
    );
  }
};
