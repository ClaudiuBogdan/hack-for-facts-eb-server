/**
 * Widget bootstrap — one `App` per iframe, wired for theme + tool results.
 *
 * The host pushes `ui/notifications/tool-result` after render; we hand the
 * `structuredContent` (the kernel `McpToolOutput`) to the widget's render
 * function. `autoResize` keeps the iframe height synced to the document.
 */

import { App } from '@modelcontextprotocol/ext-apps';

import { httpLink } from './links.js';

import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps';

export interface ToolEnvelope {
  readonly ok: boolean;
  readonly kind: string;
  readonly query?: unknown;
  readonly link?: string;
  readonly item?: unknown;
  readonly items?: readonly unknown[];
  readonly meta?: Record<string, unknown>;
  readonly summary?: string;
  readonly error?: string;
}

const applyTheme = (context: McpUiHostContext | undefined): void => {
  const theme = context?.theme;
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.dataset['theme'] = theme;
  }
  // No host theme → leave unset so the prefers-color-scheme fallback decides.
};

/**
 * ChatGPT extension layer: theme arrives via `window.openai.theme` +
 * `openai:set_globals`, not the MCP Apps host context. Feature-detected.
 */
const wireOpenaiTheme = (): void => {
  const w = window as { openai?: { theme?: string } };
  const fromGlobal = (): void => {
    const theme = w.openai?.theme;
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.dataset['theme'] = theme;
    }
  };
  fromGlobal();
  window.addEventListener('openai:set_globals', fromGlobal);
};

export const bootstrapWidget = (name: string, render: (output: ToolEnvelope) => void): void => {
  const root = document.getElementById('root');
  if (root === null) return;
  const app = new App(
    { name, version: '1.0.0' },
    { availableDisplayModes: ['inline'] },
    { autoResize: true }
  );

  const showStatus = (text: string): void => {
    const status = document.createElement('p');
    status.className = 'widget-status';
    status.setAttribute('role', 'status');
    status.textContent = text;
    root.replaceChildren(status);
  };
  showStatus('Se încarcă rezultatele…');
  wireOpenaiTheme();

  // Native anchors support Tab, Enter and copying a destination. Let the host
  // handle navigation outside the sandbox.
  root.addEventListener('click', (event) => {
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(anchor instanceof HTMLAnchorElement)) return;
    event.preventDefault();
    const url = httpLink(anchor.href);
    if (url === undefined) return;
    const failed = (): void => {
      if (!anchor.isConnected) return;
      let status = root.querySelector<HTMLElement>('[data-link-status]');
      if (status === null) {
        status = document.createElement('p');
        status.className = 'widget-status';
        status.dataset['linkStatus'] = '';
        status.setAttribute('role', 'status');
        root.append(status);
      }
      status.textContent = 'Linkul nu a putut fi deschis. Puteți copia adresa din meniul linkului.';
    };
    void app
      .openLink({ url })
      .then((response) => {
        if (response.isError === true) failed();
      })
      .catch(failed);
  });

  app.ontoolresult = (result) => {
    const output = result.structuredContent as ToolEnvelope | undefined;
    if (typeof output?.ok !== 'boolean') {
      showStatus(result.isError === true ? 'Cererea a eșuat.' : 'Rezultatul nu poate fi afișat.');
      return;
    }
    render(output);
  };
  app.ontoolcancelled = () => showStatus('Cererea a fost anulată.');
  app.onhostcontextchanged = applyTheme;
  void app
    .connect()
    .then(() => applyTheme(app.getHostContext()))
    .catch(() => {
      showStatus('Nu s-a putut inițializa vizualizarea.');
    });
};
