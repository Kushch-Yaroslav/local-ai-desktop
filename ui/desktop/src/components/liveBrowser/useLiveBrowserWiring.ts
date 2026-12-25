// Register the app-owned Live Browser runtime with Goose MCP.
/**
 * useLiveBrowserWiring — panel-independent wiring of the Live Browser
 * runtime and its Goose MCP extension.
 *
 * Guarantees:
 * - the runtime (Playwright attached to native Electron pages) starts once per app;
 * - the Goose agent sees the browser_* MCP tools even when the panel is
 *   closed (hiding the panel never stops the browser or the agent);
 * - re-registration happens automatically if the runtime endpoint changes;
 * - a disabled extension (config toggle or per-session removal) stops the
 *   Node runtime instead of letting it linger, unless the panel is open and
 *   needs it for manual browsing.
 *
 * All failures are non-fatal: the chat must keep working without the browser.
 */
import { useEffect, useState } from 'react';
import { getConfiguredExtensions } from '../../acp/extensions';
import { getSessionExtensions } from '../../acp/session-extensions';
import { LiveBrowserClient } from './liveBrowserClient';
import {
  ensureLiveBrowserExtension,
  isLiveBrowserPanelActive,
  LIVE_BROWSER_EXTENSION_NAME,
  stopLiveBrowserRuntime,
} from './liveBrowserExtension';

interface RuntimeEndpoint {
  url: string;
  token: string;
}

async function getEndpoint(): Promise<RuntimeEndpoint | null> {
  const api = typeof window !== 'undefined' ? window.electron : undefined;
  if (!api) return null;
  const status = await api.liveBrowserStatus();
  if (status.running && status.endpoint) {
    return { url: status.endpoint.url, token: status.endpoint.token };
  }
  const result = await api.liveBrowserStart();
  if (result.ok && result.endpoint) {
    return { url: result.endpoint.url, token: result.endpoint.token };
  }
  return null;
}

/**
 * True when the agent cannot use the browser_* tools right now:
 * - the extension is registered but disabled in the Goose config, or
 * - the extension is configured globally but missing from the current
 *   session's selection (per-session removal in the bottom menu). The
 *   session check only applies once an entry exists — before first
 *   registration every session legitimately lacks the extension.
 */
async function isLiveBrowserUnavailable(conversationId?: string): Promise<boolean> {
  try {
    const { extensions } = await getConfiguredExtensions();
    const entry = extensions.find((e) => e.name === LIVE_BROWSER_EXTENSION_NAME);
    if (entry && entry.enabled === false) {
      return true;
    }
    if (entry && conversationId) {
      const sessionExtensions = await getSessionExtensions(conversationId);
      if (!sessionExtensions.some((e) => e.name === LIVE_BROWSER_EXTENSION_NAME)) {
        return true;
      }
    }
  } catch {
    // A failing lookup (e.g. a hub id that is not an ACP session) must not
    // suppress the runtime.
    return false;
  }
  return false;
}

// Module-level guards: the wiring is global (one runtime, one extension),
// so concurrent BaseChat instances must not race each other.
let inFlight: Promise<boolean> | null = null;
let registeredEndpointKey: string | null = null;

function ensureWired(): Promise<boolean> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const endpoint = await getEndpoint();
    if (!endpoint) {
      throw new Error('live-browser runtime is not available');
    }
    const key = `${endpoint.url}|${endpoint.token}`;
    if (registeredEndpointKey !== key) {
      await ensureLiveBrowserExtension(endpoint);
      registeredEndpointKey = key;
    }
    return true;
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

export function useLiveBrowserWiring(
  enabled: boolean,
  conversationId?: string,
  agentActive = false
): {
  extensionRegistered: boolean;
  wiringError: string | null;
} {
  const [extensionRegistered, setExtensionRegistered] = useState(registeredEndpointKey !== null);
  const [wiringError, setWiringError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const run = async () => {
      try {
        if (await isLiveBrowserUnavailable(conversationId)) {
          // The extension is off: don't (re-)register it, and stop the Node
          // runtime so it doesn't linger as a zombie. An open panel may still
          // need the runtime for manual browsing.
          if (!isLiveBrowserPanelActive()) {
            await stopLiveBrowserRuntime();
          }
          if (!cancelled) {
            setExtensionRegistered(false);
            setWiringError(null);
          }
          return;
        }
        const ok = await ensureWired();
        if (!cancelled) {
          setExtensionRegistered(ok);
          setWiringError(null);
        }
      } catch (error) {
        if (!cancelled) {
          setExtensionRegistered(false);
          setWiringError(error instanceof Error ? error.message : String(error));
        }
      }
    };

    void run();

    // The ACP connection can come up later (reconnect); retry until the
    // extension lands (or the disable takes effect).
    const timer = setInterval(() => {
      void run();
    }, 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [enabled, conversationId]);

  useEffect(() => {
    if (!enabled || !conversationId) return;
    let cancelled = false;
    void (async () => {
      if (await isLiveBrowserUnavailable(conversationId)) return;
      if (cancelled) return;
      void window.electron.liveBrowserRegister(conversationId);
      void getEndpoint()
        .then((endpoint) => {
          return endpoint
            ? new LiveBrowserClient(endpoint).setOwnership(
                conversationId,
                agentActive ? 'agent' : 'user'
              )
            : undefined;
        })
        .catch(() => undefined);
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, conversationId, agentActive]);
  return { extensionRegistered, wiringError };
}