import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Kysely, PostgresDialect } from 'kysely';
import { ok } from 'neverthrow';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { searchParliamentSpeeches } from '@/modules/parliament/core/speech-search.js';
import { listParliamentStenogramSessions } from '@/modules/parliament/core/usecases.js';
import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';
import { syntheticCnp } from '../fixtures/parliament/synthetic-cnp.js';

import type {
  ParliamentRepo,
  ParliamentSpeechSearchPort,
} from '@/modules/parliament/core/ports.js';
import type { SpeechSearchInput } from '@/modules/parliament/core/speech-search-query.js';
import type { FilterInput, ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;
let db: Kysely<ProdDatabase> | undefined;
let repo: ParliamentRepo | undefined;

const keys = ['other', 'block', 'sitting', 'speech', 'quarantine', 'missing', 'second', 'first'];
const speechSearch: ParliamentSpeechSearchPort = {
  rank: async () =>
    ok({
      hits: keys.map((key) => ({
        speechKey: key,
        sessionKey: key,
        textHash: createHash('sha256').update('Stea #############').digest('hex'),
      })),
      asOf: '2026-12-22T13:00:00Z',
      stale: null,
    }),
  fragments: async (_q, page) =>
    new Map(page.map((key) => [key, '\uE000Stea\uE001 #############'])),
};

beforeAll(async () => {
  container = await startDisposablePostgres('parliament_speech_search');
  if (container === undefined) return;
  const pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 });
  db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });
  await pool.query('create schema parliament');
  await pool.query(
    readFileSync(path.resolve(__dirname, '../fixtures/parliament/parliament-lists-ddl.sql'), 'utf8')
  );
  await pool.query(`
    insert into parliament.members(mandate_key,full_name,person_id)
    values ('a','Test A',1),('b','Test B',2),('c','Test B',2);
  `);
  for (const key of keys) {
    const second = key === 'second';
    const joint = second || key === 'first';
    await pool.query(
      `
      insert into parliament.stenogram_sessions
        (session_key,chamber,session_date,source_system,availability,source_url,source_url_kind,
         segment_count,speech_count,canonical_digest,privacy_class,duplicate_group_key,is_preferred_capture)
      values ($1,$2,$3,$4,'COMPLETE','https://example.invalid/sitting','lossy_root',$8,$8,'fixture',$5,$6,$7)
    `,
      [
        key,
        joint ? 'comun' : 'senat',
        joint ? '2025-03-04' : '2026-06-05',
        second ? 'senat_stenogram' : 'cdep_stenogram',
        key === 'sitting' ? 'restricted' : 'public',
        joint ? 'pair' : null,
        joint ? !second : null,
        second || key === 'other' ? 2 : 1,
      ]
    );
    if (key !== 'missing') {
      await pool.query(
        `
        insert into parliament.speeches(speech_key,privacy_class,quarantined) values ($1,$2,$3)
      `,
        [key, key === 'speech' ? 'restricted' : 'public', key === 'quarantine']
      );
    }
    await pool.query(
      `
      insert into parliament.stenogram_segments
        (segment_key,session_key,position,segment_kind,text,text_chars,mandate_key,speech_key,
         source_url,source_url_kind,privacy_class,speaker_resolution,speaker_method,speaker_confidence,person_id)
      values ($1,$1,1,'SPEECH',$2,length($2),$3,$1,'https://example.invalid/speech','exact',$4,'resolved','fixture','exact',$5)
    `,
      [
        key,
        'Stea ' + syntheticCnp(),
        second ? 'b' : 'a',
        key === 'block' ? 'restricted' : 'public',
        second ? 2 : 1,
      ]
    );
  }
  await pool.query(`
    insert into parliament.speeches(speech_key,privacy_class)
    values ('other-c','public'),('second-a','public');
  `);
  await pool.query(
    `
    insert into parliament.stenogram_segments
      (segment_key,session_key,position,segment_kind,text,text_chars,mandate_key,speech_key,
       source_url,source_url_kind,speaker_resolution,speaker_method,speaker_confidence,person_id)
    values
      ('other-c','other',2,'SPEECH',$1,length($1),'c','other-c','https://example.invalid/c','exact','resolved','fixture','exact',2),
      ('second-a','second',2,'SPEECH',$1,length($1),'a','second-a','https://example.invalid/a','exact','resolved','fixture','exact',1)
  `,
    ['Stea ' + syntheticCnp()]
  );
  repo = makeParliamentRepo(db);
}, 120_000);

afterAll(async () => teardownDisposablePostgres(container, () => db?.destroy()));

it('rechecks block, sitting and canonical speech before paging and filters the returning rows', async ({
  skip,
}) => {
  if (repo === undefined) {
    if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
    return skip();
  }
  const deps = { repo, meili: null, speechSearch };
  const read = async (filter: SpeechSearchInput) =>
    (
      await searchParliamentSpeeches(deps, {
        q: 'stea',
        filter,
        page: { first: 3 },
      })
    )._unsafeUnwrap();
  const found = async (filter: SpeechSearchInput) =>
    (await read(filter)).edges.map((e) => e.node.segment.speechKey);
  const page = await read({ mandateKey: { in: ['a', 'b'] } });
  expect(page.edges.map((e) => e.node.segment.speechKey)).toEqual(['other', 'second', 'first']);
  expect(page.pageInfo.hasNextPage).toBe(false);
  expect(page.edges[0]?.node).toMatchObject({
    session: { sourceUrl: 'https://example.invalid/sitting', sourceUrlKind: 'lossy_root' },
    segment: { sourceUrl: 'https://example.invalid/speech', sourceUrlKind: 'exact' },
    excerpt: { text: 'Stea #############' },
  });
  expect(await found({ mandateKey: { eq: 'b' } })).toEqual(['second']);
  expect(await found({ chamber: { in: ['senat'] } })).toEqual(['other']);
  expect(
    await found({ sessionDate: { between: { from: '2025-03-04', to: '2025-03-04' } } })
  ).toEqual(['second', 'first']);
  expect(await found({ year: { in: [2024, 2026] } })).toEqual(['other']);
  expect(
    await found({
      mandateKey: { eq: 'a' },
      year: { eq: 2025 },
      sessionDate: { gte: '2025-03-01' },
      chamber: { eq: 'comun' },
    })
  ).toEqual(['first']);
});

it('rechecks each winning speech, including alternate captures and several mandates of one person', async ({
  skip,
}) => {
  if (repo === undefined) {
    if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
    return skip();
  }
  // Return even out-of-filter winners so the database checks each condition independently.
  const grouped: ParliamentSpeechSearchPort = {
    ...speechSearch,
    rank: async (q, filter, target) => {
      expect(target).toBe('sittings');
      const selected = filter.mandateKey?.in;
      const result = await speechSearch.rank(q, filter, target);
      return result.map((page) => ({
        ...page,
        hits: page.hits.map((hit) => {
          if (hit.sessionKey === 'other' && selected?.includes('c') === true) {
            return { ...hit, speechKey: 'other-c' };
          }
          if (
            hit.sessionKey === 'second' &&
            selected?.includes('a') === true &&
            !selected.includes('b')
          ) {
            return { ...hit, speechKey: 'second-a' };
          }
          return hit;
        }),
      }));
    },
  };
  const deps = { repo, meili: null, speechSearch: grouped };
  const read = async (filter: FilterInput) =>
    (
      await listParliamentStenogramSessions(deps, { q: 'stea', filter, page: { first: 100 } })
    )._unsafeUnwrap();
  const found = async (filter: FilterInput) =>
    (await read(filter)).edges.map((e) => e.node.sessionKey);
  // 'second' is marked as a copy in the table; whether it may answer is the index's rule, so a
  // sitting the index ranks stays.
  const page = await read({});
  expect(page.total).toBe(3);
  expect(page.edges.map((e) => e.node.sessionKey)).toEqual(['other', 'second', 'first']);
  for (const { node, bestSpeech } of page.edges) {
    expect(bestSpeech?.speechKey).toBe(node.sessionKey);
  }
  expect(await found({ chamber: { eq: 'senat' } })).toEqual(['other']);
  expect(
    await found({ sessionDate: { between: { from: '2025-03-04', to: '2025-03-04' } } })
  ).toEqual(['second', 'first']);
  expect(await found({ year: { in: [2024, 2026] } })).toEqual(['other']);
  expect(await found({ availability: { eq: 'PARTIAL' } })).toEqual([]);
  expect(await found({ sourceSystem: { eq: 'senat_stenogram' } })).toEqual(['second']);
  expect(await found({ mandateKey: { eq: 'b' } })).toEqual(['second']);
  expect(await found({ mandateKey: { eq: 'a' } })).toEqual(['other', 'second', 'first']);
  const person = await read({ mandateKey: { in: ['b', 'c'] } });
  expect(person.edges.map((e) => e.bestSpeech)).toMatchObject([
    { speechKey: 'other-c', mandateKey: 'c', position: 2 },
    { speechKey: 'second', mandateKey: 'b', position: 1 },
  ]);
  const combined = await read({
    chamber: { eq: 'comun' },
    year: { eq: 2025 },
    sessionDate: { gte: '2025-03-01' },
    availability: { in: ['COMPLETE'] },
    sourceSystem: { eq: 'senat_stenogram' },
    mandateKey: { eq: 'b', in: ['b', 'c'] },
    includeAlternateCaptures: { eq: true },
  });
  expect(combined.edges).toMatchObject([
    {
      node: { sessionKey: 'second' },
      bestSpeech: { speechKey: 'second', mandateKey: 'b', excerpt: { text: 'Stea #############' } },
    },
  ]);
});
