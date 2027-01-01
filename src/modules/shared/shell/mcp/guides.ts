import { z } from 'zod';

import type { KernelMcpResource, KernelMcpTool } from './types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/** Static examples only. Retrieval never executes a handler or authorizes a request. */
const examples = [
  {
    id: 'compare-spending',
    needs: [
      'search_reference_public_entities',
      'get_budget_entity_snapshot',
      'get_budget_timeseries',
    ],
    ro: 'Compară execuția detaliată proprie a Municipiului București în 2023 și 2024. Verifică ordonatorii, perioada, unitatea și sursa fiecărei sume.',
    en: 'Compare Bucharest municipality’s own detailed spending in 2023 and 2024. Check creditor rows, period, unit and source for each figure.',
    title: 'Compare annual municipal spending',
  },
  {
    id: 'compare-bulletin-selections',
    needs: ['get_budget_execution_releases', 'list_budget_execution_observations'],
    ro: 'Pentru buletinul de execuție BGC din iunie 2025, există o predecesoare directă a selecției curente? Dacă da, compară veniturile totale cumulate (mfin.bgc.revenue.total, sumă curentă) în lei. Urmărește lanțul aceleiași luni, până la trei selecții. Citește separat cele două ID-uri pe același instantaneu, inclusiv FACT, BLANK, UNRESOLVED și NONFINANCIAL. Calculează variația numai dacă acoperirea coincide. Citează fișierele și celulele disponibile. Ordinea selecțiilor nu datează publicarea.',
    en: 'Does the current selection of the June 2025 BGC execution bulletin have a direct predecessor? If so, compare cumulative total revenue (mfin.bgc.revenue.total, current amount) in RON. Follow the same month’s chain up to three selections. Read both selection IDs separately against the same snapshot with FACT, BLANK, UNRESOLVED and NONFINANCIAL. Give the change only for matching coverage. Cite the available files and cells. Selection order alone does not date publication.',
    title: 'Compare selections of a national budget bulletin',
  },
  {
    id: 'choose-locality',
    needs: ['search_entities'],
    ro: 'Cât a cheltuit Primăria Săcele? Ajută-mă să aleg județul, anul și tipul de execuție înainte de calcul.',
    en: 'How much did Săcele town hall spend? Help me choose county, year and reporting scope before giving a figure.',
    title: 'Clarify an ambiguous place',
  },
  {
    id: 'trace-purchase',
    needs: [
      'aggregate_procurement_da_totals',
      'list_procurement_da_purchases',
      'get_procurement_da_purchase',
    ],
    ro: 'Cât a intrat în totalul achizițiilor directe finalizate în 2024 de CUI 4305857? Arată câte au intrat în sumă, baza TVA și un exemplu cu sursa originală.',
    en: 'What was counted for direct purchases finalized by CUI 4305857 in 2024? Give the counts, VAT basis and one example with its original source.',
    title: 'Trace a direct purchase',
  },
  {
    id: 'check-runoff',
    needs: ['list_election_events', 'list_election_contests', 'get_election_result'],
    ro: 'Cine a avut cele mai multe voturi la nivel național în turul II al prezidențialelor din 2025? Indică numitorul și statutul rezultatului.',
    en: 'Who led the 2025 presidential runoff nationally? State the denominator and result status.',
    title: 'Check a runoff result',
  },
  {
    id: 'company-year',
    needs: ['resolve_company_filter', 'get_company_financials'],
    ro: 'Verifică cifra de afaceri din 2024. Cere-mi CUI-ul firmei, apoi indică sursa și dacă valoarea este raportată și comparabilă.',
    en: 'Check 2024 turnover. Ask me for the firm’s CUI, then give the source and whether the figure is reported and comparable.',
    title: 'Verify annual turnover',
  },
  {
    id: 'ins-population',
    needs: ['search_ins_datasets', 'resolve_ins_territory', 'get_ins_series'],
    ro: 'Câți locuitori avea municipiul Sibiu la 1 ianuarie 2024? Întreabă-mă ce definiție a populației doresc și citează matricea.',
    en: 'How many people lived in Sibiu municipality on 1 January 2024? Ask which population definition I need and cite the matrix.',
    title: 'Find a population series',
  },
  {
    id: 'law-evidence',
    needs: [
      'get_legal_act',
      'search_legal_acts',
      'get_legal_node',
      'get_legal_act_links',
      'find_act_publications',
      'get_parliament_law_lineage',
    ],
    ro: 'Ce dovezi leagă art. 2 din Legea 98/2016 de modificări, publicări și voturi? Clarifică versiunea și semnalează verigile lipsă.',
    en: 'What evidence links article 2 of Law 98/2016 to amendments, publications and votes? Confirm the edition and flag missing links.',
    title: 'Trace a law and vote',
  },
] as const;

export const evidenceGuide: KernelMcpResource = {
  name: 'evidence-guide',
  uri: 'transparenta://guides/evidence',
  mimeType: 'text/markdown',
  title: 'Checking public data / Verificarea datelor publice',
  description: 'Identity, reporting scope, missing values and source links. Romanian and English.',
  text: `# Verificare
- Confirmă tipul instituției și județul înainte de a alege CUI-ul. Primăria și consiliul județean sunt instituții diferite.
- Precizează publicatorul, perioada, unitatea, versiunea și linkul din rezultat. Separă sumele aprobate, execuția, angajamentele, achizițiile și plățile.
- Un rând sau o pagină nu dovedește totalul. Nu interpreta o valoare lipsă drept zero. Respectă limitele de acces și anonimizarea.

# Evidence
- Match the institution type and county before using a tax ID. Municipalities and county councils have different identifiers.
- Cite the returned publisher, period, unit, release and link. Distinguish approved allocations, execution, commitments, purchases and payments.
- A sample row or page cannot establish a total. Missing values are unknown. Respect access limits and withheld identities.`,
};

export function registerExamples(server: McpServer, tools: readonly KernelMcpTool[]): boolean {
  const available = new Set(
    tools
      .filter((t) => t.ui?.visibility === undefined || t.ui.visibility.includes('model'))
      .map((t) => t.name)
  );
  const enabled = examples.filter((e) => e.needs.every((name) => available.has(name)));
  for (const example of enabled) {
    server.registerPrompt(
      example.id,
      {
        title: example.title,
        description:
          'Choose ro or en for a worked question. No data is read until you ask the assistant.',
        argsSchema: { language: z.enum(['ro', 'en']).describe('ro or en') },
      },
      ({ language }) => ({
        messages: [{ role: 'user', content: { type: 'text', text: example[language] } }],
      })
    );
  }
  return enabled.length > 0;
}
