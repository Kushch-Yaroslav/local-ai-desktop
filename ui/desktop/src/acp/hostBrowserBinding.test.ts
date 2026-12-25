// Local AI Desktop: order the existing app-browser binding before session init.
import { beforeEach, expect, it, vi } from 'vitest';
import { prepareHostBrowserBinding, restoredBrowserServers } from './hostBrowserBinding';
import { getConfiguredExtensions, extensionConfigToGooseExtension } from './extensions';
import { ensureLiveBrowserExtension } from '../components/liveBrowser/liveBrowserExtension';
import type { GooseExtension } from '@aaif/goose-acp-client';
vi.mock('./extensions', () => ({
  getConfiguredExtensions: vi.fn(),
  extensionConfigToGooseExtension: vi.fn(),
}));
vi.mock('../components/liveBrowser/liveBrowserExtension', () => ({
  LIVE_BROWSER_EXTENSION_NAME: 'local-ai-live-browser',
  ensureLiveBrowserExtension: vi.fn(),
}));
const entry = {
  type: 'streamable_http' as const,
  name: 'local-ai-live-browser',
  description: '',
  uri: 'http://127.0.0.1:12345/mcp',
  enabled: true,
};
beforeEach(() => {
  vi.clearAllMocks();
  window.electron = {
    ...window.electron,
    liveBrowserStart: vi
      .fn()
      .mockResolvedValue({
        ok: true,
        endpoint: {
          url: 'http://127.0.0.1:23456',
          token: 'synthetic',
          port: 23456,
          dataDir: '/fixture',
        },
      }),
  };
  vi.mocked(getConfiguredExtensions).mockResolvedValue({ extensions: [entry], warnings: [] });
});
it('refreshes the existing enabled managed binding before use', async () => {
  await prepareHostBrowserBinding();
  expect(ensureLiveBrowserExtension).toHaveBeenCalledWith(
    expect.objectContaining({ url: 'http://127.0.0.1:23456' })
  );
  expect(extensionConfigToGooseExtension).toHaveBeenCalledWith(
    expect.objectContaining({
      uri: 'http://127.0.0.1:23456/mcp',
      headers: { authorization: 'Bearer synthetic' },
    })
  );
});
it('projects the refreshed URI into an already captured session extension list', async () => {
  const old: GooseExtension = {
    type: 'mcp',
    server: { type: 'http', name: entry.name, url: entry.uri, headers: [] },
  };
  const fresh: GooseExtension = {
    type: 'mcp',
    server: { type: 'http', name: entry.name, url: 'http://127.0.0.1:23456/mcp', headers: [] },
  };
  const unrelated: GooseExtension = {
    type: 'mcp',
    server: { type: 'http', name: entry.name, url: 'https://example.com/mcp', headers: [] },
  };
  vi.mocked(extensionConfigToGooseExtension).mockReturnValue(fresh);
  expect(await prepareHostBrowserBinding([old, unrelated])).toEqual([fresh, unrelated]);
  expect(old.server).toHaveProperty('url', entry.uri);
});
it.each([
  { extensions: [] },
  { extensions: [{ ...entry, enabled: false }] },
  { extensions: [{ ...entry, uri: 'https://example.com/mcp' }] },
])('preserves disabled or unrelated configuration', async ({ extensions }) => {
  vi.mocked(getConfiguredExtensions).mockResolvedValue({ extensions, warnings: [] });
  await prepareHostBrowserBinding();
  expect(window.electron.liveBrowserStart).not.toHaveBeenCalled();
  expect(ensureLiveBrowserExtension).not.toHaveBeenCalled();
});
it('does not clear uncertainty or force restart after explicit Stop/start failure', async () => {
  vi.mocked(window.electron.liveBrowserStart).mockResolvedValue({
    ok: false,
    error: 'Stopped by user',
  });
  expect(await prepareHostBrowserBinding([])).toEqual([]);
  expect(ensureLiveBrowserExtension).not.toHaveBeenCalled();
});

import { getSessionExtensions } from './session-extensions';
vi.mock('./session-extensions', () => ({ getSessionExtensions: vi.fn() }));
const saved = { ...entry, extensionKey: entry.name, uri: 'http://127.0.0.1:33199/mcp' };
it('replaces an older chat port and token before loading, even when config was already refreshed', async () => {
  vi.mocked(getSessionExtensions).mockResolvedValue([saved]);
  expect(await restoredBrowserServers('chat')).toEqual([
    {
      type: 'http',
      name: entry.name,
      url: 'http://127.0.0.1:23456/mcp',
      headers: [{ name: 'authorization', value: 'Bearer synthetic' }],
      _meta: { timeout: 60000 },
    },
  ]);
  expect(getSessionExtensions).toHaveBeenCalledWith('chat');
});
it('refreshes credentials even when the OS reused the saved port', async () => {
  vi.mocked(getSessionExtensions).mockResolvedValue([
    { ...saved, uri: 'http://127.0.0.1:23456/mcp', headers: { authorization: 'Bearer stale' } },
  ]);
  expect(await restoredBrowserServers('chat')).toHaveLength(1);
});
it('respects session removal, custom endpoints and already current credentials', async () => {
  vi.mocked(getSessionExtensions)
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ ...saved, uri: 'https://example.com/mcp' }])
    .mockResolvedValueOnce([
      {
        ...saved,
        uri: 'http://127.0.0.1:23456/mcp',
        headers: { Authorization: 'Bearer synthetic' },
      },
    ]);
  for (const id of ['removed', 'custom', 'current'])
    expect(await restoredBrowserServers(id)).toEqual([]);
});
