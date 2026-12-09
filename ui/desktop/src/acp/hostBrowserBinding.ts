// Local AI Desktop: refresh the app-owned browser binding before session init.
// Never declare an old endpoint stopped or erase runtime uncertainty here.
import type { GooseExtension } from '@aaif/goose-acp-client';
import { getConfiguredExtensions, extensionConfigToGooseExtension } from './extensions';
import { ensureLiveBrowserExtension, LIVE_BROWSER_EXTENSION_NAME } from '../components/liveBrowser/liveBrowserExtension';

export async function prepareHostBrowserBinding(selected?: GooseExtension[]): Promise<GooseExtension[] | undefined> {
  if (!window.electron.liveBrowserStart) return selected;
  try {
    const { extensions } = await getConfiguredExtensions();
    const entry = extensions.find(e => e.name === LIVE_BROWSER_EXTENSION_NAME);
    // Preserve disabled/unrelated user extensions and ordinary Host behaviour.
    if (!entry?.enabled || entry.type !== 'streamable_http') return selected;
    const uri = new URL(entry.uri);
    if (uri.protocol !== 'http:' || uri.hostname !== '127.0.0.1' || !uri.port ||
        uri.pathname !== '/mcp' || uri.search || uri.hash || uri.username || uri.password) return selected;
    const runtime = await window.electron.liveBrowserStart();
    if (runtime.ok && runtime.endpoint) {
      await ensureLiveBrowserExtension(runtime.endpoint);
      const replacement = extensionConfigToGooseExtension({ ...entry,
        uri: runtime.endpoint.url.replace(/\/+$/, '') + '/mcp',
        headers: { authorization: `Bearer ${runtime.endpoint.token}` },
      });
      return selected?.map(extension => extension.type === 'mcp' &&
        extension.server.name === LIVE_BROWSER_EXTENSION_NAME && 'url' in extension.server &&
        extension.server.url === entry.uri && replacement ? replacement : extension);
    }
  } catch {
    // Failed startup must not prevent ordinary Host chat. The existing runtime
    // guards still account for an unattested MCP owner and may refuse a switch.
    console.warn('App-owned Live Browser binding unavailable before session initialization');
  }
  return selected;
}
