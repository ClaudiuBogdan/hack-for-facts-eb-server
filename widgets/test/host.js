/** Browser side of the offline test. One sandboxed SDK app per frame. */
import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';

export async function connect(
  parent,
  { html, width, locale, theme, result, arguments: args, call, link }
) {
  const frame = document.createElement('iframe');
  frame.title = 'Transparenta.eu';
  frame.style.width = width + 'px';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  parent.replaceChildren(frame);
  const bridge = new AppBridge(
    null,
    { name: 'Transparenta offline', version: '1' },
    { ...(call && { serverTools: {} }), openLinks: {} },
    {
      hostContext: {
        theme,
        locale,
        displayMode: 'inline',
        availableDisplayModes: ['inline'],
        platform: 'web',
        containerDimensions: { width },
      },
    }
  );
  bridge.onsizechange = ({ height }) => {
    frame.style.height = Math.ceil(height) + 'px';
  };
  bridge.onopenlink = async ({ url }) => link?.(url) ?? { isError: true };
  if (call) bridge.oncalltool = ({ name, arguments: params }) => call(name, params);
  const init = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('App initialization timed out')), 6000);
    bridge.oninitialized = async () => {
      try {
        await bridge.sendToolInput({ arguments: args ?? {} });
        await bridge.sendToolResult(result);
        clearTimeout(timer);
        resolve();
      } catch (error) {
        reject(error);
      }
    };
  });
  await bridge.connect(new PostMessageTransport(frame.contentWindow, frame.contentWindow));
  frame.srcdoc = html;
  await init;
  return { frame, bridge };
}
