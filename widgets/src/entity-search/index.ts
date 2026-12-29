import { widgetSearch } from './hit-link.js';
import { renderRow, type SearchHitView } from './row.js';
import { bootstrapWidget, type ToolEnvelope, type WidgetHost } from '../lib/bootstrap.js';
import { heading, notice, pager, record, source, text } from '../lib/card.js';
import { formatNumber, say } from '../lib/format.js';
import { interactive } from '../lib/interactive.js';
import { httpLink, siteOrigin } from '../lib/links.js';

const size = 5;
function render(output: ToolEnvelope, host: WidgetHost) {
  const hits = (output.items ?? []) as readonly SearchHitView[];
  const meta = output.meta ?? {};
  const { query, url } = widgetSearch(output.query, output.link);
  const effective = text(meta['searchedFor']) || query;
  const total = meta['estimatedTotalHits'];
  const coverage = meta['companyContribution'];
  const next = record(meta['continuation'])['nextOffset'];
  const degraded = meta['degraded'] === true;
  return interactive(
    host,
    ({ start }) => {
      const count =
        hits.length +
        say(' afișate', ' shown') +
        (typeof total === 'number'
          ? say(' din aproximativ ', ' of about ') + formatNumber(total)
          : '');
      const header = heading(
        say('Rezultate pentru „', 'Results for “') + effective + '”',
        degraded ? '' : count
      );
      if (degraded)
        return (
          header +
          notice(
            say(
              'Căutarea nu a fost efectuată. Încearcă din nou mai târziu.',
              'Search was unavailable. Please try again later.'
            )
          )
        );
      const proof = source(
        say('Căutare', 'Search'),
        [
          [say('Cerere', 'Request'), query],
          [say('Termen căutat', 'Search term'), effective !== query ? effective : undefined],
          [
            say('Acoperire', 'Coverage'),
            say(
              'Rezultatele pot fi parțiale. Căutarea de pe site folosește doar textul cererii.',
              'Results may be partial. Site search uses only your search text.'
            ),
          ],
        ],
        httpLink(output.link)
          ? [[say('Caută textul pe site', 'Search the site for this text'), url]]
          : []
      );
      const pages =
        typeof next === 'number'
          ? notice(say('Mai există o pagină de căutare.', 'Another search page is available.'))
          : '';
      const caveat =
        coverage === 'unavailable'
          ? notice(
              say(
                'Rezultatele pentru companii sunt momentan indisponibile.',
                'Company results are currently unavailable.'
              )
            )
          : coverage === 'partial'
            ? notice(
                say(
                  'Rezultatele pentru companii pot fi incomplete.',
                  'Company results may be incomplete.'
                )
              )
            : '';
      const list = hits.length
        ? `<ul class="results">${hits
            .slice(start, start + size)
            .map((hit) => renderRow(hit, siteOrigin(url)))
            .join('')}</ul>`
        : notice(say('Niciun rezultat pe această pagină.', 'No results on this page.'));
      return header + caveat + list + pager(start, size, hits.length) + pages + proof;
    },
    hits.length,
    size
  );
}
bootstrapWidget('transparenta-entity-search', 'entity_search', render);
