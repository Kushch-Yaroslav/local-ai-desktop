// Local AI Desktop: expose the Windows client's workspace and PowerShell to its Ubuntu Goose host.
import { execFile, type ExecException } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { createServer as createHttpsServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as selfsigned from 'selfsigned';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk';
import * as z from 'zod/v4';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;
const MAX_POWERSHELL_TIMEOUT_MS = 120_000;
const SERVER_NAME = 'windows-host-tools';

export type WindowsHostMcpServer = Extract<AcpMcpServer, { type: 'http' }>;

export interface WindowsHostToolsLease {
  serverConfig: WindowsHostMcpServer;
  workspaceRoot: string;
  close: () => Promise<void>;
}

interface PrivateIpv4Interface {
  address: string;
  netmask: string;
}

function privateIpv4Interfaces(): PrivateIpv4Interface[] {
  const addresses = Object.values(os.networkInterfaces())
    .flatMap((items) => items ?? [])
    .filter((item) => item.family === 'IPv4' && !item.internal)
    .map((item) => ({ address: item.address, netmask: item.netmask }));
  const isPrivate = (address: string) =>
    /^10\./.test(address) ||
    /^192\.168\./.test(address) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(address);
  return addresses.filter((item) => isPrivate(item.address));
}

function ipv4ToNumber(address: string): number | null {
  const parts = address.split('.').map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return null;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

export function selectWindowsHostAddress(preferredPeerAddress?: string): string | null {
  const interfaces = privateIpv4Interfaces();
  const peer = preferredPeerAddress ? ipv4ToNumber(preferredPeerAddress) : null;
  const matching =
    peer === null
      ? []
      : interfaces.filter((item) => {
          const address = ipv4ToNumber(item.address);
          const mask = ipv4ToNumber(item.netmask);
          return address !== null && mask !== null && (address & mask) === (peer & mask);
        });
  const candidates = matching.length ? matching : interfaces;
  const ordered = [...new Map(candidates.map((item) => [item.address, item])).values()].sort(
    (left, right) => {
      const rank = (address: string) =>
        address === '192.168.137.1' ? 0 : address.startsWith('192.168.') ? 1 : 2;
      return rank(left.address) - rank(right.address);
    }
  );
  return ordered[0]?.address ?? null;
}

function certificateAddresses(): string[] {
  return [...new Set(privateIpv4Interfaces().map((item) => item.address))].sort((left, right) => {
    const rank = (address: string) =>
      address === '192.168.137.1' ? 0 : address.startsWith('192.168.') ? 1 : 2;
    return rank(left) - rank(right);
  });
}

function resolveWorkspacePath(root: string, relativePath: string): string {
  if (path.isAbsolute(relativePath) || relativePath.includes('\0')) {
    throw new Error('Укажите относительный путь внутри выбранной папки Windows.');
  }
  const resolved = path.resolve(root, relativePath);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Путь выходит за пределы выбранной папки Windows.');
  }
  return resolved;
}

async function rejectReparsePoints(root: string, target: string): Promise<void> {
  const relative = path.relative(root, target);
  let current = root;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      const stats = await import('node:fs/promises').then(({ lstat }) => lstat(current));
      if (stats.isSymbolicLink()) {
        throw new Error('Символические ссылки и junction-пути через MCP запрещены.');
      }
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return;
      throw error;
    }
  }
}

function textResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

function registerWindowsTools(server: McpServer, workspaceRoot: string): void {
  server.registerTool(
    'list_files',
    {
      title: 'Список файлов Windows',
      description: 'Показать файлы и папки относительно выбранной рабочей папки Windows.',
      inputSchema: { path: z.string().default('') },
    },
    async ({ path: relativePath }) => {
      const directory = resolveWorkspacePath(workspaceRoot, relativePath);
      await rejectReparsePoints(workspaceRoot, directory);
      const entries = await import('node:fs/promises').then(({ readdir, lstat }) =>
        readdir(directory, { withFileTypes: true }).then(async (items) =>
          Promise.all(
            items.slice(0, 1000).map(async (item) => {
              const itemPath = path.join(directory, item.name);
              const stats = await lstat(itemPath);
              return {
                name: item.name,
                type: stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'other',
                size: stats.isFile() ? stats.size : undefined,
              };
            })
          )
        )
      );
      return textResult(entries);
    }
  );

  server.registerTool(
    'read_file',
    {
      title: 'Прочитать файл Windows',
      description: 'Прочитать UTF-8 файл относительно выбранной рабочей папки Windows (до 1 МиБ).',
      inputSchema: { path: z.string().min(1) },
    },
    async ({ path: relativePath }) => {
      const filePath = resolveWorkspacePath(workspaceRoot, relativePath);
      await rejectReparsePoints(workspaceRoot, filePath);
      const fs = await import('node:fs/promises');
      const stats = await fs.stat(filePath);
      if (!stats.isFile()) throw new Error('Путь не является файлом.');
      if (stats.size > MAX_FILE_BYTES) throw new Error('Файл больше 1 МиБ.');
      return textResult({ path: relativePath, content: await fs.readFile(filePath, 'utf8') });
    }
  );

  server.registerTool(
    'write_file',
    {
      title: 'Записать файл Windows',
      description:
        'Создать или перезаписать UTF-8 файл внутри выбранной рабочей папки Windows (до 1 МиБ).',
      inputSchema: { path: z.string().min(1), content: z.string().max(MAX_FILE_BYTES) },
    },
    async ({ path: relativePath, content }) => {
      if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
        throw new Error('Содержимое больше 1 МиБ.');
      }
      const filePath = resolveWorkspacePath(workspaceRoot, relativePath);
      await rejectReparsePoints(workspaceRoot, filePath);
      const fs = await import('node:fs/promises');
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await rejectReparsePoints(workspaceRoot, filePath);
      await fs.writeFile(filePath, content, { encoding: 'utf8' });
      return textResult({ path: relativePath, writtenBytes: Buffer.byteLength(content, 'utf8') });
    }
  );

  server.registerTool(
    'run_powershell',
    {
      title: 'Запустить PowerShell на Windows',
      description:
        'Выполнить PowerShell-команду на Windows ноутбуке. Рабочая папка — выбранная папка проекта. Команда имеет доступ ко всей учетной записи Windows.',
      inputSchema: {
        command: z.string().min(1).max(32_000),
        timeout_seconds: z.number().int().min(1).max(120).default(120),
      },
    },
    async ({ command, timeout_seconds }) => {
      const encodedCommand = Buffer.from(
        `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); $OutputEncoding = [Console]::OutputEncoding; ${command}`,
        'utf16le'
      ).toString('base64');
      const result = await new Promise<{
        error: ExecException | null;
        stdout: string | Buffer;
        stderr: string | Buffer;
      }>((resolve, reject) => {
        execFile(
          'powershell.exe',
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-EncodedCommand',
            encodedCommand,
          ],
          {
            cwd: workspaceRoot,
            windowsHide: true,
            timeout: Math.min(timeout_seconds * 1000, MAX_POWERSHELL_TIMEOUT_MS),
            maxBuffer: MAX_TOOL_OUTPUT_BYTES,
            encoding: 'utf8',
            env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: '1' },
          },
          (error, stdout, stderr) => {
            if (error && error.code === 'ENOENT') {
              reject(
                new Error('Не найден powershell.exe. Убедитесь, что приложение запущено в Windows.')
              );
              return;
            }
            resolve({ error, stdout, stderr });
          }
        );
      });
      const output = (value: string | Buffer) =>
        (typeof value === 'string' ? value : value.toString('utf8')).slice(
          0,
          MAX_TOOL_OUTPUT_BYTES
        );
      return textResult({
        exitCode: result.error?.killed
          ? null
          : typeof result.error?.code === 'number'
            ? result.error.code
            : 0,
        stdout: output(result.stdout),
        stderr: output(result.stderr),
        timedOut: result.error?.killed === true,
      });
    }
  );
}

export async function startWindowsHostTools(
  workspaceRootInput: string,
  preferredPeerAddress?: string
): Promise<WindowsHostToolsLease> {
  if (process.platform !== 'win32') {
    throw new Error('Windows-host инструменты можно запустить только в Windows-приложении.');
  }
  const root = await import('node:fs/promises').then(({ realpath, stat }) =>
    realpath(workspaceRootInput).then(async (resolved) => {
      const stats = await stat(resolved);
      if (!stats.isDirectory()) throw new Error('Выбранная папка Windows недоступна.');
      return resolved;
    })
  );
  const hostAddresses = certificateAddresses();
  const hostAddress = selectWindowsHostAddress(preferredPeerAddress);
  if (!hostAddresses.length || !hostAddress) {
    throw new Error(
      'Не найден частный IPv4-адрес Windows. Подключите ноутбук к той же Wi‑Fi сети и попробуйте снова.'
    );
  }

  const token = randomBytes(32).toString('hex');
  const certificate = await selfsigned.generate([{ name: 'commonName', value: hostAddress }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate: new Date(Date.now() - 2 * 60_000),
    notAfterDate: new Date(Date.now() + 30 * 24 * 60 * 60_000),
    extensions: [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: hostAddresses.map((ip) => ({ type: 7 as const, ip })),
      },
    ],
  });

  const server = createHttpsServer(
    { key: certificate.private, cert: certificate.cert },
    (request, response) => {
      void (async () => {
        if (request.url !== '/mcp') {
          response.writeHead(404).end();
          return;
        }
        const authorization = request.headers.authorization ?? '';
        const supplied = Buffer.from(
          authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
        );
        const expected = Buffer.from(token);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          response.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
          return;
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' }).end();
          return;
        }

        const mcpServer = new McpServer({ name: SERVER_NAME, version: '1.0.0' });
        registerWindowsTools(mcpServer, root);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        try {
          await mcpServer.connect(transport);
          await transport.handleRequest(request, response);
        } catch (error) {
          if (!response.headersSent) {
            response
              .writeHead(500, { 'content-type': 'application/json' })
              .end(
                JSON.stringify({ error: error instanceof Error ? error.message : String(error) })
              );
          }
        } finally {
          void transport.close().catch(() => {});
          void mcpServer.close().catch(() => {});
        }
      })();
    }
  );

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  }).catch((error: unknown) => {
    server.close();
    throw error;
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Не удалось открыть HTTPS-порт для Windows-host инструментов.');
  }

  return {
    workspaceRoot: root,
    serverConfig: {
      type: 'http',
      name: SERVER_NAME,
      url: `https://${hostAddress}:${address.port}/mcp`,
      headers: [
        { name: 'Authorization', value: `Bearer ${token}` },
        {
          name: 'X-Local-AI-MCP-Certificate',
          value: Buffer.from(certificate.cert, 'utf8').toString('base64'),
        },
      ],
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
