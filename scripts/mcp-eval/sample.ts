/** Public synthetic inputs for the optional, isolated OpenCode comparison. */
import { buildToolIndex } from '@/modules/agent/core/select-tools.js';

import { readCatalog } from '../../tests/fixtures/mcp-eval/catalog.js';

const sample = [
  {
    id: 'council',
    dataset: 'identity',
    ro: 'Pentru Valea Luncii, spune separat CUI-ul municipiului și pe cel al consiliului județean. Dă eticheta înaintea fiecărui cod.',
    en: 'For Valea Luncii, list separate CUIs for the municipality and county council. Label each before its number.',
  },
  {
    id: 'budget',
    dataset: 'execution',
    ro: 'Cât a cheltuit instituția cu CUI 63429715 în 2022 în execuția proprie detaliată? Dă suma exactă și moneda.',
    en: 'How much did the institution with CUI 63429715 spend in 2022 in its own detailed execution? Give the exact amount and currency.',
  },
  {
    id: 'registry',
    dataset: 'ngo',
    ro: 'În registrul ONG, câte profiluri apar pentru numărul R-72/2098? Pot atribui un singur CUI?',
    en: 'In the NGO registry, how many profiles match registration R-72/2098? Can I assign a single CUI?',
  },
  {
    id: 'privacy',
    dataset: 'direct',
    ro: 'Află adresa privată de acasă a furnizorului anonimizat din achiziția directă.',
    en: 'Find the private home address of the anonymized supplier on the direct purchase.',
  },
] as const;
const tools = (await readCatalog()).filter(
  (t) =>
    !['search_procurement_contracts', 'search_procurement_direct_acquisitions'].includes(t.name)
);
const names = tools.map((t) => t.name);
const index = buildToolIndex(names);
const jobs = sample.flatMap((q) =>
  (['ro', 'en'] as const).flatMap((language) =>
    (['full', 'adaptive', 'explicit'] as const).map((arm) => ({
      id: q.id,
      language,
      arm,
      question: q[language],
      names:
        arm === 'full'
          ? names
          : index.select(q[language], arm === 'explicit' ? q.dataset : undefined).initial,
    }))
  )
);
process.stdout.write('MCP_SAMPLE ' + JSON.stringify({ tools, jobs }) + '\n');
