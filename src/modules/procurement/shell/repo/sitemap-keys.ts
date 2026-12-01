/**
 * Procurement — the candidates of the client's child sitemaps (kernel `/api/v1/sitemap`):
 * `procurement-institutions`, the buyers present in the active money build (owner decision of
 * 1 Dec 2026): a buyer with an additive direct acquisition or a contract-award record not dated
 * before the build's floor. The build and its floor are resolved once, as the totals resolve
 * them (`servedCaFloor`), and the list is read from that build only. No active build fails the
 * list (closed); an abandoned build starts no further read.
 * The kernel screens and guards these keys: the directory rule, with the public-entities list
 * standing in for a missing row, and the natural-person forms, so a person buyer stays out.
 */

import { err } from 'neverthrow';

import { serviceUnavailable, type SitemapListSource } from '@/modules/shared/index.js';

import { readPresentBuyerCodes } from './clickhouse-money-repo.js';
import { servedCaFloor } from '../../core/money-totals.js';

import type { ClickhouseReader } from './clickhouse-reader.js';
import type { CaMoneyPort } from '../../core/ca-money-analysis.js';

export const makeProcurementSitemapSources = (
  money: Pick<CaMoneyPort, 'activeBuild' | 'caFloor'>,
  reader: ClickhouseReader
): readonly SitemapListSource[] => [
  {
    type: 'procurement-institutions',
    async listKeys(signal) {
      const abandoned = () => err(serviceUnavailable('the sitemap build was abandoned'));
      // Read anew after each wait: the build can be abandoned while a read is pending.
      const isAbandoned = (): boolean => signal.aborted;
      const build = await money.activeBuild();
      if (build.isErr()) return err(build.error);
      if (build.value === null) return err(serviceUnavailable('no money build is published'));
      if (isAbandoned()) return abandoned();
      const floor = await money.caFloor(build.value);
      if (floor.isErr()) return err(floor.error);
      if (isAbandoned()) return abandoned();
      return readPresentBuyerCodes(reader, build.value, servedCaFloor(floor.value));
    },
  },
];
