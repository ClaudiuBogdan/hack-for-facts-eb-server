import { bootstrapWidget, type ToolEnvelope, type WidgetHost } from '../lib/bootstrap.js';
import { entries, heading, icon, notice, pager, record, source, text } from '../lib/card.js';
import { esc, say } from '../lib/format.js';
import { interactive } from '../lib/interactive.js';

const PAGE = 5;
const relation = (v: string): string => {
  switch (v) {
    case 'modifica':
      return say('Modifică', 'Amends');
    case 'completeaza':
      return say('Completează', 'Supplements');
    case 'abroga':
      return say('Abrogă', 'Repeals');
    case 'suspenda':
      return say('Suspendă', 'Suspends');
    case 'rectifica':
      return say('Rectifică', 'Corrects');
    case 'face-referire':
      return say('Face referire', 'Cites');
    case 'aproba':
      return say('Aprobă', 'Approves');
    case 'respinge':
      return say('Respinge', 'Rejects');
    default:
      return v || '—';
  }
};
interface Edge {
  target: string;
  relation: string;
  index: string;
  document: string;
}
interface Act {
  key: string;
  title: string;
  year: string;
  edges: Edge[];
}

function references(output: ToolEnvelope, host: WidgetHost) {
  const q = record(output.query),
    m = record(output.meta);
  const incoming = q['direction'] !== 'out';
  const rows = entries(output.items);
  const acts = new Map<string, Act>();
  const unresolved: Edge[] = [];
  const subject = text(m['displayCitation']) || text(q['citation']) || 'ID ' + text(q['actId']);
  const relations = Array.isArray(q['relation']) ? q['relation'].map(text) : [];
  const partial = m['next'] !== null || m['hasPreviousPage'] !== false;
  const known =
    m['known'] !== false && Array.isArray(output.items) && rows.length === output.items.length;
  for (const row of rows) {
    const edge = incoming ? record(row['edge']) : row;
    const act = record(row['sourceAct']);
    const key = incoming ? text(act['actId']) : text(edge['targetActId']);
    const title = incoming ? text(act['displayCitation']) : '';
    const info: Edge = {
      target:
        incoming && key
          ? text(edge['targetFragment']) || text(edge['targetRaw'])
          : text(edge['targetRaw']) || text(edge['targetFragment']),
      index: Number.isInteger(edge['refIndex']) ? String(edge['refIndex']) : '',
      relation: text(edge['relation']),
      document: text(edge['sourceDocumentId']),
    };
    // The repository's domestic ID and resolution are authoritative. Source class labels vary.
    if (
      !key ||
      (!incoming &&
        (edge['targetExternalActId'] != null ||
          !['unique', 'alias', 'cluster'].includes(text(edge['resolution']))))
    ) {
      unresolved.push(info);
      continue;
    }
    const group = acts.get(key) ?? {
      key,
      title: incoming ? title : '',
      year: incoming && Number.isInteger(act['actYear']) ? String(act['actYear']) : '',
      edges: [] as Edge[],
    };
    group.edges.push(info);
    acts.set(key, group);
  }
  const groups = Array.from(acts.values());
  const entriesOnPage = groups.length + (unresolved.length ? 1 : 0);
  return interactive(
    host,
    ({ open, start }) => {
      const focus =
        relations.length > 0 && relations.every((r) => r === 'modifica' || r === 'completeaza');
      const title =
        q['direction'] === undefined && !known
          ? say('Trimiteri între acte', 'Act references')
          : focus
            ? incoming
              ? say('Trimiteri de modificare primite', 'Incoming amendment references')
              : say('Trimiteri de modificare emise', 'Outgoing amendment references')
            : incoming
              ? say('Trimiteri primite', 'Incoming references')
              : say('Trimiteri din act', 'Outgoing references');
      const top = heading(title, subject);
      const actLabel = (act: Act) =>
        act.title ||
        (incoming
          ? say('Act sursă · ID ', 'Source act · ID ')
          : say('Act vizat · ID ', 'Target act · ID ')) + act.key;
      const other = incoming
        ? say('Act sursă neidentificat', 'Source act not identified')
        : say('Fără act românesc identificat', 'No identified domestic act');
      const page = [
        ...groups,
        ...(unresolved.length ? [{ key: '', title: other, year: '', edges: unresolved }] : []),
      ].slice(start, start + PAGE);
      const foot = source(
        say('Legături între acte', 'Act references'),
        [
          [say('Act consultat', 'Selected act'), subject],
          [
            say('Relații cerute', 'Requested relations'),
            relations.map(relation).join(', ') || say('Toate', 'All'),
          ],
          [
            say('Acoperire', 'Coverage'),
            !known
              ? say('Necunoscută', 'Unknown')
              : partial
                ? say('Doar această pagină', 'This page only')
                : say('Selecția returnată', 'Returned selection'),
          ],
          [
            say('Numărare', 'Counting'),
            incoming
              ? say('Grupare după identificatorul actului sursă.', 'Grouped by source act ID.')
              : say(
                  'Grupare după identificatorul actului românesc vizat.',
                  'Grouped by domestic target act ID.'
                ),
          ],
          ...page.map(
            (a) =>
              [
                actLabel(a),
                a.edges
                  .map((e) =>
                    [e.document, e.index ? 'ref. ' + e.index : ''].filter(Boolean).join(' · ')
                  )
                  .filter(Boolean)
                  .join(', '),
              ] as const
          ),
        ],
        [
          [
            rows.length
              ? say('Trimiterile actului', 'Act references')
              : say('Vezi actul', 'View act'),
            output.link,
          ],
        ]
      );
      if (!known)
        return (
          top +
          notice(
            m['known'] === false
              ? say(
                  'Trimiterile nu sunt disponibile pentru acest act. Numărul lor este necunoscut.',
                  'References are unavailable for this act. Their count is unknown.'
                )
              : say(
                  'Nu am identificat actul solicitat.',
                  'The requested act could not be identified.'
                )
          ) +
          foot
        );
      if (!rows.length)
        return (
          top +
          notice(
            partial
              ? say('Nicio trimitere pe această pagină.', 'No references on this page.')
              : say('Nicio trimitere în această selecție.', 'No references in this selection.')
          ) +
          foot
        );
      const ref = (n: number) =>
        n === 1 ? say('trimitere', 'reference') : say('trimiteri', 'references');
      const count = groups.length;
      const groupName =
        count === 1
          ? say('act identificat', 'identified act')
          : say('acte identificate', 'identified acts');
      const line = (e: Edge) => [relation(e.relation), e.target].filter(Boolean).join(' · ');
      const body = page
        .map((g, index) => {
          const i = start + index;
          const headingText = actLabel(g);
          const targets = g.edges.map(line);
          return `<li class="act ${open === i ? 'open' : ''}"><button data-sel="${i}" aria-expanded="${open === i}" aria-controls="refs-${i}">
      <span class="ay">${esc(g.year || '—')}</span><span>${esc(headingText)}</span>
      <b>${g.edges.length} ${ref(g.edges.length)}</b>${icon('down', 15)}</button>
      <div class="refs" id="refs-${i}" ${open === i ? '' : 'hidden'}>
       <b>${esc(incoming ? say('Act vizat · ', 'Target · ') + subject : say('Act sursă · ', 'Source · ') + subject)}</b>
       ${g.key ? '<div>' + (incoming ? say('ID act sursă · ', 'Source act ID · ') : say('ID act vizat · ', 'Target act ID · ')) + esc(g.key) + '</div>' : ''}<ul tabindex="0">${targets.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>
       <p>${say('Fragmentele sunt repere ale trimiterilor. Textul și ediția sursei nu sunt incluse.', 'Targets are reference locators. The source passage and edition are not included.')}</p>
      </div></li>`;
        })
        .join('');
      const label = partial
        ? say('Pe această pagină', 'On this page')
        : say('În selecția returnată', 'In the returned selection');
      const more =
        m['next'] != null
          ? say('Mai există rezultate.', 'More results remain.')
          : m['hasPreviousPage'] === true
            ? say('Există pagini anterioare.', 'Earlier pages exist.')
            : '';
      const unknown = unresolved.length
        ? (incoming
            ? say(
                'Trimiteri fără act sursă identificat',
                'References without an identified source act'
              )
            : say(
                'Trimiteri fără act românesc identificat',
                'References without an identified domestic act'
              )) +
          ' · ' +
          unresolved.length +
          '.'
        : '';
      const caveat = say(
        'Trimiterile nu stabilesc numărul modificărilor distincte.',
        'References do not establish the number of distinct changes.'
      );
      return (
        top +
        `<p class="partial-label">${label}</p><div class="law-count"><strong>${rows.length}</strong><span>${ref(rows.length)}</span><i></i><strong>${count}</strong><span>${groupName}</span></div>` +
        (more || unknown ? notice([more, unknown].filter(Boolean).join(' ')) : '') +
        `<ol class="act-list">${body}</ol>` +
        pager(start, PAGE, entriesOnPage) +
        notice(caveat) +
        foot
      );
    },
    entriesOnPage,
    PAGE
  );
}
bootstrapWidget('transparenta-legal-references', 'legal_links', references);
