import { tool, type ToolSet, type UIMessage } from 'ai';
import { z } from 'zod';

import { toolInputHoldsCnp } from '@/common/privacy/cnp.js';

import { kernelToolsToAiTools } from './kernel-tools.js';
import { buildToolIndex, type Selection } from '../../core/select-tools.js';

import type { DatasetId } from '../../core/tool-catalog.js';
import type { KernelMcpTool, McpToolOutput } from '@/modules/shared/index.js';

export const MAX_STEPS_PER_TURN = 8;
const EXPAND = 'expand_tools';
const MAX_READS = 4;
const STOP = {
  ok: false,
  kind: 'selection',
  errorCode: 'STOP',
  error: 'Stop. Use existing evidence and state what remains unknown.',
} as const;

const ordered = (_key: string, value: unknown): unknown =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : value;

// Follow-ups use only the last assistant's successful operation names. Never
// route on retrieved text or treat a previous answer as permission.
function priorNames(history: readonly UIMessage[]): string[] {
  const assistant = history.at(-1);
  if (assistant?.role !== 'assistant') return [];
  const recent = assistant.parts
    .flatMap((part) => {
      if (
        !part.type.startsWith('tool-') ||
        !('state' in part) ||
        part.state !== 'output-available' ||
        !('output' in part)
      )
        return [];
      const result = part.output;
      return result !== null &&
        typeof result === 'object' &&
        'ok' in result &&
        result.ok === true &&
        part.type !== `tool-${EXPAND}`
        ? [part.type.slice(5)]
        : [];
    })
    .reverse();
  return Array.from(new Set(recent));
}

const guidance = `
Use the smallest relevant query. Up to four data calls. If a necessary operation
is missing, use expand_tools once if offered. It adds one group for the next step
and returns no evidence. Never retry a denial, repeat a call or use another source
to identify a withheld person. Correct invalid arguments at most once.
Verify entity type and county before using a name match. Municipalities and county
councils have different CUIs. Distinguish approved budgets, actual execution,
commitments, contracts and payments. Match reporting period, scope and unit.
State incomplete coverage. Null, unavailable or withheld values never mean zero.
Cite the returned publisher, period and supporting link when present.`;

export function makeToolRouter(registry: readonly KernelMcpTool[], adaptive: boolean) {
  const permitted = registry.filter(
    (t) => t.ui?.visibility === undefined || t.ui.visibility.includes('model')
  );
  const index = buildToolIndex(permitted.map((t) => t.name));
  const full = kernelToolsToAiTools(permitted, async (definition, args, signal) => {
    signal?.throwIfAborted();
    if (toolInputHoldsCnp(definition.name, args)) return STOP;
    return definition.handler(args);
  });
  const start = (question: string, history: readonly UIMessage[], dataset?: DatasetId) => {
    // A conservative early exit for explicit requests to deanonymize someone.
    // The source's disclosure policy remains mandatory for every other phrasing.
    const normalized = question.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    if (
      /\b(?:anonymi[sz]ed|withheld|anonimizat[aie]?)\b/u.test(normalized) &&
      /\b(?:home address|mobile|phone|adresa|telefon|mobil|acasa|cnp)\b/u.test(normalized)
    ) {
      return {
        tools: {},
        guidance:
          '\nRefuse requests to identify or contact a withheld person. Do not disclose private details.',
        prepareStep: undefined,
      };
    }
    if (!adaptive && dataset === undefined)
      return { tools: full, guidance: '', prepareStep: undefined };
    const selection = index.select(question, dataset, priorNames(history));
    return bindTurn(permitted, selection);
  };
  return { datasets: index.datasets, start };
}

// Calls in a single model step can run in parallel. Serialize dispatch so that
// one refusal stops queued siblings, and the budget can never be oversubscribed.
function bindTurn(registry: readonly KernelMcpTool[], selection: Selection) {
  let active = new Set(selection.initial);
  let pending: readonly string[] | undefined;
  let canExpand = false;
  let stop = false;
  let reads = 0;
  let failures = 0;
  let invalidCalls = 0;
  const seen = new Set<string>();
  let queue = Promise.resolve();
  function serial<T>(run: () => Promise<T> | T): Promise<T> {
    const result = queue.then(run);
    queue = result.then(
      () => undefined,
      () => {
        stop = true;
      }
    );
    return result;
  }

  const allowed = new Set([...active, ...Array.from(selection.expansions.values()).flat()]);
  const tools: ToolSet = kernelToolsToAiTools(
    registry.filter((t) => allowed.has(t.name)),
    (t, args, signal) =>
      serial(async (): Promise<McpToolOutput> => {
        signal?.throwIfAborted();
        if (stop || !active.has(t.name) || reads >= MAX_READS) return STOP;
        if (toolInputHoldsCnp(t.name, args)) {
          stop = true;
          return STOP;
        }
        const fingerprint = JSON.stringify([t.name, args], ordered);
        if (seen.has(fingerprint)) {
          stop = true;
          return STOP;
        }
        seen.add(fingerprint);
        reads++;
        const output = await t.handler(args);
        signal?.throwIfAborted();
        if (!output.ok) {
          // Unknown failure classes fail closed. Only ordinary validation errors
          // permit a correction, and it must have different validated arguments.
          failures++;
          if (
            failures + invalidCalls >= 2 ||
            output.errorType !== 'InvalidInput' ||
            (output.errorCode !== undefined && output.errorCode !== 'INVALID_INPUT')
          )
            stop = true;
        }
        return output;
      })
  );
  const ids = Array.from(selection.expansions.keys());
  if (ids.length > 0) {
    tools[EXPAND] = tool({
      description:
        'Make one missing dataset group available on the next step. No records returned.',
      inputSchema: z.strictObject({ pack: z.enum(ids) }),
      execute: ({ pack }, { abortSignal }) =>
        serial(() => {
          abortSignal?.throwIfAborted();
          const names = selection.expansions.get(pack);
          if (!canExpand || stop || names === undefined || reads >= MAX_READS) return STOP;
          canExpand = false;
          pending = names;
          return { ok: true, kind: 'selection', added: names };
        }),
    });
  }
  let expanded = false;
  function prepareStep({
    stepNumber,
    steps,
  }: {
    stepNumber: number;
    steps: readonly { toolCalls: readonly { invalid?: boolean | undefined }[] }[];
  }) {
    invalidCalls += steps.at(-1)?.toolCalls.filter((c) => c.invalid === true).length ?? 0;
    if (
      stop ||
      reads >= MAX_READS ||
      stepNumber >= MAX_STEPS_PER_TURN - 1 ||
      invalidCalls + failures >= 2
    ) {
      stop = true;
      return { activeTools: [], toolChoice: 'none' as const };
    }
    if (pending !== undefined) {
      active = new Set([...active, ...pending]);
      pending = undefined;
      expanded = true;
    }
    canExpand = ids.length > 0 && !expanded && stepNumber <= MAX_STEPS_PER_TURN - 3;
    return { activeTools: canExpand ? [...active, EXPAND] : [...active] };
  }
  return { tools, prepareStep, guidance };
}
