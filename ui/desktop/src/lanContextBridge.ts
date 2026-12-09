// Local AI Desktop: loopback bridge for remote ACP context controls and Ubuntu web tools.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Buffer } from 'node:buffer';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';
import { handleRemoteGgufControlRequest } from './managedGguf';

const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_WEBPAGE_BYTES = 1024 * 1024;
const WEB_REQUEST_TIMEOUT_MS = 15_000;

export interface LanContextBridge {
  url: string;
  secret: string;
  close: () => Promise<void>;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed) return;
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    connection: 'close',
  });
  response.end(body);
}

function isAuthorized(request: IncomingMessage, expectedSecret: string): boolean {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) return false;
  const provided = Buffer.from(authorization.slice('Bearer '.length));
  const expected = Buffer.from(expectedSecret);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_REQUEST_BYTES) throw new Error('Request is too large');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_match, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16))
    )
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function stripHtml(value: string): string {
  return decodeHtml(
    value
      .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6])\s*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[\t\r ]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .trim();
}

function isPublicInternetAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^::ffff:/, '');
  if (
    normalized === '::1' ||
    normalized === '::' ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    normalized.startsWith('fe80:') ||
    normalized.startsWith('127.') ||
    normalized.startsWith('10.') ||
    normalized.startsWith('192.168.') ||
    normalized.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(normalized) ||
    normalized === '0.0.0.0'
  ) {
    return false;
  }
  return true;
}

async function assertPublicUrl(url: URL): Promise<void> {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Разрешены только публичные HTTP- и HTTPS-адреса без учетных данных.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('Локальные адреса недоступны через веб-инструмент.');
  }
  const resolved = await lookup(host, { all: true, verbatim: true }).catch(() => []);
  if (!resolved.length || resolved.some(({ address }) => !isPublicInternetAddress(address))) {
    throw new Error('Адрес не разрешается в публичный IP-адрес.');
  }
}

async function fetchPublicPage(input: string): Promise<{ url: string; html: string }> {
  let url = new URL(input);
  for (let redirect = 0; redirect <= 5; redirect += 1) {
    await assertPublicUrl(url);
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(WEB_REQUEST_TIMEOUT_MS),
      headers: { 'user-agent': 'Local-AI-Desktop/0.4 (Ubuntu web search)' },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location || redirect === 5) throw new Error('Слишком много перенаправлений страницы.');
      url = new URL(location, url);
      continue;
    }
    if (!response.ok) throw new Error(`Страница вернула HTTP ${response.status}.`);
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/html') && !contentType.includes('text/plain')) {
      throw new Error('Инструмент поддерживает только HTML- и текстовые страницы.');
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Сервер не вернул содержимое страницы.');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_WEBPAGE_BYTES) {
        await reader.cancel();
        throw new Error('Страница больше 1 МиБ.');
      }
      chunks.push(value);
    }
    const html = Buffer.concat(chunks).toString('utf8');
    return { url: url.toString(), html };
  }
  throw new Error('Не удалось открыть страницу.');
}

function makeUbuntuWebTools(): McpServer {
  const server = new McpServer({ name: 'ubuntu-web-tools', version: '1.0.0' });
  server.registerTool(
    'search_web',
    {
      title: 'Поиск в интернете на Ubuntu',
      description:
        'Найти актуальные веб-страницы через DuckDuckGo. Поиск выполняется сервером Ubuntu.',
      inputSchema: {
        query: z.string().min(1).max(300),
        limit: z.number().int().min(1).max(10).default(5),
      },
    },
    async ({ query, limit }) => {
      const searchUrl = new URL('https://html.duckduckgo.com/html/');
      searchUrl.searchParams.set('q', query);
      const { html } = await fetchPublicPage(searchUrl.toString());
      const anchors = [
        ...html.matchAll(
          /<a\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
        ),
      ];
      const results = anchors.slice(0, limit).flatMap((match, index) => {
        try {
          const link = new URL(decodeHtml(match[1]), 'https://html.duckduckgo.com');
          const target = link.hostname.endsWith('duckduckgo.com')
            ? link.searchParams.get('uddg')
            : link.toString();
          if (!target) return [];
          const url = new URL(target);
          if (!['http:', 'https:'].includes(url.protocol)) return [];
          const nextAnchor = anchors[index + 1]?.index ?? html.length;
          const card = html.slice(match.index ?? 0, nextAnchor);
          const snippet = card.match(
            /class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\//i
          )?.[1];
          return [
            {
              title: stripHtml(match[2]),
              url: url.toString(),
              snippet: snippet ? stripHtml(snippet).slice(0, 1200) : '',
            },
          ];
        } catch {
          return [];
        }
      });
      return { content: [{ type: 'text', text: JSON.stringify(results, null, 2) }] };
    }
  );
  server.registerTool(
    'fetch_webpage',
    {
      title: 'Открыть веб-страницу на Ubuntu',
      description:
        'Загрузить общедоступную HTML- или текстовую страницу с Ubuntu и вернуть ее текст (до 12 000 символов).',
      inputSchema: { url: z.string().url() },
    },
    async ({ url }) => {
      const page = await fetchPublicPage(url);
      return {
        content: [
          { type: 'text', text: `${page.url}\n\n${stripHtml(page.html).slice(0, 12_000)}` },
        ],
      };
    }
  );
  return server;
}

async function handleMcpRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST' }).end();
    return;
  }
  const server = makeUbuntuWebTools();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    await server.connect(transport);
    await transport.handleRequest(request, response, await readJson(request));
  } catch (error) {
    if (!response.headersSent) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    void transport.close().catch(() => {});
    void server.close().catch(() => {});
  }
}

export async function startLanContextBridge(): Promise<LanContextBridge> {
  const secret = randomBytes(32).toString('hex');
  let mcpUrl = '';
  const server: Server = createServer(async (request, response) => {
    if (request.url === '/mcp') {
      if (!isAuthorized(request, secret)) {
        sendJson(response, 401, { error: 'Unauthorized' });
        return;
      }
      await handleMcpRequest(request, response);
      return;
    }
    if (request.method !== 'POST' || !['/context', '/session-tools'].includes(request.url ?? '')) {
      sendJson(response, 404, { error: 'Not found' });
      return;
    }
    if (!isAuthorized(request, secret)) {
      sendJson(response, 401, { error: 'Unauthorized' });
      return;
    }
    if (!request.headers['content-type']?.startsWith('application/json')) {
      sendJson(response, 415, { error: 'Expected application/json' });
      return;
    }
    try {
      if (request.url === '/session-tools') {
        sendJson(response, 200, {
          servers: [
            {
              type: 'http',
              name: 'ubuntu-web-tools',
              url: mcpUrl,
              headers: [{ name: 'Authorization', value: `Bearer ${secret}` }],
            },
          ],
        });
        return;
      }
      const input = await readJson(request);
      const result = await handleRemoteGgufControlRequest(input);
      sendJson(response, 200, { result });
    } catch (error) {
      sendJson(response, 400, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    server.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Could not bind local context control bridge');
  }

  mcpUrl = `http://127.0.0.1:${address.port}/mcp`;

  return {
    url: `http://127.0.0.1:${address.port}/context`,
    secret,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
