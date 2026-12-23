/**
 * Judicial: the case list by legal act, when the server does not offer it.
 *
 * The switch sits on the port the one usecase reads through, so GraphQL, REST and MCP all meet
 * it. The refusal is the same for every act and nothing is read. It is a refusal, not an empty
 * page: an empty page would say that no case cites the act.
 */
import { err } from 'neverthrow';

import { serviceUnavailable } from '@/modules/shared/index.js';

import type { JudicialLegalRefRepo } from './ports.js';

export const withoutCasesByAct = (repo: JudicialLegalRefRepo): JudicialLegalRefRepo => ({
  ...repo,
  casesCitingAct: () =>
    Promise.resolve(
      err(serviceUnavailable('The list of court cases by legal act is not offered.', 'not_enabled'))
    ),
});
