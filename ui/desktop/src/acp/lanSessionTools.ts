// Local AI Desktop: combine Ubuntu web access with tools hosted on the connecting Windows client.
import type { McpServer, McpServerHttp } from '@agentclientprotocol/sdk';
import { getAcpClient } from './acpConnection';
import { isExternalBackendWindow } from '../remoteSessionArchive';

function usesWindowsHostTools(): boolean {
  return isExternalBackendWindow() && window.appConfig?.get('GOOSE_CLIENT_TOOL_HOST') === 'windows';
}

function isHttpMcpServer(value: unknown): value is Extract<McpServer, { type: 'http' }> {
  if (!value || typeof value !== 'object') return false;
  const server = value as Partial<McpServerHttp> & { type?: string };
  return (
    server.type === 'http' &&
    typeof server.name === 'string' &&
    typeof server.url === 'string' &&
    Array.isArray(server.headers) &&
    server.headers.every(
      (header) => header && typeof header.name === 'string' && typeof header.value === 'string'
    ) &&
    server.type === 'http'
  );
}

export async function lanSessionMcpServers(): Promise<McpServer[]> {
  if (!usesWindowsHostTools()) return [];

  const client = await getAcpClient();
  const response = await client.connection.agent.request(
    '_local_ai/session_mcp_servers' as never,
    {} as never
  );
  const servers = (response as unknown as { servers?: unknown }).servers;
  if (!Array.isArray(servers) || !servers.length || !servers.every(isHttpMcpServer)) {
    throw new Error('Ubuntu не вернула конфигурацию веб-поиска для Windows-сессии.');
  }

  const windowsHostServer = await window.electron.windowsHostToolsConfig();
  if (!isHttpMcpServer(windowsHostServer)) {
    throw new Error('Windows-host инструменты не запущены на этом ноутбуке.');
  }
  return [...servers, windowsHostServer];
}

export function isWindowsHostToolsSession(): boolean {
  return usesWindowsHostTools();
}
