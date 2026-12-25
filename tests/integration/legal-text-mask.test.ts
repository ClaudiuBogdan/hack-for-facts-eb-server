/** The composed schema: every text field of the legal module's types goes through the digit mask. */
import { getNamedType, isObjectType, type GraphQLResolveInfo, type GraphQLSchema } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ACT_TEXT_KEPT_KEYS } from '@/common/privacy/act-text.js';
import { CNP_PLACEHOLDER } from '@/common/privacy/cnp.js';

import { buildAllSourcesApp } from '../fixtures/all-sources-app.js';
import { CARD, OTHER, cardStars } from '../fixtures/legal/digits.js';

import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildAllSourcesApp(true);
}, 60_000);
afterAll(async () => {
  await app.close();
});

/** Resolves every plain text field of the types `pick` accepts over a source holding `text`. */
const answers = (pick: (type: string) => boolean, text = OTHER): Map<string, unknown> => {
  const schema = (app as unknown as { graphql: { schema: GraphQLSchema } }).graphql.schema;
  const out = new Map<string, unknown>();
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || !pick(type.name)) continue;
    for (const field of Object.values(type.getFields())) {
      if (!['String', 'JSON'].includes(getNamedType(field.type).name)) continue;
      const info = { fieldName: field.name } as unknown as GraphQLResolveInfo;
      let value: unknown;
      try {
        value = field.resolve?.({ [field.name]: text }, {}, {}, info) ?? 'unwrapped';
      } catch {
        value = 'custom resolver';
      }
      // A resolver that reads the database has none here.
      if (value instanceof Promise) value.catch(() => undefined);
      else out.set(`${type.name}.${field.name}`, value);
    }
  }
  return out;
};

describe('the composed GraphQL schema', () => {
  it("masks the legal module's text fields and keeps cursors, tokens and hashes", () => {
    const legal = answers((name) => /^(?:Legal|Mo)[A-Z]/u.test(name));
    for (const [coordinate, value] of legal) {
      const field = coordinate.split('.')[1] ?? '';
      if (value === 'custom resolver') continue;
      if (ACT_TEXT_KEPT_KEYS.has(field)) expect(value, coordinate).not.toBe(CNP_PLACEHOLDER);
      else expect(value, coordinate).not.toBe('unwrapped');
      expect(ACT_TEXT_KEPT_KEYS.has(field) || value !== OTHER, coordinate).toBe(true);
    }
    for (const coordinate of [
      'LegalDocument.title',
      'LegalDocument.publicationRaw',
      'LegalSectionHit.snippet',
      'LegalActSummary.plainLanguageSummary',
      'LegalReferenceEdge.targetRaw',
      'LegalOutlineEntry.label',
      'LegalStatusEvent.evidence',
      'LegalAnalyticsAnswer.data',
      'MoActPublication.title',
      'MoLifecycleEdge.targetRaw',
    ])
      expect(legal.get(coordinate), coordinate).toBe(CNP_PLACEHOLDER);
  });
});

describe("the parliament's types", () => {
  const isParliament = (name: string): boolean => /^Parliament[A-Z]/u.test(name);

  it('serve no identity card, whichever text field holds it', () => {
    const text = `C.I. seria ${CARD}`;
    const served = answers(isParliament, text);
    const masked = `C.I. seria ${cardStars(CARD.length)}`;
    for (const [coordinate, value] of served)
      if (!ACT_TEXT_KEPT_KEYS.has(coordinate.split('.')[1] ?? ''))
        expect(value, coordinate).not.toBe('unwrapped');
    expect([...served].filter(([, value]) => value === text)).toEqual([]);
    for (const coordinate of [
      'ParliamentSpeech.title',
      'ParliamentSpeech.summary',
      'ParliamentStenogramSegment.text',
      'ParliamentStenogramSession.title',
      'ParliamentSpeechExcerpt.text',
      'ParliamentControlItem.title',
    ])
      expect(served.get(coordinate), coordinate).toBe(masked);
  });

  it('keep every other number', () => {
    const served = answers(isParliament);
    expect(served.get('ParliamentStenogramSegment.text')).toBe(OTHER);
    expect([...served].filter(([, value]) => value === CNP_PLACEHOLDER)).toEqual([]);
  });
});

describe('a search for a masked number', () => {
  const post = async (url: string, payload: object) =>
    (
      await app.inject({
        method: 'POST',
        url,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload,
      })
    ).json<{
      errors?: { message: string; extensions?: { code?: string } }[];
      result?: { structuredContent?: { errorCode?: string; error?: string } };
    }>();
  const REFUSED = /holds a number that this search does not accept/u;

  const ID = `CI seria ${CARD}`;

  it('is refused by every query of the module, before any read, and echoes nothing', async () => {
    for (const query of [
      `{ legalSearch(q: "nr ${OTHER}") { engine } }`,
      `{ legalResolve(dim: "citation", q: "${OTHER}") { label } }`,
      `{ legalAct(citation: "${OTHER}") { actId } }`,
      `{ moResolve(dim: "issuer", q: "${OTHER}") { label } }`,
      `{ legalSearch(q: "${ID}") { engine } }`,
      `{ parliamentSpeechSearch(q: "${ID}") { asOf } }`,
      `{ parliamentSpeeches(q: "${ID}") { total } }`,
    ]) {
      const { errors } = await post('/api/v1/graphql', { query });
      expect(errors?.[0]?.extensions?.code, query.slice(0, 16)).toBe('BAD_USER_INPUT');
      expect(errors?.[0]?.message).toMatch(REFUSED);
      expect(JSON.stringify(errors)).not.toContain(OTHER);
      expect(JSON.stringify(errors)).not.toContain(CARD);
    }
  });

  it("is refused by the module's tools, and by no other", async () => {
    const call = async (name: string, args: object) =>
      (
        await post('/api/v1/mcp', {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })
      ).result?.structuredContent;
    for (const [name, args] of [
      ['search_legal_acts', { q: OTHER }],
      ['get_legal_act', { citation: OTHER }],
      ['resolve_legal_filters', { dim: 'act', q: OTHER }],
      ['get_legal_node', { documentId: OTHER, path: 'art:1' }],
      ['resolve_mo_filter', { dim: 'mo_issuer', q: OTHER }],
      ['query_legal_analytics', { view: 'acts', args: { issuer: OTHER } }],
      ['search_legal_acts', { q: ID }],
      ['search_parliament_speeches', { q: ID, sort: 'best_match' }],
    ] as const) {
      const out = await call(name, args);
      expect(out, name).toMatchObject({ errorCode: 'INVALID_INPUT' });
      expect(out?.error, name).toMatch(REFUSED);
    }
    const other = await call('search_entities', { query: OTHER, q: OTHER });
    expect(other?.error ?? '').not.toMatch(REFUSED);
  });
});
