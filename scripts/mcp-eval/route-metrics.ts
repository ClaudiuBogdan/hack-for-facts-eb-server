import { discovery } from './discovery.js';
import { readCatalog, type Descriptor } from '../../tests/fixtures/mcp-eval/catalog.js';
import company from '../../tests/fixtures/mcp-eval/company.json' with { type: 'json' };
import previous from '../../tests/fixtures/mcp-eval/previous-labels.json' with { type: 'json' };
import panels from '../../tests/fixtures/mcp-eval/routing.json' with { type: 'json' };

const tools = await readCatalog();
const before = new Map(Object.entries({ ...previous, ...company.before }));
const byName = new Map(tools.map((t) => [t.name, t]));
const optional = new Set([
  'search_procurement_contracts',
  'search_procurement_direct_acquisitions',
]);
if ([...optional].some((name) => !byName.has(name))) {
  throw new Error('Expected the extended catalog with both optional procurement searches.');
}
if (tools.some((t) => t.annotations?.title !== t.title)) {
  throw new Error('The byte comparison expects matching display and annotation titles.');
}
const probes = Object.values(panels).flatMap(({ questions }) =>
  Object.entries(questions).map(([name, q]) => [name, q.ro, q.en] as const)
);
const expected = new Set(probes.map(([name]) => name));
if (
  before.size !== byName.size ||
  Object.keys(previous).some((n) => Object.hasOwn(company.before, n)) ||
  byName.size !== tools.length ||
  expected.size !== probes.length ||
  expected.size !== byName.size ||
  tools.some((t) => !expected.has(t.name)) ||
  [...before.keys()].some((n) => !byName.has(n))
) {
  throw new Error('Expected one bilingual pair per operation and a registered baseline.');
}

// Both title fields travel on the wire. Retain all other fields from the same catalog.
const baseline = tools.map((t) => {
  const prior = before.get(t.name);
  if (prior === undefined) throw new Error('Missing baseline');
  return {
    ...t,
    title: prior.title,
    description: prior.description,
    annotations: { ...t.annotations, title: prior.title },
  };
});

const standardSize = (catalog: readonly Descriptor[]) => {
  const standard = catalog.filter((t) => !optional.has(t.name));
  return {
    tools: standard.length,
    titleBytes: standard.reduce((sum, t) => sum + Buffer.byteLength(t.title), 0),
    descriptionBytes: standard.reduce((sum, t) => sum + Buffer.byteLength(t.description), 0),
    arrayBytes: Buffer.byteLength(JSON.stringify(standard)),
  };
};
const rank = (catalog: readonly Descriptor[]) => discovery(catalog, probes);
const start = rank(baseline);
const end = rank(tools);
const operations = probes.map((probe, i) => {
  const name = probe[0];
  const target = byName.get(name);
  if (target === undefined) throw new Error('Unknown target');
  // Change this entry only. Other candidates may compete for the same words.
  const isolated = discovery(
    baseline.map((t) => (t.name === name ? target : t)),
    [probe]
  );
  const prior = before.get(name);
  if (prior === undefined) throw new Error('Missing baseline');
  return {
    name,
    changed: prior.title !== target.title || prior.description !== target.description,
    bytesBefore: Buffer.byteLength(prior.description),
    bytesAfter: Buffer.byteLength(target.description),
    cases: isolated.map(({ language, rank: single }, j) => {
      const current = end[2 * i + j];
      const original = start[2 * i + j];
      if (
        current?.expected !== name ||
        original?.expected !== name ||
        current.language !== language ||
        original.language !== language
      )
        throw new Error('Unpaired routing result');
      return {
        language,
        before: original.rank,
        single,
        after: current.rank,
        selected: current.selected,
        reachable: current.reachable,
      };
    }),
  };
});

const summary = (rows: typeof start) => ({
  topThree: rows.filter((row) => row.rank !== null && row.rank <= 3).length,
  selected: rows.filter((row) => row.selected).length,
  reachable: rows.filter((row) => row.reachable).length,
  total: rows.length,
});
process.stdout.write(
  'MCP_ROUTES ' +
    JSON.stringify({
      tools: tools.length,
      changed: operations.filter((t) => t.changed).length,
      standard: { before: standardSize(baseline), after: standardSize(tools) },
      before: summary(start),
      after: summary(end),
      operations,
    }) +
    '\n'
);
