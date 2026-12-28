/**
 * `legalAct` answers from ONE card read. The card already carries `aliases`,
 * `citationKeys`, `canonical` and `summary`; their resolvers used to read them
 * again, and the act page asks for all four.
 */
import { ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { makeLegalResolvers } from '@/modules/legal/shell/graphql/resolvers.js';

import type { LegalActCard, LegalDocument } from '@/modules/legal/core/types.js';

const card = {
  actId: '424242',
  actType: 'lege',
  displayCitation: 'Legea nr. 17/2001',
  canonicalDocumentId: '100023',
  canonical: { documentId: '100023' },
  summary: { description: 'Rezumat' },
  aliases: ['Legea exemplu'],
  citationKeys: [{ actType: 'lege', actNumber: '17', actYear: 2001, issuerSlug: null }],
  versionCount: 2,
  amendedAfterPublication: 0,
} as unknown as LegalActCard;

type Field = (parent: unknown, args?: unknown, context?: unknown) => Promise<unknown>;

const setUp = (served: LegalActCard) => {
  const acts = {
    getActCard: vi.fn(() => Promise.resolve(ok(served))),
    canonicalDocumentsForActs: vi.fn(() =>
      Promise.resolve(ok(new Map([['424242', { documentId: '100023' } as LegalDocument]])))
    ),
    getSummary: vi.fn(() => Promise.resolve(ok({ description: 'Rezumat' }))),
  };
  const resolvers = makeLegalResolvers({
    acts: acts as never,
    graph: {} as never,
    outline: {} as never,
    render: {} as never,
    searchDeps: {} as never,
    resolveDeps: {} as never,
  }) as { Query: Record<'legalAct', Field>; LegalAct: Record<string, Field> };
  const read = async (parent: unknown): Promise<unknown[]> =>
    Promise.all(
      ['canonical', 'summary', 'aliases', 'citationKeys'].map(async (name) =>
        resolvers.LegalAct[name]?.(parent)
      )
    );
  return { acts, resolvers, read };
};

describe('the card fields of an act', () => {
  it('come from the card legalAct returned, without a second read', async () => {
    const { acts, resolvers, read } = setUp(card);
    const act = await resolvers.Query.legalAct(undefined, { actId: '424242' });

    expect(await read(act)).toEqual([
      card.canonical,
      card.summary,
      card.aliases,
      card.citationKeys,
    ]);
    expect(acts.getActCard).toHaveBeenCalledTimes(1);
    expect(acts.canonicalDocumentsForActs).not.toHaveBeenCalled();
    expect(acts.getSummary).not.toHaveBeenCalled();
  });

  it('keep the nulls of a card without a canonical document', async () => {
    const bare: LegalActCard = { ...card, canonical: null, summary: null };
    const { acts, resolvers, read } = setUp(bare);
    const act = await resolvers.Query.legalAct(undefined, { actId: '424242' });

    expect((await read(act)).slice(0, 2)).toEqual([null, null]);
    expect(acts.canonicalDocumentsForActs).not.toHaveBeenCalled();
  });

  it('are still read for an act that is not a card (a row of a list)', async () => {
    const { acts, read } = setUp(card);
    const row = { actId: card.actId, canonicalDocumentId: card.canonicalDocumentId };

    expect(await read(row)).toEqual([
      { documentId: '100023' },
      { description: 'Rezumat' },
      card.aliases,
      card.citationKeys,
    ]);
    // Aliases and citation keys share one card read.
    expect(acts.getActCard).toHaveBeenCalledTimes(1);
    expect(acts.canonicalDocumentsForActs).toHaveBeenCalledTimes(1);
  });
});
