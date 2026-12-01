import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { noticesShown, noticesStillNewer } from '@/modules/legal/core/v2/notices.js';
import { makeLegalResolvers } from '@/modules/legal/shell/graphql/resolvers.js';

import type { LegalActsRepo } from '@/modules/legal/core/ports.js';
import type { LegalAct, LegalActNotice } from '@/modules/legal/core/types.js';

const notice = (over: Partial<LegalActNotice> = {}): LegalActNotice => ({
  kind: 'newer_version_not_served',
  portalUrl: 'https://legislatie.just.ro/Public/DetaliiDocumentAfis/1',
  pageId: '1',
  documentId: null,
  newestListedDate: '2026-08-08',
  newestListedLabel: null,
  newerVersions: 2,
  ...over,
});
const differs = notice({ kind: 'text_may_differ', newestListedDate: null, newerVersions: null });

describe('noticesShown (owner, 2026-11-29: newer_version_not_served only beside newerNotAvailable 0)', () => {
  it('shows the newer-version notice only when the count is exactly 0', () => {
    expect(noticesShown([notice(), differs], 0)).toEqual([notice(), differs]);
    expect(noticesShown([notice(), differs], 2)).toEqual([differs]);
    expect(noticesShown([notice(), differs], null)).toEqual([differs]);
    expect(noticesShown([notice(), differs], undefined)).toEqual([differs]);
  });

  it('reads no notices as none', () => {
    expect(noticesShown(undefined, 0)).toEqual([]);
  });
});

describe('noticesStillNewer (Sol review of 992021de8, finding 5)', () => {
  it('drops a newer-version notice once a readable form is dated on or after its date', () => {
    expect(noticesStillNewer([notice(), differs], '2026-08-08')).toEqual([differs]);
    expect(noticesStillNewer([notice(), differs], '2026-09-01')).toEqual([differs]);
  });

  it('keeps it while the newest readable form is older, unknown, or the notice has no date', () => {
    expect(noticesStillNewer([notice()], '2026-05-08')).toEqual([notice()]);
    expect(noticesStillNewer([notice()], null)).toEqual([notice()]);
    expect(noticesStillNewer([notice({ newestListedDate: null })], '2026-09-01')).toHaveLength(1);
  });
});

describe('one default-form selection per GraphQL node (Sol round 2 of ba76d604, blocker 2)', () => {
  it('serves newerNotAvailable and notices from one selection when a load commits between the reads', async () => {
    let reads = 0;
    const acts = {
      // Each selection read sees a later state: one newer version first, none once a load has committed.
      defaultSelectionsForActs: (ids: readonly string[]) => {
        reads += 1;
        const newerNotAvailable = reads === 1 ? 1 : 0;
        return Promise.resolve(
          ok(
            new Map(
              ids.map((id) => [
                id,
                {
                  canonical: null,
                  defaultForm: {
                    newerNotAvailable,
                    posture: null,
                    orderReviewed: null,
                    chosenFormId: null,
                    latestAvailableFormId: null,
                  },
                },
              ])
            )
          )
        );
      },
      getActCard: () => Promise.resolve(ok({ notices: [notice()] })),
    } as unknown as LegalActsRepo;
    const resolvers = makeLegalResolvers({
      acts,
      graph: {} as never,
      outline: {} as never,
      render: {} as never,
      searchDeps: {} as never,
      resolveDeps: {} as never,
    }) as { LegalAct: Record<string, (parent: LegalAct) => unknown> };
    // a list node: a plain legal_v2 act, not a card
    const node = { actId: '7', bridged: true } as unknown as LegalAct;
    const [count, shown] = await Promise.all([
      resolvers.LegalAct['newerNotAvailable']?.(node),
      resolvers.LegalAct['notices']?.(node),
    ]);
    expect(reads).toBe(1);
    expect((shown as LegalActNotice[]).some((n) => n.kind === 'newer_version_not_served')).toBe(
      count === 0
    );
  });
});
