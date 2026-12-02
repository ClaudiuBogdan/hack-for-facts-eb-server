import { formatCurrency, formatNumber } from '../lib/format.js';

interface FlowSummaryView {
  readonly count?: number;
  readonly totalAmountRon?: string | null;
  readonly knownAmountCount?: number;
  readonly knownAmountRon?: string | null;
  readonly minYear?: number | null;
  readonly maxYear?: number | null;
}

export interface SnapshotStat {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
}

export const flowStat = (label: string, flow: FlowSummaryView | undefined): SnapshotStat => {
  const partial =
    flow?.totalAmountRon === null &&
    flow.knownAmountRon != null &&
    (flow.knownAmountCount ?? 0) > 0;
  const amount = partial ? flow.knownAmountRon : flow?.totalAmountRon;
  const detail: string[] = [];
  if (flow?.count !== undefined) {
    detail.push(
      flow.knownAmountCount !== undefined && flow.knownAmountCount < flow.count
        ? `Valori cunoscute pentru ${formatNumber(flow.knownAmountCount)} din ${formatNumber(flow.count)} fluxuri`
        : `${formatNumber(flow.count)} fluxuri`
    );
    if (flow.count > 0 && flow.knownAmountCount === undefined) {
      detail.push('Acoperirea sumelor este necunoscută');
    }
  }
  if (flow?.minYear != null) {
    detail.push(
      flow.maxYear == null || flow.minYear === flow.maxYear
        ? String(flow.minYear)
        : `${flow.minYear}–${flow.maxYear}`
    );
  }
  return {
    label: partial ? `${label} · subtotal cunoscut` : label,
    value: formatCurrency(amount, { compact: true }),
    detail: detail.join(' · '),
  };
};

export type { FlowSummaryView };

export const documentStat = (count: number | null | undefined, scope: unknown): SnapshotStat => {
  // Older responses reported a failed index count as zero and had no scope metadata.
  const unverified = count === 0 && typeof scope !== 'string';
  return {
    label: 'Documente',
    value: formatNumber(unverified ? null : count),
    detail: unverified ? 'Număr neverificat în rezultatul salvat' : 'în indexul public parțial',
  };
};
