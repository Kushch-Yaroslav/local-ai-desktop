// Local AI Desktop: refresh the app-owned browser binding before session init.
import type { GooseExtension } from '@aaif/goose-acp-client';
import type { McpServer } from '@agentclientprotocol/sdk';
import { getConfiguredExtensions, extensionConfigToGooseExtension } from './extensions';
import { getSessionExtensions } from './session-extensions';
import {
  ensureLiveBrowserExtension,
  LIVE_BROWSER_EXTENSION_NAME,
} from '../components/liveBrowser/liveBrowserExtension';

function managedUri(value: string): boolean {
  return /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(value);
}

async function currentBinding() {
  if (!window.electron.liveBrowserStart) return;
  try {
    const { extensions } = await getConfiguredExtensions();
    const entry = extensions.find((e) => e.name === LIVE_BROWSER_EXTENSION_NAME);
    if (!entry?.enabled || entry.type !== 'streamable_http' || !managedUri(entry.uri)) return;
    const runtime = await window.electron.liveBrowserStart();
    if (!runtime.ok || !runtime.endpoint) return;
    await ensureLiveBrowserExtension(runtime.endpoint);
    return {
      ...entry,
      uri: runtime.endpoint.url.replace(/\/+$/, '') + '/mcp',
      headers: { authorization: 'Bearer ' + runtime.endpoint.token },
    };
  } catch {
    console.warn('App-owned Live Browser binding unavailable before session initialization');
    return undefined;
  }
}

export async function prepareHostBrowserBinding(
  selected?: GooseExtension[]
): Promise<GooseExtension[] | undefined> {
  const binding = await currentBinding();
  if (!binding) return selected;
  const replacement = extensionConfigToGooseExtension(binding);
  return selected?.map((extension) =>
    extension.type === 'mcp' &&
    extension.server.name === LIVE_BROWSER_EXTENSION_NAME &&
    'url' in extension.server &&
    managedUri(extension.server.url) &&
    replacement
      ? replacement
      : extension
  );
}

// session/load replaces named MCP servers before Goose starts the saved extensions.
// Never add a browser to a chat that removed it or replace a custom remote server.
export async function restoredBrowserServers(sessionId: string): Promise<McpServer[]> {
  const binding = await currentBinding();
  if (!binding) return [];
  try {
    const saved = (await getSessionExtensions(sessionId)).find(
      (e) => e.name === LIVE_BROWSER_EXTENSION_NAME
    );
    if (saved?.type !== 'streamable_http' || !managedUri(saved.uri)) return [];
    if (
      saved.uri === binding.uri &&
      Object.entries(saved.headers ?? {}).some(
        ([key, value]) =>
          key.toLowerCase() === 'authorization' && value === binding.headers.authorization
      )
    )
      return [];
    return [
      {
        type: 'http',
        name: LIVE_BROWSER_EXTENSION_NAME,
        url: binding.uri,
        headers: [{ name: 'authorization', value: binding.headers.authorization }],
        _meta: { timeout: saved.timeout ?? binding.timeout ?? 60000 },
      },
    ];
  } catch {
    console.warn('Cannot inspect saved Live Browser binding before session load');
    return [];
  }
}
