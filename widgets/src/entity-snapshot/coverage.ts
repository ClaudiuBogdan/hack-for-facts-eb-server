import { formatCurrency, formatNumber, say } from '../lib/format.js';

/** One kind of money of a direction; its sums mean what the direction's own do. */
interface FlowKindView {
  readonly flowType: string;
  readonly count?: number;
  readonly totalAmountRon?: string | null;
  readonly knownAmountCount?: number;
  readonly knownAmountRon?: string | null;
}

interface FlowSummaryView {
  readonly count?: number;
  readonly totalAmountRon?: string | null;
  readonly knownAmountCount?: number;
  readonly knownAmountRon?: string | null;
  readonly minYear?: number | null;
  readonly maxYear?: number | null;
  readonly byFlowType?: readonly FlowKindView[];
}

export interface SnapshotStat {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
}

/** The years of the flows; empty when none is known. */
export const flowPeriod = (flow: FlowSummaryView | undefined): string => {
  if (flow?.minYear == null) return '';
  return flow.maxYear == null || flow.minYear === flow.maxYear
    ? String(flow.minYear)
    : `${flow.minYear}–${flow.maxYear}`;
};

const recordsOf = (count: number): string =>
  `${formatNumber(count)} ${count === 1 ? say('înregistrare', 'record') : say('înregistrări', 'records')}`;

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
        ? `${say('Valori cunoscute pentru', 'Amounts known for')} ${formatNumber(flow.knownAmountCount)} ${say('din', 'of')} ${recordsOf(flow.count)}`
        : recordsOf(flow.count)
    );
    if (flow.count > 0 && flow.knownAmountCount === undefined) {
      detail.push(say('Acoperirea sumelor este necunoscută', 'Amount coverage is unknown'));
    }
  }
  const period = flowPeriod(flow);
  if (period !== '') detail.push(period);
  return {
    label: [label, partial ? say('subtotal cunoscut', 'known subtotal') : '']
      .filter((part) => part !== '')
      .join(' · '),
    value: formatCurrency(amount, { compact: true }),
    detail: detail.join(' · '),
  };
};

/** The kinds of money as the site's company page names them. */
const kindsOfMoney = (): Record<string, string> => ({
  procurement_contract: say('contracte', 'contracts'),
  direct_acquisition: say('achiziții directe', 'direct acquisitions'),
  pnrr_payment: say('plăți PNRR', 'PNRR payments'),
  pnrr_commitment: say('angajamente PNRR', 'PNRR commitments'),
  pnrr_subcontract: say('subcontracte PNRR', 'PNRR subcontracts'),
  budget_execution: say('plăți din buget', 'budget payments'),
  other: say('alte fluxuri', 'other flows'),
});

/**
 * The figures of one direction, each labelled with its kind of money. Different kinds are never
 * added, so several kinds stand as one figure each, also in a saved result that still carries a
 * sum over all of them.
 */
export const flowFigures = (flow: FlowSummaryView | undefined): readonly SnapshotStat[] => {
  const labels = kindsOfMoney();
  const name = (flowType: string): string =>
    Object.prototype.hasOwnProperty.call(labels, flowType) ? labels[flowType]! : flowType;
  const kinds = flow?.byFlowType ?? [];
  if (kinds.length > 1) return kinds.map((kind) => flowStat(name(kind.flowType), kind));
  return [flowStat(kinds[0] === undefined ? '' : name(kinds[0].flowType), flow)];
};

export type { FlowSummaryView };
