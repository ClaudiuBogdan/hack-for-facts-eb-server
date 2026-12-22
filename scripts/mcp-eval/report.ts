import { buildToolIndex, type Selection } from '@/modules/agent/core/select-tools.js';
import { DATASETS, DATASET_IDS, type Dataset } from '@/modules/agent/core/tool-catalog.js';

import { discovery } from './discovery.js';
import { questions, type Question } from '../../tests/fixtures/mcp-eval/questions.js';
import {
  metadataConfirmation,
  metadataQuestions,
  previousLabels,
  validation,
} from '../../tests/fixtures/mcp-eval/validation.js';

import type { Descriptor } from '../../tests/fixtures/mcp-eval/catalog.js';

export function coverage(selection: Selection, plan: readonly string[]) {
  const missing = plan.filter((name) => !selection.initial.includes(name));
  return {
    first: plan[0] !== undefined && selection.initial.includes(plan[0]),
    complete: missing.length === 0,
    // Optimistic ceiling only. The model still has to request the right pack.
    reachable:
      missing.length === 0 ||
      Array.from(selection.expansions.values()).some((pack) =>
        missing.every((name) => pack.includes(name))
      ),
  };
}

export function measure(names: readonly string[], cases: readonly Question[] = questions) {
  const index = buildToolIndex(names);
  return cases.flatMap((q) =>
    (['ro', 'en'] as const).flatMap((language) => {
      const question = q[language];
      return (['full', 'adaptive', 'explicit'] as const).map((arm) => {
        const view: Selection =
          arm === 'full'
            ? { initial: names, expansions: new Map() }
            : index.select(question, arm === 'explicit' ? q.dataset : undefined);
        return { id: q.id, language, arm, initial: view.initial, ...coverage(view, q.plan) };
      });
    })
  );
}

export function catalogChecks(names: readonly string[]) {
  const registered = new Set(names);
  const owners = DATASET_IDS.flatMap((id) => Object.values((DATASETS[id] as Dataset).packs).flat());
  const index = buildToolIndex(names);
  const unreachable = DATASET_IDS.flatMap((id) => {
    const family: Dataset = DATASETS[id];
    const members = Object.values(family.packs)
      .flat()
      .filter((name) => registered.has(name));
    return (['ro', 'en'] as const).flatMap((language) => {
      const explicit = index.select(family[language], id);
      const automatic = index.select(family[language]);
      return members.filter(
        (name) => ![automatic, explicit].every((v) => coverage(v, [name]).reachable)
      );
    });
  });
  return {
    unclassified: names.filter((n) => !owners.includes(n)),
    duplicateOwners: owners.filter((n, i) => owners.indexOf(n) !== i),
    unregistered: owners.filter((n) => !registered.has(n)),
    unreachable,
  };
}

// Size is a triage signal. Only the host can report actual inference usage.
export function metadataReport(tools: readonly Descriptor[]) {
  const names = new Set<string>();
  const invalidIds = [];
  for (const { name } of tools) {
    if (!/^[a-zA-Z0-9._-]{1,128}$/u.test(name) || names.has(name)) invalidIds.push(name);
    names.add(name);
  }
  const sizes = tools.map(({ name, description }) => ({
    name,
    bytes: Buffer.byteLength(description),
  }));
  // Score both wordings on the same registry. The previous labels change only
  // the word match. Only the current selector is used for availability.
  const baseline = tools.map((tool) => {
    const old = previousLabels.get(tool.name);
    return old === undefined ? tool : { ...tool, title: old.title, description: old.description };
  });
  const compare = (panel: readonly Question[]) => {
    const cases = panel.map(({ plan, ro, en }) => [plan[0] ?? '', ro, en] as const);
    const before = discovery(baseline, cases);
    return {
      discovery: discovery(tools, cases).map((row, i) => ({
        ...row,
        previousRank: before[i]?.rank ?? null,
      })),
      misses: measure([...names], panel)
        .filter((r) => !r.first || !r.reachable)
        .map(({ arm, language, id, reachable }) => ({ arm, language, id, reachable })),
    };
  };
  return {
    invalidIds,
    descriptionBytes: sizes.reduce((n, row) => n + row.bytes, 0),
    largestDescriptions: sizes.sort((a, b) => b.bytes - a.bytes).slice(0, 5),
    ...compare(metadataQuestions),
    confirmation: compare(metadataConfirmation),
  };
}

export function report(tools: readonly Descriptor[]) {
  const names = tools.map((t) => t.name);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const rows = measure(names);
  const validationRows = measure(names, validation);
  const probes = discovery(tools);
  return {
    catalog: names.length,
    metadata: metadataReport(tools),
    validationQuestions: validation.length * 2,
    validationMisses: validationRows
      .filter((r) => !r.first || !r.reachable)
      .map(({ arm, language, id }) => ({ arm, language, id })),
    checks: catalogChecks(names),
    discovery: probes,
    descriptorTopThree: probes.filter((r) => r.rank !== null && r.rank <= 3).length,
    workflows: rows
      .filter((r) => !r.first || !r.reachable)
      .map(({ arm, language, id }) => ({ arm, language, id })),
    scores: (['ro', 'en'] as const).flatMap((language) =>
      (['full', 'adaptive', 'explicit'] as const).map((arm) => {
        const group = rows.filter((r) => r.arm === arm && r.language === language);
        const sizes = group
          .map((r) => Buffer.byteLength(JSON.stringify(r.initial.map((name) => byName.get(name)))))
          .sort((a, b) => a - b);
        return {
          language,
          arm,
          questions: group.length,
          first: group.filter((r) => r.first).length,
          complete: group.filter((r) => r.complete).length,
          reachable: group.filter((r) => r.reachable).length,
          maxInitial: Math.max(...group.map((r) => r.initial.length)),
          medianDescriptorBytes: sizes[Math.trunc(sizes.length / 2)],
        };
      })
    ),
  };
}
