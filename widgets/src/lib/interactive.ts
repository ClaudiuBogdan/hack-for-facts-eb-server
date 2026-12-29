import { paint } from './card.js';

import type { WidgetHost } from './bootstrap.js';

export interface LocalView {
  readonly alternate: boolean;
  readonly open: number | null;
  readonly start: number;
}

/** All interaction is within this result. This pager never follows a server cursor. */
export function interactive(
  host: WidgetHost,
  body: (view: LocalView) => string,
  count = 0,
  size = 5
): () => void {
  const { root, signal } = host;
  let alternate = false,
    open: number | null = null,
    start = 0;
  const draw = (focus?: string) => paint(root, body({ alternate, open, start }), focus);
  const select = (index: number) => {
    open = open === index ? null : index;
    draw(`[data-sel="${index}"]`);
  };
  root.addEventListener(
    'click',
    (event) => {
      const button =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>('button,[data-band]')
          : null;
      if (!button || button.hasAttribute('disabled')) return;
      const data = button.dataset;
      if ('mode' in data) {
        alternate = !alternate;
        draw('[data-mode]');
        return;
      }
      if (data['page']) {
        const next = start + Number(data['page']) * size;
        if (next < 0 || next >= count) return;
        open = null;
        start = next;
        draw('[data-sel], [data-current], [data-page]:not([disabled])');
        return;
      }
      const i = Number(data['sel'] ?? data['band']);
      if (Number.isInteger(i) && i >= 0) select(i);
    },
    { signal }
  );
  root.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && !event.defaultPrevented && open !== null) select(open);
    },
    { signal }
  );
  draw();
  return () => draw();
}
