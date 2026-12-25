// Local AI Desktop. Opt in with LAD_GENERATION_ACP_BIN pointing at the built Goose executable.
import { it, expect, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { State } from './components/generation';

const bin = process.env.LAD_GENERATION_ACP_BIN;
it.skipIf(!bin)(
  'applies generation changes during a blocked ACP turn and isolates native and ordinary chats',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'generation-acp-'));
    const calls: Array<{
      messages: { role: string; content: unknown }[];
      temperature?: number;
      top_k?: number;
      tools?: unknown;
    }> = [];
    const naming: typeof calls = [];
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const server = createServer(async (req, res) => {
      if (req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'local-gguf', meta: { n_ctx: 8192 } }] }));
        return;
      }
      let text = '';
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      const meta = { id: 'chatcmpl-test', created: 1770000000, model: 'local-gguf' };
      const message = { role: 'assistant', content: 'OK' };
      if (!body.stream) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            ...meta,
            object: 'chat.completion',
            choices: [{ index: 0, message, finish_reason: 'stop' }],
          })
        );
        return;
      }
      const auxiliary = text.includes('---BEGIN USER MESSAGES---');
      (auxiliary ? naming : calls).push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (delta: object, reason: string | null) =>
        'data: ' +
        JSON.stringify({
          ...meta,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason: reason }],
        }) +
        '\n\n';
      res.write(chunk(message, null));
      if (!auxiliary && calls.length === 1) await gate;
      res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected a TCP listener');
    const url = 'http://127.0.0.1:' + address.port;
    const child = spawn(resolve(bin!), ['acp'], {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        GOOSE_PATH_ROOT: join(root, 'app'),
        GOOSE_DISABLE_KEYRING: '1',
        GOOSE_PROVIDER: 'openai',
        GOOSE_MODEL: 'local-gguf',
        GOOSE_MODE: 'chat',
        OPENAI_BASE_URL: url + '/v1',
        OPENAI_API_KEY: 'fixture',
      },
    });
    child.stderr.resume();
    const pending = new Map<
      number,
      { resolve: (reply: unknown) => void; reject: (e: Error) => void }
    >();
    const send = (data: object) =>
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.startsWith('{')) return;
      const msg = JSON.parse(line);
      if (msg.method && msg.id !== undefined) {
        send({ id: msg.id, result: {} });
        return;
      }
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(Error(JSON.stringify(msg.error)));
      else waiter.resolve(msg.result);
    });
    let counter = 0;
    function rpc<T = unknown>(method: string, params: object) {
      return new Promise<T>((resolve, reject) => {
        const id = ++counter;
        pending.set(id, { resolve: (v) => resolve(v as T), reject });
        send({ id, method, params });
      });
    }
    try {
      await rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'goose-desktop', version: '0' },
      });
      const { providerId } = await rpc<{ providerId: string }>(
        '_goose/unstable/providers/custom/create',
        {
          engine: 'openai',
          displayName: 'Generation fixture',
          apiUrl: url,
          apiKey: 'fixture',
          requiresAuth: true,
          models: ['local-gguf'],
          supportsStreaming: true,
          toolshim: false,
          headers: { 'X-Local-AI-Managed-GGUF': '1', 'X-Local-AI-Sampling': 'llama.cpp' },
        }
      );
      async function create(value: boolean) {
        await rpc('_goose/unstable/config/upsert', {
          key: 'GOOSE_NATIVE_MODEL_MODE',
          value,
          isSecret: false,
        });
        const { sessionId } = await rpc<{ sessionId: string }>('session/new', {
          cwd: root,
          mcpServers: [],
          _meta: { client: 'goose-desktop', enabledExtensions: [] },
        });
        await rpc('session/set_config_option', {
          sessionId,
          configId: 'provider',
          value: providerId,
        });
        await rpc('session/set_config_option', {
          sessionId,
          configId: 'model',
          value: 'local-gguf',
        });
        await rpc('session/set_mode', { sessionId, modeId: 'chat' });
        return sessionId;
      }
      const native = await create(true),
        ordinary = await create(false);
      const apply = (temperature: number) =>
        rpc<State>('_local_ai/generation', {
          sessionId: native,
          apply: { preset: 'custom', values: { temperature, top_k: 40 } },
        });
      const prompt = (sessionId: string, text: string) =>
        rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      expect((await apply(0.25)).native).toBe(true);
      const first = prompt(native, 'first');
      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 15000 });
      expect(calls[0].messages.map((m) => m.role)).toEqual(['user']);
      expect(calls[0].tools).toBeUndefined();
      expect(calls[0].temperature).toBe(0.25);
      expect((await apply(0.75)).applied.values.temperature).toBe(0.75);
      await prompt(ordinary, 'other');
      expect(calls[1].messages[0].role).toBe('system');
      expect(calls[1].temperature).toBeUndefined();
      expect(calls[1].top_k).toBeUndefined();
      release();
      await first;
      await prompt(native, 'next');
      for (const call of naming) {
        expect(call.temperature).toBeUndefined();
        expect(call.top_k).toBeUndefined();
        expect(call.messages[0].role).toBe('system');
      }
      expect(calls[2].temperature).toBe(0.75);
      expect(calls[2].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    } finally {
      release();
      child.kill();
      server.closeAllConnections();
      server.close();
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
      await rm(root, { recursive: true, force: true });
    }
  },
  45000
);
