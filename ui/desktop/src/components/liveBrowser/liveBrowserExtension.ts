/**
 * Live Browser ↔ Goose wiring.
 *
 * Registers the Live Browser runtime's MCP endpoint (streamable HTTP,
 * loopback-only, bearer-token authorized) as a Goose extension so the agent
 * gets the browser_* tools. The SAME Playwright Page the user watches in the
 * panel is the one these tools drive:
 *
 *   Goose agent → MCP browser_* → runtime → Playwright Page → CDP screencast → panel
 *
 * Registration is idempotent: if the extension already exists with the same
 * URI we do nothing; if the runtime restarted on a new port we replace the
 * stale entry.
 */
import {
  addConfigExtension,
  getConfiguredExtensions,
  removeConfigExtension,
  setConfigExtensionEnabled,
} from '../../acp/extensions';

export const LIVE_BROWSER_EXTENSION_NAME = 'local-ai-live-browser';

const LIVE_BROWSER_EXTENSION_DESCRIPTION =
  'Local AI Desktop Live Browser: the same Chromium page the user watches in the Live Browser panel. ' +
  'Tools: browser_open (navigate to URL), browser_back/browser_forward/browser_reload, browser_state (url/title/ownership), ' +
  'browser_read (page text), browser_inspect (element info incl. CSS/selector/a11y), browser_click, browser_fill, browser_scroll, ' +
  'browser_set_viewport, browser_screenshot (full or region crop), browser_list_areas, browser_describe_area (bounded context of a user selection), ' +
  'browser_ground_region, browser_set_area_status, browser_check_area, browser_take_control, browser_release_input. ' +
  'Coordinates are CSS pixels; region geometry is document-space CSS px.';

function mcpUri(endpoint: { url: string }): string {
  return `${endpoint.url.replace(/\/+$/, '')}/mcp`;
}

/**
 * True when the Live Browser extension is registered but explicitly disabled
 * in the Goose config (Settings → Extensions toggle). A missing entry means
 * "not registered yet" (first launch), not "disabled".
 */
export async function isLiveBrowserConfigDisabled(): Promise<boolean> {
  try {
    const { extensions } = await getConfiguredExtensions();
    const entry = extensions.find((e) => e.name === LIVE_BROWSER_EXTENSION_NAME);
    return !!entry && entry.enabled === false;
  } catch {
    return false;
  }
}

function liveBrowserApi() {
  return typeof window !== 'undefined' ? window.electron : undefined;
}

/** Stop the Node runtime outright. Callers decide when this is warranted;
 * the wiring hook and the panel bootstrap restart it on demand. */
export async function stopLiveBrowserRuntime(): Promise<void> {
  try {
    await liveBrowserApi()?.liveBrowserStop?.();
  } catch {
    // Stopping is best-effort; a surviving process is cleaned up on the next
    // disable check or at app quit.
  }
}

// The Live Browser panel can keep the runtime alive for manual browsing even
// while the agent extension is disabled; the wiring hook must not stop the
// runtime out from under an open panel.
let panelCount = 0;

export function setLiveBrowserPanelActive(active: boolean): void {
  panelCount = Math.max(0, panelCount + (active ? 1 : -1));
}

export function isLiveBrowserPanelActive(): boolean {
  return panelCount > 0;
}

/** Stop the Node runtime only while the extension is disabled in config and
 * no panel is browsing through it, so toggling unrelated extensions never
 * kills a live browser. */
export async function stopLiveBrowserRuntimeIfDisabled(): Promise<void> {
  if (isLiveBrowserPanelActive()) return;
  if (await isLiveBrowserConfigDisabled()) {
    await stopLiveBrowserRuntime();
  }
}

/**
 * Make sure the Live Browser MCP extension is registered and enabled for the
 * given runtime endpoint. Safe to call repeatedly.
 */
export async function ensureLiveBrowserExtension(endpoint: { url: string; token: string }): Promise<void> {
  const uri = mcpUri(endpoint);
  const { extensions } = await getConfiguredExtensions();
  const entry = extensions.find((e) => e.name === LIVE_BROWSER_EXTENSION_NAME);
  if (entry) {
    // The runtime may restart on the same port. URI equality alone must not
    // retain the old bearer key.
    if (entry.type === 'streamable_http' && entry.uri === uri &&
        Object.entries(entry.headers ?? {}).some(([name,value])=>
          name.toLowerCase()==='authorization' && value===`Bearer ${endpoint.token}`)) {
      if (!entry.enabled && entry.configKey) {
        await setConfigExtensionEnabled(entry.configKey, true);
      }
      return; // already registered for this endpoint
    }
    // Local AI Desktop: configExtensionsAdd upserts the canonical key. Removing it
    // first lets concurrent session loads see a temporarily missing browser.
    if (entry.configKey && entry.configKey !== LIVE_BROWSER_EXTENSION_NAME) {
      await removeConfigExtension(entry.configKey);
    }
  }
  await addConfigExtension(
    {
      type: 'streamable_http',
      name: LIVE_BROWSER_EXTENSION_NAME,
      description: LIVE_BROWSER_EXTENSION_DESCRIPTION,
      uri,
      headers: { authorization: `Bearer ${endpoint.token}` },
      env_keys: [],
      timeout: 60_000,
    },
    true,
  );
}
