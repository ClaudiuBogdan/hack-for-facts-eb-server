/** The assistants' look-up says how many matches it gives, and when there may be more. */
import { ok } from 'neverthrow';
import { expect, it } from 'vitest';

import { makePnrrMcpTools } from '@/modules/pnrr/shell/mcp/tools.js';

import type { PnrrRepository } from '@/modules/pnrr/core/ports.js';

const summaryOf = async (hits: number, limit: number): Promise<string> => {
  const repo = {
    getCurrentRelease: async () => ok({ releaseId: 'r', state: 'served', lanes: [] }),
    resolveDimension: async (dim: string, _q: string, most: number) =>
      ok(
        Array.from({ length: Math.min(hits, most) }, (_, n) => ({
          dim,
          value: `C${String(n + 1)}`,
          label: 'Componenta',
          score: null,
        }))
      ),
  } as unknown as PnrrRepository;
  const tool = makePnrrMcpTools({ repo, clientBaseUrl: 'https://example.ro' }).find(
    ({ name }) => name === 'resolve_pnrr_filters'
  );
  const out = await tool?.handler({ dim: 'component', q: 'comp', limit });
  return (out as { summary: string }).summary;
};

it('counts all matches while they fit, and says "the first" once the limit is reached', async () => {
  expect(await summaryOf(3, 10)).toBe('Found 3 match(es) for «comp» as component.');
  expect(await summaryOf(30, 10)).toBe(
    'The first 10 match(es) for «comp» as component; there may be more.'
  );
});
