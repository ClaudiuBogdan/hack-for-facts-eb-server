/**
 * `LegalAct.gazetteLink`: the one gazette issue proven to have published an act,
 * read by act id, in one batch. `MoActPublication.issue`: the issues of a page, in one read.
 */
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeMonitorulResolvers } from '@/modules/legal/mo/graphql.js';
import { mapGazetteLink, mapIssue, type MoIssueRow } from '@/modules/legal/mo/mappers.js';
import { databaseError, type ApiError } from '@/modules/shared/index.js';

import type { LegalAct } from '@/modules/legal/core/types.js';
import type { MonitorulRepo } from '@/modules/legal/mo/ports.js';
import type { MoActPublication, MoGazetteLink, MoIssue } from '@/modules/legal/mo/types.js';
import type { GraphQLError } from 'graphql';

const issueRow: MoIssueRow = {
  mo_issue_id: '501',
  part_code: 'PI',
  mo_part: 1,
  issue_label: '14',
  issue_number: 14,
  issue_suffix: '',
  issue_year: 2015,
  issue_date: '2015-01-08',
  pdf_url: 'https://example.test/14.pdf',
  has_archive_index: true,
  has_emonitor_link: true,
  pdf_bytes: null,
  first_seen_at: '2026-01-01T00:00:00Z',
  last_seen_at: '2026-01-02T00:00:00Z',
};
const issue = mapIssue(issueRow);

interface ActFields {
  gazetteLink: (parent: LegalAct) => Promise<MoGazetteLink | null>;
}

/** The resolvers over a repo that holds these links, and the batches it was asked for. */
const actFields = (links: Record<string, MoGazetteLink>) => {
  const linkBatches: (readonly string[])[] = [];
  const repo = {
    getGazetteLinksForActs: async (ids: readonly string[]) => {
      linkBatches.push(ids);
      return ok(new Map(Object.entries(links)));
    },
  } as unknown as MonitorulRepo;
  const resolvers = makeMonitorulResolvers({
    repo,
    base: {} as never,
    coverage: {} as never,
    registry: {} as never,
  }) as { LegalAct: ActFields };
  return { fields: resolvers.LegalAct, linkBatches };
};

const act = (actId: string): LegalAct => ({ actId }) as LegalAct;

describe('LegalAct.gazetteLink', () => {
  it('serves the issue and its proof', async () => {
    const { fields } = actFields({ '7': { issue, proof: 'archive' } });
    expect(await fields.gazetteLink(act('7'))).toEqual({ issue, proof: 'archive' });
  });

  it('says when only the Portal line names the issue', async () => {
    const { fields } = actFields({ '8': { issue, proof: 'portal_line' } });
    expect((await fields.gazetteLink(act('8')))?.proof).toBe('portal_line');
  });

  it('is null for an act the repo returns no link for', async () => {
    const { fields } = actFields({});
    expect(await fields.gazetteLink(act('9'))).toBeNull();
  });

  it('reads the acts of one request in one batch', async () => {
    const { fields, linkBatches } = actFields({ '7': { issue, proof: 'archive' } });
    const [first, second] = await Promise.all([
      fields.gazetteLink(act('7')),
      fields.gazetteLink(act('9')),
    ]);
    expect(first?.proof).toBe('archive');
    expect(second).toBeNull();
    expect(linkBatches).toEqual([['7', '9']]);
  });
});

describe('MoActPublication.issue', () => {
  const issues = async (answer: Result<readonly MoIssue[], ApiError>) => {
    const reads: (readonly string[])[] = [];
    const { MoActPublication: fields } = makeMonitorulResolvers({
      repo: {
        getIssuesByIds: async (ids: readonly string[]) => {
          reads.push(ids);
          return answer;
        },
      } as unknown as MonitorulRepo,
      base: {} as never,
      coverage: {} as never,
      registry: {} as never,
    }) as {
      MoActPublication: { issue: (parent: MoActPublication) => Promise<MoIssue | null> };
    };
    const of = (moIssueId: string | null) => fields.issue({ moIssueId } as MoActPublication);
    const got = await Promise.allSettled([of('501'), of('502'), of('501'), of(null)]);
    return {
      reads,
      got: got.map((g) =>
        g.status === 'fulfilled' ? g.value : (g.reason as GraphQLError).extensions['code']
      ),
    };
  };

  it('reads the issues of a page in one read', async () => {
    expect(await issues(ok([issue]))).toEqual({
      reads: [['501', '502']],
      got: [issue, null, issue, null],
    });
  });

  it('says that the read failed, not that there is no issue', async () => {
    const { got } = await issues(err(databaseError('getIssuesByIds failed')));
    const failed = 'INTERNAL_SERVER_ERROR';
    expect(got).toEqual([failed, failed, failed, null]);
  });
});

describe('mapGazetteLink', () => {
  it('maps the two proofs and drops a row with any other value', () => {
    expect(mapGazetteLink({ ...issueRow, proof: 'archive' })).toEqual({ issue, proof: 'archive' });
    expect(mapGazetteLink({ ...issueRow, proof: 'portal_line' })?.proof).toBe('portal_line');
    expect(mapGazetteLink({ ...issueRow, proof: 'other' })).toBeNull();
    expect(mapGazetteLink({ ...issueRow, proof: null })).toBeNull();
  });
});
