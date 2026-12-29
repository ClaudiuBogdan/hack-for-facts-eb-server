import {
  band,
  compatible,
  differenceFromParent,
  mapView,
  percentLabel,
  sortChange,
  type Area,
  type MapView,
} from './model.js';
import { bootstrapWidget, type ToolEnvelope, type WidgetHost } from '../lib/bootstrap.js';
import { heading, icon, notice, pager, paint, source } from '../lib/card.js';
import { esc, say } from '../lib/format.js';
import { digits } from '../lib/precise.js';

const TOOL = 'compare_ins_population';
const PAGE = 6;
const fold = (v: string) =>
  v
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[-.,\s]+/gu, ' ')
    .trim();
const count = (v: Area['before']) => (v === null ? '—' : digits(v));
const rate = (a: Area) => esc(percentLabel(a.percent));
const kind = (a: Area) => band(a.percent).slice(0, 1);
const month = (year: number) => say('1 ian. ', '1 Jan ') + String(year);

function graphic(view: MapView, selected: Area): string {
  const layer = view.layer;
  if (!layer) return '';
  const local = view.parent.code !== 'RO';
  const [x0, y0, x1, y1] = layer.box;
  const w = x1 - x0,
    h = y1 - y0,
    p = Math.round(Math.max(w, h) / 42);
  const rows = new Map(view.rows.map((r) => [r.code, r]));
  const chosen = layer.paths[selected.code];
  const shapes: string[] = [],
    labels: string[] = [];
  for (const [code, [x, y, path]] of Object.entries(layer.paths)) {
    const row = rows.get(code),
      colour = band(row?.percent ?? null);
    // Paths and label coordinates come solely from the generated public geography.
    shapes.push(
      `<path d="${path}" class="area ${colour}" ${row ? `data-place="${code}"` : ''} vector-effect="non-scaling-stroke"/>`
    );
    if (!local) {
      const offset = code === 'IF' ? -12 : code === 'B' ? 3 : 0;
      labels.push(
        `<text x="${x}" y="${y + offset}" class="county-label ${colour} ${code === selected.code ? 'live' : ''} ${['B', 'IF'].includes(code) ? 'tiny' : ''}">${code}</text>`
      );
    }
  }
  const trace = chosen
    ? `<path class="halo" d="${chosen[2]}" vector-effect="non-scaling-stroke"/><path class="outline" d="${chosen[2]}" vector-effect="non-scaling-stroke"/>${local ? `<circle class="pin" cx="${chosen[0]}" cy="${chosen[1]}" r="${Math.round(Math.max(w, h) / 75)}" vector-effect="non-scaling-stroke"/>` : ''}`
    : '';
  const missing = view.missingRows > 0 || view.rows.some((r) => r.percent === null);
  const zero = view.rows.some((r) => r.percent?.isZero() === true);
  const alt =
    selected.name +
    ' ' +
    percentLabel(selected.percent) +
    say('. Datele exacte sunt în tabel.', '. Exact values are in the table.');
  return `<div class="canvas"><div class="mapbox ${local ? 'zoomed' : ''}">
  <svg class="country" viewBox="${x0 - p} ${y0 - p} ${w + 2 * p} ${h + 2 * p}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(alt)}">
   <defs><pattern id="gap" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="scale(${Math.max(w, h) / 400})"><rect width="7" height="7" fill="var(--soft)"/><path d="M0 7 7 0" stroke="var(--muted)" stroke-width="1"/></pattern></defs>
   <g fill-rule="evenodd">${shapes.join('')}</g><g class="trace">${trace}${labels.join('')}</g></svg>
   <div class="tip" hidden></div></div>
   <div class="legend ${zero ? 'zeros' : ''}"><div class="ramp">${['d3', 'd2', 'd1', 'g1', 'g2', 'g3'].map((c) => `<span class="${c}"></span>`).join('')}</div>
    <div class="ticks"><span>−5%</span><span>−2%</span><span class="zero">0%</span><span>+2%</span><span>+5%</span></div></div>
    ${missing ? `<p class="missing-key">${say('Hașurat · fără procent comparabil', 'Hatched · no comparable percentage')}</p>` : ''}
  </div>`;
}

function render(output: ToolEnvelope, host: WidgetHost): () => void {
  const initial = mapView(output);
  const { root, signal } = host;
  if (!initial) {
    const fallback = () =>
      paint(
        root,
        notice(
          say(
            'Datele nu pot fi comparate. Consultă răspunsul text.',
            'The data cannot be compared. See the text answer.'
          )
        )
      );
    fallback();
    return fallback;
  }
  const canMap = (v: MapView) =>
    v.layer !== undefined &&
    v.rows.length > 1 &&
    v.missingShapes === 0 &&
    v.rows.some((r) => r.percent !== null);
  const localKey = (v: MapView) =>
    v.rows.find((r) => r.code === v.layer?.seat)?.code ?? v.parent.code;
  let view: MapView = initial,
    selected = initial.rows.length === 1 ? initial.rows[0]!.code : localKey(initial);
  let list = !canMap(view),
    query = '',
    start = 0,
    order: 'name' | 'desc' | 'asc' = 'desc';
  let cache: MapView | undefined;
  let generation = 0,
    busy = false,
    failed = false;
  const selectedArea = () => view.rows.find((r) => r.code === selected) ?? view.parent;
  const local = () => view.parent.code !== 'RO';
  const go = (next: MapView, key = localKey(next)) => {
    generation++;
    busy = false;
    failed = false;
    view = next;
    selected = key;
    query = '';
    start = 0;
    list = !canMap(view);
    order = 'desc';
  };
  const countyName = (name: string) => say('Județul ' + name, name + ' County');
  const scope = () =>
    !local()
      ? say('România', 'Romania')
      : view.parent.code === 'B'
        ? view.parent.name
        : countyName(view.parent.name);
  function table() {
    const term = fold(query);
    const filtered = view.rows.filter((r) => !term || fold(r.name + ' ' + r.code).includes(term));
    filtered.sort((a, b) =>
      order === 'name' ? a.name.localeCompare(b.name, 'ro') : sortChange(a, b, order === 'desc')
    );
    const sortButton = (key: 'name' | 'delta', label: string) => {
      const active = (key === 'name') === (order === 'name');
      const descending = order === 'desc';
      const state = !active
        ? say('sortează', 'sort')
        : descending
          ? say('descrescător', 'descending')
          : say('crescător', 'ascending');
      return `<button data-sort="${key}" aria-pressed="${active}" aria-label="${label} · ${state}">${label}${active ? icon(descending ? 'down' : 'up', 13) : ''}</button>`;
    };
    return `<div class="grid-header">${sortButton('name', local() ? say('Localitate', 'Locality') : say('Județ', 'County'))}
    <span>${view.from}</span><span>${view.to}</span>${sortButton('delta', say('Variație', 'Change'))}</div>
    <div class="map-lines">${
      filtered
        .slice(start, start + PAGE)
        .map(
          (r) =>
            `<button class="grid-row ${r.code === selected ? 'selected' : ''}" aria-pressed="${r.code === selected}" data-pick="${r.code}"><span>${esc(r.name)}<small>${local() ? 'SIRUTA ' : ''}${r.code}</small></span><span>${count(r.before)}</span><span>${count(r.after)}</span><b class="change ${kind(r)}">${rate(r)}</b></button>`
        )
        .join('') ||
      notice(
        say(
          'Niciun rezultat aici. Încearcă alt nume sau cod.',
          'No match here. Try another name or code.'
        )
      )
    }</div>
    ${pager(start, PAGE, filtered.length)}`;
  }
  function stats(a: Area) {
    const delta =
      a.delta === null
        ? say('Valoare lipsă sau ambiguă', 'Missing or ambiguous value')
        : a.delta.isZero()
          ? say('Fără schimbare', 'No change')
          : digits(a.delta, undefined, true) +
            ' ' +
            say(
              a.delta.abs().eq(1) ? 'persoană' : 'persoane',
              a.delta.abs().eq(1) ? 'person' : 'people'
            );
    const label =
      a.code === 'RO' ? scope() : local() || a.code === 'B' ? a.name : countyName(a.name);
    const drill = () => {
      if ((local() && view.parent.code === 'B') || (!local() && a.code === 'B'))
        return `<span class="capital">${say('Un singur municipiu, fără date pe sectoare.', 'City total only. No district breakdown.')}</span>`;
      if (local() || a.code === 'RO')
        return canMap(view)
          ? `<button data-list class="soft">${icon('search')}${local() ? say('Altă localitate', 'Find a locality') : say('Alege județul', 'Choose county')}</button>`
          : '';
      if (!host.follow)
        return `<span class="capital">${say('Detaliile pe localități nu sunt disponibile în acest client.', 'This host cannot open localities.')}</span>`;
      return `<button class="soft" data-drill ${busy ? 'disabled' : ''}>${busy ? say('Se încarcă…', 'Loading…') : failed ? say('Reîncearcă', 'Retry') : say('Vezi localitățile', 'See localities')}${icon('arrow')}</button>`;
    };
    return `<div class="stat"><div class="statfocus" aria-live="polite" aria-atomic="true">
     <h3>${esc(label)}</h3><b class="big ${kind(a)}">${rate(a)}</b><p class="delta">${esc(delta)}</p>
     ${a.delta !== null && a.before?.isZero() ? `<p class="delta">${say('Procent nedefinit · bază zero', 'Percentage undefined · zero base')}</p>` : ''}
    </div><div class="statdetail"><dl><div><dt>${view.from}</dt><dd>${count(a.before)}</dd></div><div><dt>${view.to}</dt><dd>${count(a.after)}</dd></div></dl>
    ${a !== view.parent && view.parent.code !== 'B' ? `<div class="context"><span>${esc(scope())}</span><b>${rate(view.parent)}</b></div>` : ''}
    </div><div class="btnrow">${drill()}</div></div>`;
  }
  function draw(focus?: string) {
    const a = selectedArea(),
      showMap = canMap(view),
      single = view.rows.length === 1;
    const title = say('Evoluția populației după domiciliu', 'Change in population by domicile');
    const top = heading(
      title,
      month(view.from) + ' – ' + month(view.to),
      showMap ? (list ? say('Hartă', 'Map') : say('Tabel', 'Table')) : undefined,
      list ? 'map' : 'table'
    );
    const back =
      view !== initial
        ? `<button data-back>${icon('back')} ${say('Județe', 'Counties')}</button><i>/</i>`
        : '';
    const trail = local()
      ? `<nav class="trail">${back}<b>${esc(scope())}</b><span>${view.rows.length} ${single ? say('localitate', 'locality') : say(view.rows.length >= 20 && view.rows.length < 100 ? 'de localități' : 'localități', 'localities')}</span></nav>`
      : '';
    const find = local()
      ? say('Nume sau cod SIRUTA', 'Locality or SIRUTA code')
      : say('Caută județ sau indicativ', 'Find a county or code');
    const main = single
      ? `<div class="city">${stats(view.rows[0]!)}</div>`
      : list
        ? `<label class="find">${icon('search')}<input type="search" maxlength="80" autocomplete="off" spellcheck="false" placeholder="${find}" aria-label="${find}" value="${esc(query)}"></label><div class="listing">${table()}</div>${!showMap ? stats(a) : ''}`
        : `<div class="mapstage">${graphic(view, a)}${stats(a)}</div>`;
    const message = failed
      ? notice(
          say(
            'Nu s-au putut verifica localitățile. Rămân afișate județele.',
            'Localities could not be verified. County figures are still shown.'
          )
        )
      : '';
    const gaps =
      view.missingShapes || view.missingRows
        ? notice(
            say(
              'Lista sursei diferă de contururile disponibile. Compară valorile din tabel.',
              'Source rows differ from available outlines. Check the table.'
            )
          )
        : '';
    const proof = source(
      'INS · POP107D',
      [
        [
          say('Selecție', 'Selection'),
          (a.code === 'RO' ? scope() : a.name) +
            ' · ' +
            (local() && a !== view.parent ? 'SIRUTA ' : '') +
            a.code,
        ],
        [
          say('Bază', 'Basis'),
          say(
            'Persoane cu domiciliul înregistrat la 1 ianuarie. Populația rezidentă este o măsură diferită.',
            'Registered domicile on 1 January. Resident population is a different measure.'
          ),
        ],
        [
          say('Calcul', 'Calculation'),
          say(
            'Diferența dintre date împărțită la valoarea inițială. Fără procent pentru o bază zero sau date lipsă.',
            'Difference divided by the initial figure. No percentage for zero baselines or missing data.'
          ),
        ],
        [
          say('Acoperire', 'Coverage'),
          `${view.rows.filter((r) => r.percent !== null).length} / ${view.rows.length} ${say('cu variație procentuală disponibilă. București este un singur municipiu.', 'have a percentage change. Bucharest is counted once.')}`,
        ],
        [
          say('Total publicat', 'Published total'),
          differenceFromParent(view)
            ? say(
                'Suma valorilor locale diferă de totalul publicat. Le păstrăm separat.',
                'The sum differs from the published total. The two are kept separate.'
              )
            : say(
                'Comparația folosește valoarea distinctă raportată pentru nivelul superior.',
                'The benchmark uses a separate observation for the parent level.'
              ),
        ],
        [
          say('Legendă', 'Legend'),
          showMap
            ? say(
                'Violet pentru scăderi, verde pentru creșteri. Gri înseamnă zero. Pragurile folosesc variația nerotunjită.',
                'Violet means decline, teal means growth and grey means exactly zero. Thresholds use unrounded change.'
              )
            : null,
        ],
        [
          say('Limite', 'Boundaries'),
          say(
            'ANCPI prin geo-spatial.org · OGL-ROU 1.0. Limite simplificate.',
            'ANCPI via geo-spatial.org · OGL-ROU 1.0. Simplified boundaries.'
          ),
        ],
      ],
      [
        ['POP107D', view.link],
        ['geo-spatial.org', 'https://geo-spatial.org/vechi/download/romania-seturi-vectoriale'],
        ['OGL-ROU 1.0', 'https://data.gov.ro/base/images/logoinst/OGL-ROU-1.0.pdf'],
      ],
      say('ediția ', 'revision ') + view.revision
    );
    paint(root, top + trail + main + message + gaps + proof, focus);
  }

  async function drill() {
    const target = selectedArea();
    if (!host.follow || busy || local() || target === view.parent || target.code === 'B') return;
    const request = ++generation;
    busy = true;
    failed = false;
    draw();
    const response =
      cache?.parent.code === target.code
        ? undefined
        : await host.follow({
            fromYear: view.from,
            toYear: view.to,
            countyCode: target.code,
            expectedRevision: view.revision,
          });
    if (request !== generation || signal.aborted) return;
    const next =
      cache?.parent.code === target.code ? cache : response ? mapView(response) : undefined;
    busy = false;
    if (!next || !compatible(view, target, next)) {
      failed = true;
      draw('[data-drill]');
      return;
    }
    cache = next;
    go(next);
    draw('[data-back]');
  }

  root.addEventListener(
    'click',
    (e) => {
      const button =
        e.target instanceof Element ? e.target.closest<HTMLElement>('button,[data-place]') : null;
      if (!button || button.hasAttribute('disabled')) return;
      const data = button.dataset;
      if ('back' in data) {
        go(initial!, view.parent.code);
        draw('[data-mode]');
        return;
      }
      if ('drill' in data) {
        void drill();
        return;
      }
      if ('mode' in data || 'list' in data) {
        generation++;
        failed = false;
        busy = false;
        list = !list;
        query = '';
        start = 0;
        draw(list && 'list' in data ? '[type=search]' : '[data-mode]');
        return;
      }
      if (data['sort']) {
        order = data['sort'] === 'name' ? 'name' : order === 'desc' ? 'asc' : 'desc';
        start = 0;
        draw('[data-sort="' + data['sort'] + '"]');
        return;
      }
      if (data['page']) {
        start += Number(data['page']) * PAGE;
        draw('[data-pick]');
        return;
      }
      const code = data['place'] ?? data['pick'];
      if (!code || !view.rows.some((r) => r.code === code)) return;
      generation++;
      selected = code;
      failed = false;
      busy = false;
      list = !canMap(view);
      draw(
        data['pick'] ? (canMap(view) ? '[data-mode]' : '[data-pick="' + code + '"]') : undefined
      );
    },
    { signal }
  );
  root.addEventListener(
    'input',
    (e) => {
      if (!(e.target instanceof HTMLInputElement) || e.target.type !== 'search') return;
      query = e.target.value;
      start = 0;
      const box = root.querySelector('.listing');
      if (box) box.innerHTML = table();
    },
    { signal }
  );
  root.addEventListener(
    'keydown',
    (e) => {
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        (e.target instanceof HTMLInputElement && e.target.value)
      )
        return;
      if (list && canMap(view)) {
        list = false;
        draw('[data-mode]');
      } else if (view !== initial) {
        go(initial!, view.parent.code);
        draw('[data-mode]');
      }
    },
    { signal }
  );
  const hide = () => {
    const tip = root.querySelector<HTMLElement>('.tip');
    if (tip) tip.hidden = true;
  };
  root.addEventListener('pointerleave', hide, { signal });
  root.addEventListener(
    'pointermove',
    (ev) => {
      if (ev.pointerType === 'touch') return;
      const el =
        ev.target instanceof Element ? ev.target.closest<SVGElement>('[data-place]') : null;
      const row = el && view.rows.find((r) => r.code === el.dataset['place']);
      const tip = root.querySelector<HTMLElement>('.tip'),
        box = root.querySelector('.mapbox')?.getBoundingClientRect();
      if (!row || row.code === selected || !tip || !box) {
        hide();
        return;
      }
      tip.textContent = row.name + '  ' + percentLabel(row.percent);
      tip.hidden = false;
      tip.style.left =
        Math.max(
          0,
          Math.min(box.width - tip.offsetWidth, ev.clientX - box.x - tip.offsetWidth / 2)
        ) + 'px';
      tip.style.top =
        (ev.clientY - box.y < 38
          ? ev.clientY - box.y + 11
          : ev.clientY - box.y - tip.offsetHeight - 10) + 'px';
    },
    { signal }
  );
  draw();
  return () => draw();
}
bootstrapWidget('transparenta-ins-population', 'ins_population_change', render, TOOL);
