import { describe, expect, it } from 'vitest';

import { noticesShown, noticesStillNewer } from '@/modules/legal/core/v2/notices.js';

import type { LegalActNotice } from '@/modules/legal/core/types.js';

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
