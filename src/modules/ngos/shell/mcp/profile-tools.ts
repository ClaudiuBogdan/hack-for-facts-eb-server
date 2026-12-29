import { z } from 'zod';

import { GRAPHQL_ERROR_CODE, type KernelMcpTool } from '@/modules/shared/index.js';

import { ngoProfileLink } from './profile-links.js';
import { getNgoProfileOverview } from '../../core/usecases.js';

import type { NgoProfileRepository } from '../../core/ports.js';

export const makeNgoProfileMcpTools = (
  repo: NgoProfileRepository,
  clientBaseUrl: string
): readonly KernelMcpTool[] => [
  {
    name: 'get_ngo_profile_overview',
    title: 'NGO registry and tax records by CUI',
    description:
      'Registry records and dated ANAF observations linked to one NGO tax ID (cod fiscal). queryDate dates the observation. The start of inactivity may be unknown. Inactivity cannot establish dissolution. Unavailable data remains unknown. No financial or funding totals.',
    strictInput: true,
    inputShape: { cui: z.string().regex(/^[1-9][0-9]{1,9}$/) },
    async handler(args) {
      const cui = typeof args['cui'] === 'string' ? args['cui'] : '';
      const result = await getNgoProfileOverview(repo, cui);
      return result.isErr()
        ? {
            ok: false,
            kind: 'ngo_profile_overview',
            error: result.error.message,
            errorType: result.error.type,
            errorCode: GRAPHQL_ERROR_CODE[result.error.type],
          }
        : {
            ok: true,
            kind: 'ngo_profile_overview',
            item: result.value,
            link: ngoProfileLink(clientBaseUrl, result.value === null ? null : cui),
          };
    },
  },
];
