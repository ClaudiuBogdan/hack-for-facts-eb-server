import { buildToolIndex } from '@/modules/agent/core/select-tools.js';

import type { Descriptor } from '../../tests/fixtures/mcp-eval/catalog.js';

/** Deterministic descriptor-only diagnostic. No production ranking or answer labels as input. */
const tokens = (text: string) =>
  new Set(
    text
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .match(/[a-z]{3,}/g) ?? []
  );

// Authored without access to the descriptors. Keep these questions fixed.
const probes = [
  [
    'search_entities',
    'Caut primăria comunei Ștefan cel Mare, dar nu știu în ce județ este.',
    "I'm looking for the Ștefan cel Mare town hall, but I'm unsure which county.",
  ],
  [
    'resolve_reference_filter',
    'Ce cod fiscal are Inspectoratul Școlar Județean Vaslui?',
    'What is the tax code of the Vaslui County School Inspectorate?',
  ],
  [
    'resolve_budget_filter',
    'Sub ce cod găsesc cheltuielile cu învățământul în execuția bugetului?',
    'Under what code do I find education spending in the budget execution?',
  ],
  [
    'get_budget_entity_snapshot',
    'Cât a încasat și cât a cheltuit Primăria Bistrița în anul 2022?',
    'How much did Bistrița City Hall collect and spend in 2022?',
  ],
  [
    'get_budget_timeseries',
    'Cum au evoluat, trimestru cu trimestru, cheltuielile Consiliului Județean Sibiu între 2020 și 2023?',
    "How did Sibiu County Council's spending change quarter by quarter between 2020 and 2023?",
  ],
  [
    'get_entity_snapshot',
    'Pe ansamblu, de unde primește bani Spitalul Județean Buzău și unde ajung banii?',
    'Overall, where does Buzău County Hospital get its money, and where does it go?',
  ],
  [
    'aggregate_procurement_da_totals',
    'Care este valoarea totală a tuturor achizițiilor directe făcute de Primăria Slatina?',
    'What is the total value of all direct purchases made by Slatina City Hall?',
  ],
] as const;

export function discovery(
  tools: readonly Descriptor[],
  cases: readonly (readonly [string, string, string])[] = probes
) {
  const index = buildToolIndex(tools.map((t) => t.name));
  const docs = tools.map((t) => ({
    name: t.name,
    title: tokens(t.name + ' ' + t.title),
    content: tokens(t.description),
  }));
  const frequency = new Map<string, number>();
  for (const doc of docs)
    for (const term of new Set([...doc.title, ...doc.content]))
      frequency.set(term, (frequency.get(term) ?? 0) + 1);
  return cases.flatMap(([expected, ro, en]) =>
    (['ro', 'en'] as const).map((language) => {
      const question = language === 'ro' ? ro : en;
      const query = tokens(question);
      const { initial, expansions } = index.select(question);
      const selected = initial.includes(expected);
      const reachable =
        selected || Array.from(expansions.values()).some((pack) => pack.includes(expected));
      const ranking = docs
        .map((d) => {
          let score = 0;
          for (const term of query) {
            // Bit length gives 1 + floor(log2(N / document frequency)) using integer weights.
            const weight = 32 - Math.clz32(Math.trunc(docs.length / (frequency.get(term) ?? 1)));
            if (d.title.has(term)) score += 2 * weight;
            else if (d.content.has(term)) score += weight;
          }
          return { name: d.name, score };
        })
        .filter((r) => r.score > 0)
        .sort((a, b) =>
          a.score === b.score ? a.name.localeCompare(b.name, 'en') : b.score - a.score
        );
      const rank = ranking.findIndex((r) => r.name === expected) + 1;
      return { expected, language, selected, reachable, rank: rank === 0 ? null : rank };
    })
  );
}
