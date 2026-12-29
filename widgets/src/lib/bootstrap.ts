/** One SDK bridge per iframe. A replacement result owns a fresh interaction lifetime. */
import { App } from '@modelcontextprotocol/ext-apps';
import { say } from './format.js';
import { httpLink } from './links.js';

export interface ToolEnvelope {
  readonly ok: boolean;
  readonly kind: string;
  readonly query?: unknown;
  readonly link?: string;
  readonly item?: unknown;
  readonly items?: readonly unknown[];
  readonly value?: unknown;
  readonly coverage?: unknown;
  readonly evidence?: unknown;
  readonly meta?: Record<string, unknown>;
  readonly summary?: string;
  readonly error?: string;
  readonly errorCode?: string;
}

export interface WidgetHost {
  readonly root: HTMLElement;
  readonly signal: AbortSignal;
  /** Only the explicitly bound operation, and only on a host supporting tool calls. */
  readonly follow?: (args: Record<string, unknown>) => Promise<ToolEnvelope | undefined>;
}

const envelope = (value: unknown): ToolEnvelope | undefined => {
  if (typeof value !== 'object' || value === null) return;
  const item = value as Partial<ToolEnvelope>;
  if (typeof item.ok !== 'boolean' || typeof item.kind !== 'string') return;
  return item as ToolEnvelope;
};

/** Mount once per result. Language changes redraw without rebinding listeners. */
export function bootstrapWidget(
  name: string,
  kind: string,
  render: (output: ToolEnvelope, host: WidgetHost) => () => void,
  followTool?: string
): void {
  const root = document.getElementById('root');
  if (root === null) return;
  const app = new App(
    { name, version: '1.0.0' },
    { availableDisplayModes: ['inline'] },
    { autoResize: true }
  );
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  let hostTheme = false;
  const systemTheme = () => {
    if (!hostTheme) document.documentElement.dataset['theme'] = media.matches ? 'dark' : 'light';
  };
  systemTheme();
  media.addEventListener('change', systemTheme);
  let lifetime: AbortController | undefined;
  let redraw: (() => void) | undefined;

  function clear() {
    lifetime?.abort();
    lifetime = undefined;
    redraw = undefined;
    root?.replaceChildren();
  }
  function status(ro: string, en: string) {
    clear();
    const p = document.createElement('p');
    p.className = 'widget-status';
    p.setAttribute('role', 'status');
    redraw = () => {
      p.textContent = say(ro, en);
    };
    redraw();
    root?.append(p);
  }
  function context(ctx?: { theme?: string; locale?: string }) {
    if (ctx?.theme === 'light' || ctx?.theme === 'dark') {
      hostTheme = true;
      document.documentElement.dataset['theme'] = ctx.theme;
    }
    if (ctx?.locale) {
      const lang = /^en(?:[-_]|$)/iu.test(ctx.locale) ? 'en' : 'ro';
      if (document.documentElement.lang !== lang) {
        document.documentElement.lang = lang;
        redraw?.();
      }
    }
  }
  // Some ChatGPT hosts publish these fields through the extension event.
  const globals = () =>
    context((window as { openai?: { theme?: string; locale?: string } }).openai);
  globals();
  window.addEventListener('openai:set_globals', globals);
  status('Se încarcă rezultatele…', 'Loading results…');

  root.addEventListener('click', (event) => {
    const a = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(a instanceof HTMLAnchorElement)) return;
    event.preventDefault();
    const url = httpLink(a.getAttribute('href'));
    if (url === undefined) return;
    const failure = () => {
      if (!root.contains(a)) return;
      let note = root.querySelector<HTMLElement>('[data-link-status]');
      if (!note) {
        note = document.createElement('p');
        note.className = 'widget-status';
        note.dataset['linkStatus'] = '';
        note.setAttribute('role', 'status');
        root.append(note);
      }
      note.textContent = say(
        'Linkul nu a putut fi deschis. Poți copia adresa din meniul linkului.',
        'Unable to open the link. Copy its address from the link menu.'
      );
    };
    void app
      .openLink({ url })
      .then((r) => {
        if (r.isError === true) failure();
      })
      .catch(failure);
  });
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const details = e.target instanceof Element ? e.target.closest('details[open]') : null;
    if (details instanceof HTMLDetailsElement) {
      details.open = false;
      details.querySelector('summary')?.focus({ preventScroll: true });
      e.preventDefault();
    }
  });
  app.ontoolresult = (result) => {
    clear();
    context(app.getHostContext());
    const output = envelope(result.structuredContent);
    if (result.isError === true || output?.ok === false) {
      if (output?.errorCode === 'AUTH_REQUIRED')
        status('Autentifică-te pentru a continua.', 'Sign in to continue.');
      else
        status('Date indisponibile pentru această cerere.', 'Data unavailable for this request.');
      return;
    }
    const unsupported = () =>
      status(
        'Rezultatul nu poate fi afișat. Consultă răspunsul text.',
        'Cannot display this result. See the text answer.'
      );
    if (!output || output.kind !== kind) {
      unsupported();
      return;
    }
    lifetime = new AbortController();
    const { signal } = lifetime;
    const host: WidgetHost = {
      root,
      signal,
      ...(followTool !== undefined &&
        app.getHostCapabilities()?.serverTools !== undefined && {
          follow: async (args: Record<string, unknown>) => {
            if (signal.aborted) return;
            try {
              const reply = await app.callServerTool(
                { name: followTool, arguments: args },
                { signal, timeout: 30000 }
              );
              const data = envelope(reply.structuredContent);
              if (
                signal.aborted ||
                reply.isError === true ||
                data?.ok !== true ||
                data.kind !== kind
              )
                return;
              return data;
            } catch {
              return;
            }
          },
        }),
    };
    try {
      redraw = render(output, host);
    } catch {
      unsupported();
    }
  };
  app.ontoolcancelled = () => status('Cererea a fost anulată.', 'Request cancelled.');
  app.onhostcontextchanged = context;
  app.onteardown = () => {
    clear();
    window.removeEventListener('openai:set_globals', globals);
    media.removeEventListener('change', systemTheme);
    return {};
  };
  void app
    .connect()
    .then(() => context(app.getHostContext()))
    .catch(() => status('Nu s-a putut inițializa vizualizarea.', 'Unable to initialize the view.'));
}
