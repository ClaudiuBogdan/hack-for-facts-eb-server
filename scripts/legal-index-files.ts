/**
 * The two files the data repository needs from this one to build the legislation word index
 * (its `search-export/README.md`): both rules live here, so they are not written a second time there.
 *
 *   tsx scripts/legal-index-files.ts opening --out DIR
 *     opening.tsv       act_id, form_id: the version each act's page opens first
 *     opening.tsv.json  format, rows, sha256, read_at, server_commit
 *     Reads the database the PG* variables name, read-only, in one snapshot.
 *
 *   tsx scripts/legal-index-files.ts masks --plan DIR --out DIR
 *     masked.jsonl      the text fields the API's mask changes, per document
 *     masked.json       format, plan_digest, units_read, acts_read, changed, sha256, mask_version, server_commit
 *     Reads the plan's documents files; no database.
 *
 * Prints counts, never a text.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { parseArgs } from 'node:util';

import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';

import { ACT_TEXT_MASK_VERSION, maskActTextDeep } from '../src/common/privacy/act-text.js';
import { computeDefaultForm, type V2FormState } from '../src/modules/legal/core/v2/forms.js';
import { openingFormOf } from '../src/modules/legal/core/v2/opening-form.js';
import { readFormsForActs, toFormState } from '../src/modules/legal/shell/repo/v2/v2-reads.js';

import type { ProdDatabase } from '../src/modules/shared/index.js';

const BATCH = 1_000;
/** The documents' fields that hold text; ids, keys and digests are none. */
const TEXT_FIELDS = [
  'text',
  'heading_path',
  'act_name',
  'act_title',
  'cites_surface',
  'listing_label',
  'other_text',
] as const;

const commit = (): string => {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--untracked-files=no') !== '') {
    throw new Error('the checkout has changes: its commit would not name this code');
  }
  return git('rev-parse', 'HEAD');
};

/** One JSON line. A line reader also ends a line at U+2028 and U+2029, which JSON leaves as they are. */
const jsonLine = (value: unknown): string =>
  JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');

/** Writes lines and their sha256. */
const lineFile = (file: string) => {
  const stream = createWriteStream(file, { mode: 0o600 });
  const hash = createHash('sha256');
  return {
    write: (line: string): void => {
      hash.update(`${line}\n`, 'utf8');
      stream.write(`${line}\n`);
    },
    close: async (): Promise<string> => {
      stream.end();
      await finished(stream);
      return hash.digest('hex');
    },
  };
};

/** One JSON object. A bad line stops the run without its text: the parser's message quotes it. */
const objectOf = (text: string): Record<string, unknown> => {
  let value: unknown;
  try {
    // eslint-disable-next-line no-restricted-syntax -- our own files; caught right here
    value = JSON.parse(text);
  } catch {
    throw new Error('a line or file of the plan is not valid JSON');
  }
  if (typeof value !== 'object' || value === null) throw new Error('not a JSON object');
  return value as Record<string, unknown>;
};

const writeJson = (file: string, value: unknown): void => {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
};

const opening = async (out: string): Promise<void> => {
  const serverCommit = commit();
  const pool = new pg.Pool({
    max: 1,
    application_name: 'legal-index-files',
    options: '-c default_transaction_read_only=on -c statement_timeout=120s',
  });
  const db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });
  const counts = { default: 0, latest_available: 0, only_readable: 0, several: 0, no_text: 0 };
  const file = path.join(out, 'opening.tsv');
  const lines = lineFile(file);
  lines.write('act_id\tform_id');
  try {
    const readAt = await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const { rows } = await sql<{ at: string; ids: string[] }>`
          select to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at,
                 array(select a.act_id::text from legal_v2.acts a
                        where a.privacy_class = 'public' and not a.ended order by a.act_id) as ids
        `.execute(trx);
        const start = rows[0];
        if (start === undefined) throw new Error('no snapshot');
        for (let at = 0; at < start.ids.length; at += BATCH) {
          const ids = start.ids.slice(at, at + BATCH);
          const read = await readFormsForActs(trx, ids);
          if (read.isErr()) throw new Error(read.error.message);
          const byAct = new Map(ids.map((id) => [id, [] as V2FormState[]]));
          for (const row of read.value) byAct.get(row.act_id)?.push(toFormState(row));
          for (const [id, forms] of byAct) {
            // no day: versions dated in the future count, as on the page
            const form = openingFormOf(computeDefaultForm(id, forms, null), forms);
            if (form === null) {
              counts.no_text += 1;
              continue;
            }
            counts[form.basis] += 1;
            if (form.several) counts.several += 1;
            lines.write(`${id}\t${form.formId}`);
          }
        }
        return start.at;
      });
    const sha256 = await lines.close();
    const rows = counts.default + counts.latest_available + counts.only_readable;
    writeJson(`${file}.json`, {
      format: 'legal-opening-versions/1',
      rows,
      sha256,
      read_at: readAt,
      server_commit: serverCommit,
    });
    console.log(JSON.stringify({ rows, ...counts }));
  } finally {
    await db.destroy();
  }
};

const masks = async (plan: string, out: string): Promise<void> => {
  const serverCommit = commit();
  const planDigest = objectOf(readFileSync(path.join(plan, 'plan.json'), 'utf8'))['plan_digest'];
  if (typeof planDigest !== 'string') throw new Error('plan.json has no plan_digest');
  const lines = lineFile(path.join(out, 'masked.jsonl'));
  const read = { units: 0, acts: 0 };
  const changed: Record<string, number> = {};
  let documents = 0;
  for (const index of ['units', 'acts'] as const) {
    const input = createReadStream(path.join(plan, `${index}.docs.jsonl`), { encoding: 'utf8' });
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (line === '') continue;
      read[index] += 1;
      const doc = objectOf(line);
      const fields: Record<string, unknown> = {};
      for (const name of TEXT_FIELDS) {
        const masked = maskActTextDeep(doc[name]);
        if (masked === doc[name]) continue;
        fields[name] = masked;
        changed[`${index}.${name}`] = (changed[`${index}.${name}`] ?? 0) + 1;
      }
      if (Object.keys(fields).length === 0) continue;
      documents += 1;
      lines.write(jsonLine({ index, id: doc['_id'], fields }));
    }
  }
  writeJson(path.join(out, 'masked.json'), {
    format: 'legal-masked-fields/1',
    plan_digest: planDigest,
    units_read: read.units,
    acts_read: read.acts,
    changed: documents,
    sha256: await lines.close(),
    mask_version: ACT_TEXT_MASK_VERSION,
    server_commit: serverCommit,
  });
  console.log(JSON.stringify({ read, documents, changed }));
};

const main = async (): Promise<void> => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, plan: { type: 'string' } },
  });
  const [command] = positionals;
  if (values.out !== undefined && command === 'opening') return opening(values.out);
  if (values.out !== undefined && values.plan !== undefined && command === 'masks') {
    return masks(values.plan, values.out);
  }
  throw new Error('usage: legal-index-files.ts opening --out DIR | masks --plan DIR --out DIR');
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'failed');
  process.exitCode = 1;
});
