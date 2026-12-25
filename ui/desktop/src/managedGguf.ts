import { bundledStrataConfig, bundledStrataId, createStrataLaunch, readStrataConfig, strataContextLimit, strataPython } from './strataRuntime';
import { ManagedSseObservation } from './managedSseObservation';
import { classifyRuntimeFailure as classifyProbeRuntimeFailure } from './contextDiscovery/runtimeFailure';
import { detectManagedReasoning } from './ggufReasoningCapabilities';
import { attachOwnedMemoryScope, watchOwnedMemory } from './moe/memoryGuard';
import { placementPreview } from './moe/placement';
import { validateSpeculation } from './ggufSpeculation';
import { readSpeculativeMetadata } from './ggufSpeculativeMetadata';
import { classifyRuntimeFailure } from './ggufFailure';
import { resolveFlashAttentionDefault, withGpuLayerDefault } from './ggufConfig';
import { ProtocolObservation, type ProtocolSummary } from './ggufProtocolAudit';
// Local AI Desktop: profile registry and owned inference supervisor; Goose remains the agent.
import { app, BrowserWindow, dialog, ipcMain, type WebContents } from 'electron';
import { EventEmitter } from 'node:events';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { createServer, type Server, type ServerResponse, type IncomingMessage } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { openSync, closeSync, existsSync, fstatSync, writeSync } from 'node:fs';
import path from 'node:path';
import {
  buildArguments,
  inspectProfile,
  preflightLaunchProfile,
  probeRuntime,
  runtimeError,
  validateProfile,
} from './ggufConfig';
import type {
  GgufProfile,
  GgufEndpoint,
  RuntimeState,
  ProfileEntry,
  GgufDiscoveryProgress,
} from './ggufTypes';
import { inspectGguf } from './ggufMetadata';
import { compatibleChatTemplate } from './ggufChatTemplate';
import { collectRuntimeContextEstimate } from './contextDiscovery/contextEstimate';
import {
  getGpuIdentity,
  getHardwareStats,
  getOwnedServerVramBudget,
} from './contextDiscovery/contextHardware';
import {
  buildContextDiscoveryIdentity,
  contextDiscoveryKey,
  stableRuntimeArguments,
} from './contextDiscovery/contextDiscoveryPersistence';
import {
  loadDiscoveryOptions,
  saveDiscoveryOptions,
} from './contextDiscovery/contextDiscoveryStorage';
import { discoverContextBoundary, type DiscoveryProbe } from './contextDiscovery/contextDiscovery';
import {
  defaultContextHostReserveBytes,
  resolveContextReserve,
} from './contextDiscovery/contextEstimate';
import { vramEstimatorMarginBytes } from './contextDiscovery/vramBudget';
import { LlamaServerReadinessTimeout, waitForLlamaServerReadiness } from './managedGgufStartup';
import { GgufInferenceQueue } from './ggufInferenceQueue';
import { GgufKvScheduler, GgufContextBudgetError, boundGgufGeneration } from './ggufKvScheduler';
export type { GgufProfile } from './ggufTypes';
function runtimeFingerprint(profile: GgufProfile) {
  if (profile.engine === 'strata') return JSON.stringify(profile);
  return JSON.stringify({
    id: profile.id,
    backend: profile.backend,
    executable: profile.executable,
    args: buildArguments(profile, 0),
  });
}
interface Gateway {
  port: number;
  key: string;
  server?: Server;
}
interface RuntimeInferenceContext {
  profileId: string;
  contextTokens: number;
  totalSlots: number;
  kvUnified: boolean | null;
  maxConcurrentRequests: number;
  upstreamModel?: string;
}

function kvPolicyFromArguments(args: readonly string[]): boolean | null {
  if (args.includes('--kv-unified')) return true;
  if (args.includes('--no-kv-unified')) return false;
  return null;
}

export function parseLlamaServerRuntimeContext(
  profileId: string,
  props: unknown,
  args: readonly string[]
): RuntimeInferenceContext | null {
  if (!props || typeof props !== 'object') return null;
  const value = props as {
    total_slots?: unknown;
    default_generation_settings?: { n_ctx?: unknown };
  };
  const contextTokens = value.default_generation_settings?.n_ctx;
  const totalSlots = value.total_slots;
  if (
    typeof contextTokens !== 'number' ||
    !Number.isSafeInteger(contextTokens) ||
    contextTokens < 1 ||
    typeof totalSlots !== 'number' ||
    !Number.isSafeInteger(totalSlots) ||
    totalSlots < 1
  )
    return null;

  const kvUnified = kvPolicyFromArguments(args);
  return {
    profileId,
    contextTokens,
    totalSlots,
    kvUnified,
    // Unified KV is one shared pool: parallel admission requires explicit
    // reservations and slot erasure support, otherwise preserve serialization.
    // Independent slot KV has one dedicated context per server slot.
    maxConcurrentRequests: kvUnified === false || (kvUnified === true && args.includes('--slot-save-path')) ? totalSlots : 1,
  };
}

function parseLlamaServerStartupContext(
  profileId: string,
  log: string
): RuntimeInferenceContext | null {
  const match = log.match(
    /initializing, n_slots\s*=\s*(\d+), n_ctx_slot\s*=\s*(\d+), kv_unified\s*=\s*'(true|false)'/i
  );
  if (!match) return null;
  const totalSlots = Number(match[1]);
  const contextTokens = Number(match[2]);
  if (
    !Number.isSafeInteger(totalSlots) ||
    totalSlots < 1 ||
    !Number.isSafeInteger(contextTokens) ||
    contextTokens < 1
  )
    return null;
  const kvUnified = match[3].toLowerCase() === 'true';
  return {
    profileId,
    contextTokens,
    totalSlots,
    kvUnified,
    maxConcurrentRequests: kvUnified ? 1 : totalSlots,
  };
}

export function classifyManagedGatewayFailure(
  error: unknown,
  signal: AbortSignal,
  streaming: boolean
): string {
  if (signal.aborted) return 'GGUF:cancelled:';
  const message = error instanceof Error ? error.message : String(error);
  if (/context size has been exceeded|GGUF:kvCapacityExceeded:/i.test(message)) return 'GGUF:kvCapacityExceeded:';
  if (message.includes('GGUF:unsupportedBudget:')) return 'GGUF:unsupportedBudget:';
  if (/context.{0,40}(?:unavailable|not reported)|contextunavailable/i.test(message))
    return 'GGUF:contextUnavailable:';
  if (/context.{0,40}(?:exceed|limit|length)|(?:exceed|limit|length).{0,40}context/i.test(message))
    return 'GGUF:contextExceeded:';
  if (/cuda|vram|gpu memory|device memory/i.test(message) && /alloc|memory|out of/i.test(message))
    return 'GGUF:deviceMemory:';
  if (/out of memory|bad_alloc|failed to allocate|kv cache.*alloc|not enough memory/i.test(message))
    return 'GGUF:hostMemory:';
  if (/timed? ?out|timeout/i.test(message)) return 'GGUF:timeout:';
  if (streaming) return 'GGUF:streamAborted:';
  if (/GGUF:processExit|llama-server.*(?:exit|stopped|crash)/i.test(message))
    return 'GGUF:serverError:';
  if (/ECONNREFUSED|ECONNRESET|fetch failed|socket/i.test(message))
    return 'GGUF:serverUnavailable:';
  return 'GGUF:upstreamError:';
}

async function upstreamFailureKind(response: Response): Promise<string> {
  if (response.status === 408 || response.status === 504) return 'timeout';
  const reader = response.clone().body?.getReader();
  if (!reader) return 'upstreamHttpError';
  const chunks: Uint8Array[] = [];
  let length = 0;
  const timeout = setTimeout(() => void reader.cancel().catch(() => {}), 500);
  try {
    while (length < 8192) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const limited = value.subarray(0, 8192 - length);
      chunks.push(limited);
      length += limited.length;
    }
  } catch {
    // The original response remains untouched and is forwarded below.
  } finally {
    clearTimeout(timeout);
    await reader.cancel().catch(() => {});
  }
  const detail = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
    .toString('utf8')
    .toLowerCase();
  if (detail.includes('context size has been exceeded')) return 'kvCapacityExceeded';
  if (/context.{0,40}(?:exceed|limit|length)|(?:exceed|limit|length).{0,40}context/.test(detail))
    return 'contextExceeded';
  if (
    /invalid.{0,30}tool.?call|malformed.{0,30}tool.?call|tool.?call.{0,30}(?:invalid|malformed)/.test(
      detail
    )
  )
    return 'invalidToolCall';
  if (/cuda|vram|gpu memory|device memory/.test(detail) && /alloc|memory|out of/.test(detail))
    return 'deviceMemory';
  if (/out of memory|bad_alloc|failed to allocate|not enough memory/.test(detail))
    return 'hostMemory';
  return 'upstreamHttpError';
}

interface RuntimeFailureDiagnostic {
  kind: string;
  at: string;
  httpStatus?: number;
}
interface RuntimeLease {
  token: string;
  ownerId: number;
  released: Promise<void>;
  resolveReleased: () => void;
  controller: AbortController;
  inFlight: boolean;
}
export interface ManagedDiscoveryResult {
  receiptPath?: string;
  result: import('./contextDiscovery/contextEstimator').ContextDiscoveryResult;
  restoredProcess: 'previous-runtime-reloaded' | 'left-unloaded';
  restoredProfileId?: string;
}
interface DiscoveryTrace {
  runId: string;
  directory: string;
  startedAt: string;
  stage: string;
  initialState: RuntimeState;
  selectedArguments?: string[];
  runtimeVersion?: string;
  restoration: 'unchanged' | 'pending' | 'left-unloaded' | 'reloaded' | 'failed';
  failure?: string;
  restoreError?: string;
  probes: DiscoveryProbe['record'][];
  result?: ManagedDiscoveryResult;
}
async function pruneDiscoveryDiagnostics(directory: string) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const completed = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && /-[0-9a-f-]{36}$/.test(entry.name))
      .map(async (entry) => {
    const file = path.join(directory, entry.name);
    const receipt = await fs.stat(path.join(file, 'result.json')).catch(() => null);
    return receipt ? { file, modified: receipt.mtimeMs } : null;
      })
  );
  const retained = completed
    .filter((entry): entry is { file: string; modified: number } => entry !== null)
    .sort((a, b) => b.modified - a.modified);
  for (const entry of retained.slice(20)) await fs.rm(entry.file, { recursive: true });
}
interface RuntimeOverride {
  context: number;
  cacheK?: 'f16' | 'q8_0';
  cacheV?: 'f16' | 'q8_0';
}
const discoveryOptionsFile = 'gguf-context-discoveries.json';
async function fileFingerprint(file: string): Promise<string> {
  const metadata = await fs.stat(file);
  return `${metadata.size}:${metadata.mtimeMs}`;
}

async function currentResidentBytes(pid: number): Promise<number> {
  const status = await fs.readFile(`/proc/${pid}/status`, 'utf8');
  const value = /^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1];
  if (!value) throw new Error('GGUF:discoveryMemoryTelemetry:process RSS is unavailable');
  return Number(value) * 1024;
}

function discoveryProbeError(error: unknown): string {
  const detail = String(error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  if (detail.includes('GGUF:quantizedCache'))
    return 'Q8 KV V требует Flash Attention. Включите его в профиле и повторите поиск.';
  if (detail.includes('GGUF:unsupportedFlag:'))
    return `Выбранный llama-server не поддерживает параметр ${detail.split('GGUF:unsupportedFlag:')[1]?.split(':')[0] ?? 'этого профиля'}.`;
  if (detail.includes('GGUF:unsupportedValue:'))
    return `Выбранный llama-server не объявляет это значение: ${detail.split('GGUF:unsupportedValue:')[1]?.split(':')[0] ?? ''}.`;
  if (detail.includes('devicesInaccessible'))
    return 'Не удалось получить доступ к устройствам GPU через выбранный llama-server.';
  return detail;
}

export class ManagedGguf {
  state: RuntimeState = { phase: 'idle' };
  private profiles: GgufProfile[] = [];
  private logStarts = new Map<string, number>();
  private childClosed = new WeakMap<ChildProcess, Promise<void>>();
  private auditEnabled = false;
  private auditRecords: ProtocolSummary[] = [];
  protocolAudit(enabled?: boolean) {
    if (enabled !== undefined) {
      this.auditEnabled = enabled;
      this.auditRecords = [];
    }
    return this.auditRecords.map((row) => ({
      ...row,
      roles: { ...row.roles },
      finishReasons: [...row.finishReasons],
    }));
  }
  private gateways = new Map<string, Gateway>();
  private owned?: ChildProcess;
  private effectiveProfile?: GgufProfile;
  private runtimeOverrides = new Map<string, RuntimeOverride>();
  private runtimeInferenceContext?: RuntimeInferenceContext;
  desktopContextLimit():number {
    const context=this.runtimeInferenceContext;
    if(this.state.phase!=='ready' || !context || context.profileId!==this.state.profileId)
      throw new Error('No verified active model context');
    return context.contextTokens;
  }
  private readonly inferenceQueue = new GgufInferenceQueue();
  private readonly kvScheduler = new GgufKvScheduler();
  private runtimeRequestCount = 0;
  private runtimeLease?: RuntimeLease;
  private discoveryProgress: GgufDiscoveryProgress = { busy: false, stage: '', probeCount: 0 };
  private discoveryFlight?: Promise<ManagedDiscoveryResult>;
  private currentFingerprint?: string;
  private endpoint?: GgufEndpoint;
  private controller?: AbortController;
  private flight?: Promise<GgufEndpoint>;
  private flightId?: string;
  private requests = new Map<string, number>();
  private runtimeFailures = new Map<string, RuntimeFailureDiagnostic>();
  private writes = Promise.resolve();
  private initialized?: Promise<void>;
  constructor(
    private root: string,
    private changed: (state: RuntimeState) => void = () => {},
    private canonicalRuntime?: string
  ) {}
  private publish(state: RuntimeState) {
    this.state = state;
    this.changed(state);
  }
  private publishDiscovery(state: GgufDiscoveryProgress) {
    this.discoveryProgress = state;
    for (const win of BrowserWindow.getAllWindows())
      win.webContents.send('gguf-discovery-progress', state);
  }
  async acquireRuntimeLease(owner: WebContents): Promise<string> {
    await this.initialize();
    if (
      this.runtimeLease ||
      this.runtimeRequestCount ||
      this.flight ||
      ['validating', 'starting', 'stopping'].includes(this.state.phase)
    )
      throw runtimeError('runtimeBusy');
    let resolveReleased = () => {};
    const released = new Promise<void>((resolve) => {
      resolveReleased = resolve;
    });
    const lease: RuntimeLease = {
      token: randomBytes(24).toString('hex'),
      ownerId: owner.id,
      released,
      resolveReleased,
      controller: new AbortController(),
      inFlight: false,
    };
    this.runtimeLease = lease;
    owner.once('destroyed', () => {
      if (this.runtimeLease?.token !== lease.token) return;
      lease.controller.abort();
      if (!lease.inFlight) this.releaseRuntimeLease(lease.token);
    });
    return lease.token;
  }
  private releaseRuntimeLease(token: string): void {
    const lease = this.runtimeLease;
    if (!lease || lease.token !== token) return;
    if (lease.inFlight) return;
    this.runtimeLease = undefined;
    lease.resolveReleased();
  }
  releaseAcquiredLease(token: string): void {
    this.releaseRuntimeLease(token);
  }
  cancelDiscovery(token: string): void {
    const lease = this.runtimeLease;
    if (lease?.token === token) lease.controller.abort();
  }
  discoveryStatus(): GgufDiscoveryProgress {
    return {
      ...this.discoveryProgress,
      ...(this.discoveryProgress.currentCandidate
        ? { currentCandidate: { ...this.discoveryProgress.currentCandidate } }
        : {}),
    };
  }

  private async enterRuntimeRequest(signal: AbortSignal): Promise<() => void> {
    for (;;) {
      signal.throwIfAborted();
      const lease = this.runtimeLease;
      if (lease) {
        await Promise.race([
          lease.released,
          new Promise<never>((_, reject) => {
            const abort = () =>
              reject(
                new DOMException('Request cancelled while waiting for local runtime', 'AbortError')
              );
            signal.addEventListener('abort', abort, { once: true });
            lease.released
              .finally(() => signal.removeEventListener('abort', abort))
              .catch(() => {});
          }),
        ]);
        continue;
      }
      // No await between observing an unlocked runtime and reserving it: lease
      // acquisition and provider admission are atomic on Electron's main loop.
      this.runtimeRequestCount += 1;
      return () => {
        this.runtimeRequestCount = Math.max(0, this.runtimeRequestCount - 1);
      };
    }
  }
  private async waitAdmission(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve();
      }, 40);
      const abort = () => {
        clearTimeout(timer);
        reject(new DOMException('Local runtime request cancelled', 'AbortError'));
      };
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
  private telemetryWrites = Promise.resolve();
  private recordInference(event: Record<string, unknown>) {
    const update = { at: new Date().toISOString(), ...event };
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed?.()) win.webContents.send('gguf-inference-update', update);
    }
    const record = JSON.stringify(update) + '\n';
    const file = path.join(this.root, `gguf-inference-${new Date().toISOString().slice(0, 10)}.jsonl`);
    this.telemetryWrites = this.telemetryWrites.then(() => fs.appendFile(file, record, { mode: 0o600 })).catch(() => {});
  }
  private async eraseKvSlot(endpoint: GgufEndpoint, slot: number) {
    const response = await fetch(`${endpoint.url}/slots/${slot}?action=erase`, {
      method: 'POST', headers: { Authorization: `Bearer ${endpoint.key}`, 'Content-Type': 'application/json' },
      body: '{}', signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw runtimeError('serverError', 'Server failed to clear slot KV');
    await response.arrayBuffer();
  }
  private async inspectRuntimeInferenceContext(
    profileId: string,
    endpoint: GgufEndpoint,
    args: string[],
    logPath: string,
    signal: AbortSignal
  ): Promise<RuntimeInferenceContext> {
    try {
      const response = await fetch(`${endpoint.url}/props`, {
        headers: { Authorization: `Bearer ${endpoint.key}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      });
      if (response.ok) {
        const context = parseLlamaServerRuntimeContext(profileId, await response.json(), args);
        if (context) return context;
      }
    } catch {
      // Some older llama-server builds do not expose all /props fields.
      // Their startup line reports the allocated slot context and KV mode.
    }
    const start = this.logStarts.get(profileId) ?? 0;
    const log = await fs
      .readFile(logPath)
      .then((contents) => contents.subarray(start).toString('utf8'))
      .catch(() => '');
    const context = parseLlamaServerStartupContext(profileId, log);
    if (context) return context;
    throw runtimeError(
      'contextUnavailable',
      'llama-server did not report its allocated request context and KV mode'
    );
  }
  private async atomic(file: string, value: unknown) {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const temp = path.join(this.root, `${file}.${randomUUID()}.tmp`);
    await fs.writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await fs.rename(temp, path.join(this.root, file));
  }
  async initialize() {
    this.initialized ??= (async () => {
      try {
        this.profiles = JSON.parse(
          await fs.readFile(path.join(this.root, 'gguf-profiles.json'), 'utf8')
        ).map(withGpuLayerDefault);
      } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
        try {
          const old = JSON.parse(
            await fs.readFile(path.join(this.root, 'gguf-profile.json'), 'utf8')
          );
          this.profiles = [{ ...old, id: randomUUID(), backend: 'external' }];
          await this.atomic('gguf-profiles.json', this.profiles);
        } catch (legacyError) {
          if ((legacyError as { code?: string }).code !== 'ENOENT') throw legacyError;
        }
      }
      if (bundledStrataConfig && existsSync(bundledStrataConfig)) {
        const bundled = this.profiles.find((profile) => profile.id === bundledStrataId);
        if (bundled) {
          bundled.model = bundledStrataConfig;
          bundled.executable = strataPython;
        } else if (!existsSync(path.join(this.root, 'strata-bundled-initialized'))) {
          this.profiles.push({
            id: bundledStrataId, name: 'Qwen4.0 35B Q6_K Uncensored', engine: 'strata',
            backend: 'external', model: bundledStrataConfig, executable: strataPython,
            gpuLayers: 0, context: 524288, cacheK: 'q8_0', cacheV: 'q8_0',
          });
          await this.atomic('gguf-profiles.json', this.profiles);
          await fs.writeFile(path.join(this.root, 'strata-bundled-initialized'), '1');
        }
      }
      try {
        const overrides = JSON.parse(
          await fs.readFile(path.join(this.root, 'gguf-context-overrides.json'), 'utf8')
        ) as Record<string, RuntimeOverride>;
        for (const [id, value] of Object.entries(overrides)) {
          if (
            Number.isInteger(value.context) &&
            value.context >= 512 &&
            ((value.cacheK === undefined && value.cacheV === undefined) ||
              (['f16', 'q8_0'].includes(value.cacheK ?? '') && value.cacheK === value.cacheV))
          )
            this.runtimeOverrides.set(id, value);
        }
      } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
      }
      try {
        for (const [id, value] of Object.entries(
          JSON.parse(await fs.readFile(path.join(this.root, 'gguf-endpoints.json'), 'utf8'))
        ))
          {
            const persisted=value as Partial<Gateway>;
            const port=persisted.port;
            // Only ordinary alias fields may be restored. A broker credential
            // must never be supplied by a Host-editable persistence file.
            if(typeof port==='number' && Number.isInteger(port) && port>=0 && port<=65535 &&
              typeof persisted.key==='string' && /^[a-f0-9]{64}$/.test(persisted.key))
              this.gateways.set(id,{port,key:persisted.key});
          }
      } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
      }
      for (const profile of this.profiles.filter((p) => p.backend !== 'native')) {
        try {
          await this.prepare(profile.id!);
        } catch {
          /* Report bind failure when this profile is selected. */
        }
      }
    })();
    return this.initialized;
  }
  private assertLease(token: string): RuntimeLease {
    if (!this.runtimeLease || this.runtimeLease.token !== token)
      throw runtimeError('discoveryLeaseLost');
    this.runtimeLease.controller.signal.throwIfAborted();
    return this.runtimeLease;
  }
  async diagnostics(profileId: string) {
    this.profile(profileId);
    const active = this.state.profileId === profileId;
    const log =
      active && this.state.logPath
        ? await fs.open(this.state.logPath, 'r').catch(() => null)
        : null;
    let accepted: number | undefined, proposed: number | undefined;
    if (log)
      try {
        const size = (await log.stat()).size,
          buffer = Buffer.alloc(
            Math.min(Math.max(0, size - (this.logStarts.get(profileId) ?? 0)), 16384)
          );
        await log.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length));
        const matches = [
          ...buffer
            .toString()
            .matchAll(/draft acceptance[^\n]*?\(\s*(\d+) accepted\s*\/\s*(\d+) generated/g),
        ];
        const last = matches.at(-1);
        if (last) {
          accepted = Number(last[1]);
          proposed = Number(last[2]);
        }
      } finally {
        await log.close();
      }
    const runtimeContext =
      active && this.runtimeInferenceContext?.profileId === profileId
        ? {
            contextTokens: this.runtimeInferenceContext.contextTokens,
            totalSlots: this.runtimeInferenceContext.totalSlots,
            kvUnified: this.runtimeInferenceContext.kvUnified,
          }
        : undefined;
    return {
      args: active ? this.state.args : undefined,
      accepted,
      proposed,
      runtimeContext,
      inferenceQueue: active
        ? this.runtimeInferenceContext?.kvUnified === true && this.runtimeInferenceContext.maxConcurrentRequests > 1 ? this.kvScheduler.snapshot() : this.inferenceQueue.snapshot()
        : { capacity: 0, active: 0, waiting: 0 },
      lastFailure: this.runtimeFailures.get(profileId),
    };
  }
  async setEmbeddedMtp(id: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw runtimeError('invalidValue', 'MTP');
    const p = this.profile(id);
    if (!(await this.capabilities(id)).embeddedMtp) throw runtimeError('specBackend');
    const saved = await this.save({ ...p, speculativeMode: enabled ? 'mtp-embedded' : 'off' });
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('gguf-profiles-changed');
    return saved;
  }
  async setVision(id: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw runtimeError('invalidValue','visionEnabled');
    const profile = this.profile(id);
    if (enabled && !(await this.capabilities(id)).visionSupported) throw runtimeError('visionPair');
    const saved = await this.save({...profile,visionEnabled:enabled});
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('gguf-profiles-changed');
    return saved;
  }
  async reloadProfile(id: string, token: string) {
    const lease = this.assertLease(token);
    if (lease.inFlight || this.runtimeRequestCount) throw runtimeError('runtimeBusy');
    if (this.state.profileId !== id || this.state.phase !== 'ready')
      throw runtimeError('runtimeBusy');
    lease.inFlight = true;
    try {
      return await this.start(this.launchProfile(this.profile(id)), lease.controller.signal);
    } finally {
      lease.inFlight = false;
    }
  }
  async capabilities(profileId: string) {
    const p = this.profile(profileId);
    if (p.engine === 'strata') {
      const config = await readStrataConfig(p.model);
      const visionSupported = Boolean(config.vision?.mmproj);
      return { visionSupported, visionError: undefined, vision: visionSupported && p.visionEnabled !== false,
        embeddedMtp: false, thinking: true, nativeEfforts: true };
    }
    const meta = await inspectGguf(p.model);
    const runtime = await probeRuntime(p.executable);
    const template = !p.chatTemplate
      ? await readSpeculativeMetadata(p.model).catch(() => undefined)
      : undefined;
    const reasoning = detectManagedReasoning(template, runtime, !!p.chatTemplate);
    const embeddedMtp =
      p.backend !== 'native' &&
      (!p.speculativeMode || ['off', 'mtp-embedded'].includes(p.speculativeMode)) &&
      (await validateSpeculation({ ...p, speculativeMode: 'mtp-embedded' }, runtime).then(
        () => true,
        () => false
      ));
    let visionSupported = false;
    let visionError: string | undefined;
    if (p.projector) {
      try {
        const projector = await inspectGguf(p.projector);
        visionSupported =
          ['qwen35', 'qwen35moe', 'inkling2_loop'].includes(meta.architecture ?? '') &&
          projector.architecture === 'clip' &&
          !!meta.embedding &&
          projector.projectorDimension === meta.embedding &&
          runtime.flags.includes('--mmproj');
        if (!visionSupported) visionError = 'GGUF:visionPair:';
      } catch {
        visionError = 'GGUF:missingFile:';
      }
    }
    return {
      visionSupported,
      visionError,
      embeddedMtp,
      reasoning,
      // Compatibility aliases for the existing Goose managed-provider adapter.
      thinking: reasoning.thinkingToggleSupported,
      nativeEfforts: reasoning.reasoningEffortSupported,
      vision:
        visionSupported &&
        (this.state.profileId === profileId && this.state.phase === 'ready'
          ? this.state.args?.includes('--mmproj') === true
          : p.visionEnabled !== false),
    };
  }
  private async discoveryCatalog(profileId: string) {
    const storedProfile = this.profile(profileId);
    if (storedProfile.engine === 'strata') {
      const effective = this.launchProfile(storedProfile);
      return {
        modelId: storedProfile.model, hardLimit: strataContextLimit, identityKey: storedProfile.id!,
        serializedIdentity: storedProfile.id!, selectedContext: effective.context,
        selectedKv: effective.cacheK === 'f16' ? 'f16' as const : 'q8_0' as const,
        supportedKv: ['f16', 'q8_0'] as Array<'f16' | 'q8_0'>,
        options: [], previous: [],
      };
    }
    const profile = await resolveFlashAttentionDefault(storedProfile);
    const metadata = await inspectGguf(profile.model);
    const hardLimit = metadata.context ?? 0;
    if (!hardLimit) throw runtimeError('modelContextUnknown', profile.model);
    const [modelFingerprint, projectorFingerprint, draftFingerprint, runtimeProbe, gpu] =
      await Promise.all([
        fileFingerprint(profile.model),
        profile.projector && profile.visionEnabled !== false
          ? fileFingerprint(profile.projector)
          : Promise.resolve(null),
        profile.draft && profile.speculativeMode && profile.speculativeMode !== 'off'
          ? fileFingerprint(profile.draft)
          : Promise.resolve(undefined),
        probeRuntime(profile.executable),
        getGpuIdentity(),
      ]);
    const args = buildArguments(profile, 0, runtimeProbe);
    const identity = buildContextDiscoveryIdentity({
      modelId: profile.model,
      modelFingerprint,
      projectorFingerprint,
      draftFingerprint,
      runtimeFingerprint: `${profile.executable}:${runtimeProbe.version}:${await fileFingerprint(profile.executable)}`,
      arguments: stableRuntimeArguments(args),
      speculative: JSON.stringify({
        mode: profile.speculativeMode ?? 'off',
        draftTokens: profile.draftTokens,
        draftMinTokens: profile.draftMinTokens,
        draftGpuLayers: profile.draftGpuLayers,
        cpuMoe: profile.cpuMoe,
        nCpuMoe: profile.nCpuMoe,
        gpuBlockIds: profile.gpuBlockIds,
        moeCacheMode: profile.moeCacheMode,
        placementIdentity: profile.placementIdentity,
        tensorOverride: profile.tensorOverride,
        moeCacheMiB: profile.moeCacheMiB,
      }),
      hardLimit,
      gpu,
      hostReserveBytes: this.contextReserves().host,
      deviceReserveBytes: this.contextReserves().device,
    });
    const key = contextDiscoveryKey(identity);
    const saved = await loadDiscoveryOptions(path.join(this.root, discoveryOptionsFile), {
      configKey: key.key,
      modelId: profile.model,
      hardLimit,
      kvOffload: profile.kvOffload !== false,
    });
    const effective = this.launchProfile(profile);
    return {
      modelId: profile.model,
      hardLimit,
      identityKey: key.key,
      serializedIdentity: key.serialized,
      selectedContext: effective.context,
      selectedKv:
        (effective.cacheK ?? 'f16') === (effective.cacheV ?? 'f16') && effective.cacheK === 'q8_0'
          ? 'q8_0'
          : (effective.cacheK ?? 'f16') === 'f16' && (effective.cacheV ?? 'f16') === 'f16'
            ? 'f16'
            : 'custom',
      supportedKv: runtimeProbe.cacheTypes.filter(
        (value): value is 'f16' | 'q8_0' =>
          value === 'f16' || (value === 'q8_0' && effective.flashAttention === 'on')
      ),
      q8UnavailableReason: effective.flashAttention !== 'on' ? 'flashAttention' : 'backend',
      options: saved.options.filter((option) =>
        runtimeProbe.cacheTypes.includes(option.kvCacheType)
      ),
      previous: saved.previous.filter((option) =>
        runtimeProbe.cacheTypes.includes(option.kvCacheType)
      ),
    };
  }
  private contextReserves() {
    const host = resolveContextReserve(
      process.env.LOCAL_AI_CONTEXT_HOST_RESERVE_BYTES,
      'LOCAL_AI_CONTEXT_HOST_RESERVE_BYTES',
      defaultContextHostReserveBytes
    );
    const device = resolveContextReserve(
      process.env.LOCAL_AI_CONTEXT_DEVICE_RESERVE_BYTES,
      'LOCAL_AI_CONTEXT_DEVICE_RESERVE_BYTES',
      vramEstimatorMarginBytes
    );
    if (host.bytes === null)
      throw runtimeError('invalidReserve', host.error ?? 'LOCAL_AI_CONTEXT_HOST_RESERVE_BYTES');
    if (device.bytes === null)
      throw runtimeError('invalidReserve', device.error ?? 'LOCAL_AI_CONTEXT_DEVICE_RESERVE_BYTES');
    return { host: host.bytes, device: device.bytes };
  }
  async getDiscoveryCatalog(profileId: string) {
    return this.discoveryCatalog(profileId);
  }
  async runContextDiscovery(profileId: string, token: string): Promise<ManagedDiscoveryResult> {
    const lease = this.assertLease(token);
    if (lease.inFlight) throw runtimeError('discoveryAlreadyRunning');
    lease.inFlight = true;
    const runId = randomUUID();
    const trace: DiscoveryTrace = {
      runId,
      startedAt: new Date().toISOString(),
      stage: 'prepare',
      directory: path.join(
        process.env.LOCAL_AI_DESKTOP_LOG_DIR ?? this.root,
        'discovery',
        `${profileId.replace(/[^a-zA-Z0-9_-]/g, '_')}-${runId}`
      ),
      initialState: { ...this.state },
      restoration: 'unchanged',
      probes: [],
    };
    const receiptPath = path.join(trace.directory, 'result.json');
    const run = (async () => {
      try {
        await fs.mkdir(trace.directory, { recursive: true, mode: 0o700 });
        const result = await this.discoverWithLease(profileId, lease, trace);
        trace.result = { ...result, receiptPath };
        return trace.result;
      } catch (error) {
        trace.failure = discoveryProbeError(error);
        const probe = trace.probes.at(-1);
        throw runtimeError(
          'discoveryFailed',
          JSON.stringify({
            runId,
            stage: probe?.stage ?? trace.stage,
            context: probe?.contextWindow,
            kv: probe?.kvCacheType,
            reason: trace.failure,
            restoration: trace.restoration,
            restoreError: trace.restoreError,
            logPath: probe?.logPath,
            receiptPath,
          })
        );
      } finally {
        // Diagnostics never include endpoint credentials or prompt contents.
        await fs
          .writeFile(receiptPath, JSON.stringify(trace, null, 2), { mode: 0o600 })
          .catch(() => {});
        await pruneDiscoveryDiagnostics(path.dirname(trace.directory)).catch(() => {});
      }
    })().finally(() => {
      lease.inFlight = false;
      this.publishDiscovery({ busy: false, profileId, stage: '', probeCount: 0 });
      this.releaseRuntimeLease(token);
    });
    this.discoveryFlight = run;
    try {
      return await run;
    } finally {
      if (this.discoveryFlight === run) this.discoveryFlight = undefined;
    }
  }
  private async discoverWithLease(
    profileId: string,
    lease: RuntimeLease,
    trace: DiscoveryTrace
  ): Promise<ManagedDiscoveryResult> {
    const selected = await resolveFlashAttentionDefault(this.profile(profileId));
    if (selected.backend === 'native')
      throw runtimeError('nativeUnsupported', 'context discovery requires managed llama-server');
    if (selected.moeCacheMode === 'automatic')
      throw runtimeError(
        'placement',
        'Choose a fixed Manual cache size before discovery; Auto cache would change probe memory assumptions.'
      );
    const capabilities = await probeRuntime(selected.executable);
    trace.selectedArguments = buildArguments(selected, 0, capabilities);
    trace.runtimeVersion = capabilities.version;
    for (const flag of ['--ctx-size', '--cache-type-k', '--cache-type-v', '--verbose']) {
      if (!capabilities.flags.includes(flag)) throw runtimeError('unsupportedFlag', flag);
    }
    const metadata = await inspectGguf(selected.model);
    if (!metadata.context) throw runtimeError('modelContextUnknown', selected.model);
    const original = this.effectiveProfile ? { ...this.effectiveProfile } : undefined;
    const wasLoaded = this.state.phase === 'ready' && !!original && !!this.owned;
    const originalId = original?.id;
    const controller = lease.controller;
    const reserves = this.contextReserves();
    const catalog = await this.discoveryCatalog(profileId);
    trace.stage = 'probe';
    trace.restoration = 'pending';
    this.publishDiscovery({
      busy: true,
      profileId,
      stage: 'Подготовка probe runtime',
      probeCount: 0,
    });
    try {
      const result = await discoverContextBoundary({
        modelId: selected.model,
        minimumContextTokens: selected.speculativeMode?.startsWith('mtp-') ? 4096 : undefined,
        retainEquivalentKvOptions: selected.speculativeMode?.startsWith('mtp-'),
        measureInitialGrowth: selected.speculativeMode?.startsWith('mtp-'),
        hardLimit: metadata.context,
        kvOffload: selected.kvOffload !== false,
        kvModes: capabilities.cacheTypes.filter(
          (value): value is 'f16' | 'q8_0' => value === 'f16' || value === 'q8_0'
        ),
        hostReserveBytes: reserves.host,
        deviceReserveBytes: reserves.device,
        signal: controller.signal,
        progress: (stage, probeCount, currentCandidate) =>
          this.publishDiscovery({
            busy: true,
            profileId,
            stage,
            probeCount,
            ...(currentCandidate ? { currentCandidate } : {}),
          }),
        probe: async (context, kv, phase): Promise<DiscoveryProbe> => {
          controller.signal.throwIfAborted();
          const started = Date.now();
          const record: DiscoveryProbe['record'] = {
            kvCacheType: kv,
            contextWindow: context,
            phase,
            startup: false,
            health: false,
            inference: false,
            fits: false,
            headroom: null,
            memoryBaseline: null,
            elapsedMs: 0,
          };
          trace.probes.push(record);
          const logPath = path.join(
            trace.directory,
            `${String(trace.probes.length).padStart(2, '0')}-${kv}-${context}.log`
          );
          record.logPath = logPath;
          const temp = {
            ...selected,
            context,
            cacheK: kv,
            cacheV: kv,
            kvOffload: selected.kvOffload !== false,
          };
          try {
            // llama.cpp emits the per-buffer allocation evidence only at verbose
            // levels. This flag is limited to these synthetic discovery probes.
            record.stage = 'loading';
            const endpoint = await this.start(temp, controller.signal, true, logPath);
            record.runtimePid = this.owned?.pid;
            record.startup = true;
            record.stage = 'health';
            const health = await fetch(`${endpoint.url}/health`, {
              headers: { Authorization: `Bearer ${endpoint.key}` },
              signal: controller.signal,
            });
            record.health = health.ok;
            if (!health.ok) throw runtimeError('discoveryHealth', String(health.status));
            record.stage = 'generation';
            const response = await fetch(`${endpoint.url}/v1/chat/completions`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${endpoint.key}`,
              },
              body: JSON.stringify({
                model: 'local-gguf',
                messages: [
                  {
                    role: 'user',
                    content: selected.speculativeMode?.startsWith('mtp-')
                      ? 'Describe a sunrise over a lake in simple English. Write several sentences.'
                      : 'Reply with the single word OK.',
                  },
                ],
                max_tokens: selected.speculativeMode?.startsWith('mtp-') ? 64 : 2,
                temperature: 0,
                seed: 42,
                cache_prompt: false,
                chat_template_kwargs: { enable_thinking: false },
                stream: false,
              }),
              signal: controller.signal,
            });
            if (!response.ok) throw runtimeError('discoveryInference', String(response.status));
            const completion = await response.json();
            if (selected.speculativeMode?.startsWith('mtp-')) {
              record.stage = 'mtp';
              const drafted = completion.timings?.draft_n;
              if (!Number.isFinite(drafted) || drafted <= 0 || !completion.choices?.[0])
                throw runtimeError(
                  'discoveryMtpInactive',
                  'No actual draft tokens generated; result cannot certify MTP On'
                );
              record.speculativeEvidence = {
                mode: selected.speculativeMode,
                drafted,
                accepted: completion.timings.draft_n_accepted ?? 0,
              };
            }
            record.inference = true;
            record.stage = 'measurement';
            const child = this.owned;
            if (!child?.pid) throw runtimeError('discoveryProcessMissing');
            const [hardware, vramBudget, residentBytes, modelFileSizeBytes] = await Promise.all([
              getHardwareStats(),
              getOwnedServerVramBudget(child.pid),
              currentResidentBytes(child.pid),
              fs.stat(selected.model).then((stat) => stat.size),
            ]);
            record.residentBytes = residentBytes;
            record.deviceResidentBytes = vramBudget.llmBytes;
            record.hardware = {
              ramTotalBytes: hardware.ramTotalBytes,
              ramUsedBytes: hardware.ramUsedBytes,
              vramTotalBytes: hardware.vramTotalBytes,
              vramUsedBytes: hardware.vramUsedBytes,
              vramAvailableBytes: hardware.vramAvailableBytes,
            };
            record.vramBudget = vramBudget;
            record.args = endpoint.args;
            const currentLog = (await fs.readFile(logPath))
              .subarray(this.logStarts.get(profileId) ?? 0)
              .toString('utf8');
            const estimate = await collectRuntimeContextEstimate(
              {
              backend: 'llama-cpp',
              modelId: selected.model,
              configuredMaxTokens: context,
              contextPresets: [context],
              hardware,
              runtime: {
                backend: 'llama-cpp',
                modelId: selected.model,
                activeContextTokens: context,
                modelPath: selected.model,
                modelTrainContextTokens: metadata.context,
                modelFileSizeBytes,
                residentBytes,
                deviceResidentBytes: vramBudget.llmBytes,
                kvCacheType: kv,
                kvOffload: selected.kvOffload !== false,
              },
              startupLogPath: logPath,
              hostReserveBytes: defaultContextHostReserveBytes,
              deviceReserveBytes: vramEstimatorMarginBytes,
              runtimeArguments: endpoint.args,
              },
              async () => ({ text: currentLog })
            );
            if (
              estimate.unknownReasons.length &&
              currentLog.includes('[Local AI Desktop: runtime diagnostic limit reached]')
            )
              throw runtimeError(
                'discoveryDiagnosticsTruncated',
                'Startup allocation evidence was truncated by the diagnostic log limit; this is not a memory rejection.'
              );
            record.allocationEvidence = estimate.allocationEvidence;
            if (estimate.unknownReasons.length) record.reason = estimate.unknownReasons.join('; ');
            if (estimate.memoryHeadroom) record.headroom = estimate.memoryHeadroom;
            if (estimate.memoryBaseline) record.memoryBaseline = estimate.memoryBaseline;
            record.elapsedMs = Date.now() - started;
            return { record, estimate: { ...estimate, vramBudget } };
          } catch (error) {
            record.reason = discoveryProbeError(error);
            // Drain this owned child's stderr before classifying a crashed probe.
            // Never let a new model overlap a failed probe or its pending output.
            await this.stopChild();
            const diagnostic = await fs
              .readFile(logPath)
              .then((data) =>
                data.subarray(this.logStarts.get(profileId) ?? data.length).toString('utf8')
              )
              .catch(() => '');
            const failureKind = classifyProbeRuntimeFailure(diagnostic + '\n' + record.reason);
            record.reason = `${failureKind} at ${record.stage}, ${kv}, context=${context}: ${record.reason}${this.state.error ? `; ${this.state.error}` : ''}${/failed to create MTP context/i.test(diagnostic) ? ' MTP draft context could not fit; try one parallel slot, smaller microbatches or explicit partial CPU offload, then rerun with MTP still enabled.' : ''}`;
            record.elapsedMs = Date.now() - started;
            return { record, estimate: null, failureKind };
          }
        },
        restore: async () => {
          // This runs even after cancellation and stays inside the lease.
          trace.stage = 'restore';
          try {
            await this.stopChild();
            if (wasLoaded && original) {
              const restored = await this.start(original, new AbortController().signal);
              if (!restored) throw runtimeError('discoveryRestoreFailed');
              trace.restoration = 'reloaded';
            } else {
              this.publish({ phase: 'idle' });
              trace.restoration = 'left-unloaded';
            }
          } catch (error) {
            trace.restoration = 'failed';
            trace.restoreError = discoveryProbeError(error);
            throw error;
          }
        },
      });
      const restoredProcess = wasLoaded
        ? ('previous-runtime-reloaded' as const)
        : ('left-unloaded' as const);
      const successful = result.options;
      await saveDiscoveryOptions(
        path.join(this.root, discoveryOptionsFile),
        catalog.identityKey,
        catalog.serializedIdentity,
        successful,
        Date.now(),
        true,
        selected.model
      );
      return {
        result,
        restoredProcess,
        ...(wasLoaded && originalId ? { restoredProfileId: originalId } : {}),
      };
    } finally {
      // discoverContextBoundary guarantees restore; this guard covers setup failures
      // before its try/finally is entered.
      if (this.owned && !wasLoaded) {
        await this.stopChild();
        this.publish({ phase: 'idle' });
      }
    }
  }
  async applyContext(
    profileId: string,
    context: number,
    kv: 'f16' | 'q8_0' | 'custom',
    token: string
  ) {
    const lease = this.assertLease(token);
    if (lease.inFlight) throw runtimeError('runtimeBusy');
    lease.inFlight = true;
    try {
      const profile = this.profile(profileId);
      const metadata = profile.engine === 'strata' ? undefined : await inspectGguf(profile.model);
      if (
        !Number.isInteger(context) ||
        context < 512 ||
        context > 1_048_576 ||
        (metadata?.context && context > metadata.context)
      )
        throw runtimeError('invalidValue', 'context');
      const previous = this.effectiveProfile ? { ...this.effectiveProfile } : undefined;
      const previousOverride = this.runtimeOverrides.get(profileId);
      const loaded = this.state.phase === 'ready' && this.state.profileId === profileId;
      if (profile.engine === 'strata') await readStrataConfig(profile.model);
      else await validateProfile(
        kv === 'custom'
          ? { ...this.launchProfile(profile), context }
          : { ...profile, context, cacheK: kv, cacheV: kv }
      );
      if (!loaded) {
        this.runtimeOverrides.set(
          profileId,
          kv === 'custom' ? { ...previousOverride, context } : { context, cacheK: kv, cacheV: kv }
        );
        try {
          await this.persistRuntimeOverrides();
        } catch (error) {
          if (previousOverride) this.runtimeOverrides.set(profileId, previousOverride);
          else this.runtimeOverrides.delete(profileId);
          throw error;
        }
        this.publish({ ...this.state });
        return { applied: false, loaded: false, context, kv };
      }
      try {
        const candidate =
          kv === 'custom'
            ? { ...(previous?.id === profileId ? previous : profile), context }
            : { ...profile, context, cacheK: kv, cacheV: kv };
        const endpoint = await this.start(candidate, lease.controller.signal);
        this.runtimeOverrides.set(
          profileId,
          kv === 'custom' ? { ...previousOverride, context } : { context, cacheK: kv, cacheV: kv }
        );
        await this.persistRuntimeOverrides();
        return {
          applied: true,
          loaded: true,
          context,
          kv,
          endpoint: { url: endpoint.url, args: endpoint.args },
        };
      } catch (error) {
        if (previousOverride) this.runtimeOverrides.set(profileId, previousOverride);
        else this.runtimeOverrides.delete(profileId);
        await this.persistRuntimeOverrides().catch(() => {});
        const rollback = previous
          ? await this.start(previous, new AbortController().signal).then(
              () => true,
              () => false
            )
          : false;
        throw runtimeError(
          'applyFailed',
          `${String(error)}; rollback=${rollback ? 'verified' : 'failed'}`
        );
      }
    } finally {
      lease.inFlight = false;
      this.releaseRuntimeLease(token);
    }
  }
  async list(): Promise<ProfileEntry[]> {
    await this.initialize();
    return Promise.all(
      this.profiles.map(async (stored) => {
        const profile =
          this.canonicalRuntime && stored.backend !== 'native' && stored.engine !== 'strata'
            ? { ...stored, executable: this.canonicalRuntime }
            : stored;
        let inaccessible = profile.model;
        try {
          if (profile.engine === 'strata') await readStrataConfig(profile.model);
          for (const file of [
            profile.model,
            profile.visionEnabled === false ? undefined : profile.projector,
            profile.speculativeMode === 'mtp-external' || profile.speculativeMode === 'draft-simple'
              ? profile.draft
              : undefined,
            profile.backend !== 'native' ? profile.executable : undefined,
          ].filter(Boolean) as string[]) {
            inaccessible = file;
            await fs.access(file, file === profile.executable ? 1 : 0);
          }
          return { profile, available: true };
        } catch {
          return { profile, available: false, error: 'GGUF:missingFile:' + inaccessible };
        }
      })
    );
  }
  async save(profile: GgufProfile): Promise<GgufProfile> {
    await this.initialize();
    profile = withGpuLayerDefault(profile);
    if (this.canonicalRuntime && profile.backend !== 'native' && profile.engine !== 'strata')
      profile = { ...profile, executable: this.canonicalRuntime };
    if (profile.engine === 'strata') {
      await readStrataConfig(profile.model);
      if (!profile.name.trim() || !Number.isInteger(profile.context) ||
          profile.context < 512 || profile.context > strataContextLimit)
        throw runtimeError('invalidValue', 'STRATA profile');
      profile = { ...profile, backend: 'external', executable: strataPython };
    } else {
      if (!profile.id) profile = await resolveFlashAttentionDefault(profile);
      await validateProfile(profile);
    }
    if (
      profile.backend === 'native' &&
      this.profiles.some(
        (p) => p.backend === 'native' && p.model === profile.model && p.id !== profile.id
      )
    )
      throw runtimeError('nativeDuplicatePath');
    const saved = { ...profile, id: profile.id ?? randomUUID() };
    const write = this.writes.then(async () => {
      const next = this.profiles.filter((p) => p.id !== saved.id);
      next.push(saved);
      await this.atomic('gguf-profiles.json', next);
      this.profiles = next;
    });
    this.writes = write.catch(() => {});
    await write;
    return saved;
  }
  async delete(id: string) {
    await this.initialize();
    if (this.state.profileId === id) await this.unload();
    const write = this.writes.then(async () => {
      const next = this.profiles.filter((p) => p.id !== id);
      await this.atomic('gguf-profiles.json', next);
      this.profiles = next;
    });
    this.writes = write.catch(() => {});
    await write;
    const gateway = this.gateways.get(id);
    gateway?.server?.close();
    gateway?.server?.closeAllConnections();
    this.gateways.delete(id);
    this.runtimeOverrides.delete(id);
    await this.persistRuntimeOverrides();
    await this.persistGateways();
  }
  private profile(id: string) {
    const profile = this.profiles.find((p) => p.id === id);
    if (!profile) throw runtimeError('profileMissing', id);
    return this.canonicalRuntime && profile.backend !== 'native' && profile.engine !== 'strata'
      ? { ...profile, executable: this.canonicalRuntime }
      : profile;
  }
  private async persistGateways() {
    await this.atomic(
      'gguf-endpoints.json',
      Object.fromEntries([...this.gateways].map(([id, g]) => [id, { port: g.port, key: g.key }]))
    );
  }
  private async persistRuntimeOverrides() {
    await this.atomic('gguf-context-overrides.json', Object.fromEntries(this.runtimeOverrides));
  }
  async prepare(id: string): Promise<GgufEndpoint> {
    // initialize calls prepare; do not recursively await initialize here.
    const profile = this.profile(id);
    if (profile.backend === 'native') throw runtimeError('nativeUnsupported', 'gateway');
    let gateway = this.gateways.get(id);
    if (!gateway) {
      gateway = { port: 0, key: randomBytes(32).toString('hex') };
      this.gateways.set(id, gateway);
    }
    if (!gateway.server) {
      const server = createServer((req, res) => {
        void this.route(id, req, res);
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(gateway!.port, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      }).catch(() => {
        throw runtimeError('portConflict', String(gateway!.port));
      });
      gateway.server = server;
      gateway.port = (server.address() as { port: number }).port;
      await this.persistGateways();
    }
    return { url: `http://127.0.0.1:${gateway.port}`, key: gateway.key };
  }
  private async route(id: string, req: IncomingMessage, res: ServerResponse) {
    const controller = new AbortController();
    const requestId = randomUUID();
    const sessionHeader = req.headers['agent-session-id'];
    const sessionId = typeof sessionHeader === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(sessionHeader) ? sessionHeader : undefined;
    const diagnostic = (phase: string, extra: Record<string, unknown> = {}) => this.recordInference({ requestId, sessionId, profileId: id, phase, ...extra });
    let counted = false;
    let leaveRuntimeRequest: (() => void) | undefined;
    let releaseInference: (() => void) | undefined;
    let kvLease: { slot: number; release: () => void } | undefined;
    let kvEndpoint: GgufEndpoint | undefined;
    let kvCleanupSlots: number[] = [];
    let observation: ProtocolObservation | undefined;
    const sseObservation = new ManagedSseObservation();
    let streamFailureKind: string | undefined;
    let streamDone = false;
    let streamTail = Buffer.alloc(0);
    const cleanupKv = async () => {
      const lease = kvLease;
      kvLease = undefined;
      if (lease) {
        try {
          if (kvEndpoint && this.endpoint === kvEndpoint) for (const slot of kvCleanupSlots) await this.eraseKvSlot(kvEndpoint, slot);
        } catch {
          // Never reuse a reservation while its KV might still occupy the pool.
          if (this.endpoint === kvEndpoint) await this.stopChild();
          this.runtimeFailures.set(id, { kind: 'kvCleanupFailed', at: new Date().toISOString() });
        } finally { lease.release(); diagnostic('released', { slot: lease.slot, ...this.kvScheduler.snapshot() }); }
      }
    };
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
      if (counted) {
        counted = false;
        this.requests.set(id, Math.max(0, (this.requests.get(id) ?? 1) - 1));
      }
      if (!res.writableEnded && this.flightId === id && !(this.requests.get(id) ?? 0))
        this.controller?.abort();
    });
    try {
      const gateway = this.gateways.get(id)!;
      const provided = Buffer.from(req.headers.authorization ?? '');
      const matches=(key:string)=>{const expected=Buffer.from(`Bearer ${key}`);return provided.length===expected.length && timingSafeEqual(provided,expected);};
      if (!matches(gateway.key)) {
        res.writeHead(401).end();
        return;
      }
      this.profile(id);
      const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && ['/v1/models', '/models'].includes(requestUrl.pathname)) {
        const requiresLiveContext = requestUrl.searchParams.get('context_limit') === '1';
        if (requiresLiveContext) {
          leaveRuntimeRequest = await this.enterRuntimeRequest(controller.signal);
          await this.activate(id, true, controller.signal);
          if (controller.signal.aborted) return;
          counted = true;
          this.requests.set(id, (this.requests.get(id) ?? 0) + 1);
        }
        const runtimeContext =
          this.runtimeInferenceContext?.profileId === id ? this.runtimeInferenceContext : undefined;
        if (requiresLiveContext && !runtimeContext)
          throw runtimeError('contextUnavailable', 'No live llama-server context was reported');
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'local-gguf',
                object: 'model',
                owned_by: 'local',
                ...(runtimeContext
                  ? {
                      context_window: req.headers['x-local-ai-agent-role'] === 'subagent' && runtimeContext.kvUnified === true && runtimeContext.maxConcurrentRequests > 1
                        ? Math.floor(runtimeContext.contextTokens / runtimeContext.totalSlots / 256) * 256 : runtimeContext.contextTokens,
                      meta: {
                        n_ctx: req.headers['x-local-ai-agent-role'] === 'subagent' && runtimeContext.kvUnified === true && runtimeContext.maxConcurrentRequests > 1
                          ? Math.floor(runtimeContext.contextTokens / runtimeContext.totalSlots / 256) * 256 : runtimeContext.contextTokens,
                        kv_reservation_pool_tokens: runtimeContext.kvUnified === true ? runtimeContext.contextTokens : undefined,
                        child_context_tokens: runtimeContext.kvUnified === true && runtimeContext.maxConcurrentRequests > 1
                          ? Math.floor(runtimeContext.contextTokens / runtimeContext.totalSlots / 256) * 256 : runtimeContext.contextTokens,
                        total_slots: runtimeContext.totalSlots,
                        kv_unified: runtimeContext.kvUnified,
                      },
                    }
                  : {}),
              },
            ],
          })
        );
        return;
      }
      if (
        req.method !== 'POST' ||
        !['/v1/chat/completions', '/chat/completions'].includes(requestUrl.pathname)
      ) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 32 * 1024 * 1024) throw runtimeError('requestTooLarge');
        chunks.push(Buffer.from(chunk));
      }
      if (controller.signal.aborted) return;
      leaveRuntimeRequest = await this.enterRuntimeRequest(controller.signal);
      if (controller.signal.aborted) return;
      if (this.auditEnabled) {
        observation = new ProtocolObservation(Buffer.concat(chunks));
        this.auditRecords.push(observation.summary);
        if (this.auditRecords.length > 32) this.auditRecords.shift();
      }
      await this.activate(id, true, controller.signal);
      if (controller.signal.aborted) return;
      const context = this.runtimeInferenceContext!;
      let body = Buffer.concat(chunks);
      if (context.upstreamModel) {
        const payload = JSON.parse(body.toString('utf8'));
        payload.model = context.upstreamModel;
        const template = payload.chat_template_kwargs;
        if (template?.enable_thinking === false) {
          payload.reasoning_effort = 'off';
          delete template.reasoning_effort;
        } else if (typeof template?.reasoning_effort === 'string') {
          // Goose's existing Qwen transport uses medium for the middle preset.
          // STRATA Qwen4 calls that preset high.
          const effort = template.reasoning_effort === 'medium' ? 'high' : template.reasoning_effort;
          template.reasoning_effort = effort;
          payload.reasoning_effort = effort;
        }
        body = Buffer.from(JSON.stringify(payload));
      }
      if (context.kvUnified === true && context.maxConcurrentRequests > 1) {
        const originalPayload = JSON.parse(body.toString('utf8'));
        if (originalPayload.n !== undefined && originalPayload.n !== 1)
          throw runtimeError('unsupportedBudget', 'Multiple completions require separate reservations');
        const child = req.headers['x-local-ai-agent-role'] === 'subagent';
        const budget = child ? Math.floor(context.contextTokens / context.totalSlots / 256) * 256 : context.contextTokens;
        diagnostic('waiting', { role: child ? 'subagent' : 'main', effectiveLimit: budget, ...this.kvScheduler.snapshot() });
        kvLease = await this.kvScheduler.acquire(budget, !child, controller.signal);
        diagnostic('admitted', { slot: kvLease.slot, effectiveLimit: budget, ...this.kvScheduler.snapshot() });
        kvEndpoint = await this.activate(id, true, controller.signal);
        if (this.runtimeInferenceContext !== context)
          throw runtimeError('serverError', 'Runtime changed while waiting for KV capacity');
        kvCleanupSlots = child ? [kvLease.slot] : Array.from({ length: context.totalSlots }, (_, slot) => slot);
        for (const slot of kvCleanupSlots) await this.eraseKvSlot(kvEndpoint, slot);
        if (child) {
          const payload = originalPayload;
          const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${kvEndpoint.key}` };
          const rendered = await fetch(kvEndpoint.url + '/apply-template', {
            method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal,
          });
          if (!rendered.ok) throw runtimeError('unsupportedBudget', 'Server cannot render request for KV accounting');
          const { prompt } = await rendered.json();
          if (typeof prompt !== 'string' || payload.messages?.some((message: { content?: unknown }) =>
            Array.isArray(message.content) && message.content.some((part: { type?: string }) => part.type !== 'text')))
            throw runtimeError('unsupportedBudget', 'Multimodal KV accounting is not supported by this runtime policy');
          const tokenized = await fetch(kvEndpoint.url + '/tokenize', {
            method: 'POST', headers, body: JSON.stringify({ content: prompt, add_special: true, parse_special: true }),
            signal: controller.signal,
          });
          if (!tokenized.ok) throw runtimeError('unsupportedBudget', 'Server tokenization failed');
          const { tokens } = await tokenized.json();
          if (!Array.isArray(tokens)) throw runtimeError('unsupportedBudget', 'Invalid server token count');
          diagnostic('prompt_counted', { slot: kvLease.slot, promptTokens: tokens.length, effectiveLimit: budget });
          body = Buffer.from(JSON.stringify({ ...boundGgufGeneration(payload, tokens.length, budget), id_slot: kvLease.slot }));
        }
      } else {
        releaseInference = await this.inferenceQueue.acquire(controller.signal);
      }
      const endpoint = kvEndpoint ?? await this.activate(id, true, controller.signal);
      if (controller.signal.aborted) return;
      counted = true;
      this.requests.set(id, (this.requests.get(id) ?? 0) + 1);
      const response = await fetch(endpoint.url + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.key}` },
        body,
        signal: controller.signal,
      });
      diagnostic('upstream_response', { httpStatus: response.status, slot: kvLease?.slot });
      const isEventStream = /text\/event-stream/i.test(response.headers.get('content-type') ?? '');
      let responseErrorKind: string | undefined;
      if (!response.ok) {
        responseErrorKind = await upstreamFailureKind(response);
        this.runtimeFailures.set(id, {
          kind: responseErrorKind,
          at: new Date().toISOString(),
          httpStatus: response.status,
        });
      }
      res.writeHead(response.status, {
        'Content-Type': response.headers.get('content-type') ?? 'application/json',
        'Cache-Control': 'no-store',
        ...(responseErrorKind ? { 'X-Local-AI-GGUF-Error': responseErrorKind } : {}),
      });
      if (response.body) {
        const reader = response.body.getReader();
        try {
          while (!controller.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            observation?.chunk(value);
            if (isEventStream) for (const event of sseObservation.feed(value)) {
              diagnostic(String(event.phase), { ...event, slot: kvLease?.slot, httpStatus: response.status });
              if (event.phase === 'stream_error') {
                streamFailureKind = String(event.kind);
                this.runtimeFailures.set(id, { kind: streamFailureKind, at: new Date().toISOString(), httpStatus: response.status });
              }
            }
            if (isEventStream && !streamDone) {
              const probe = Buffer.concat([streamTail, Buffer.from(value)]);
              streamDone = probe.includes(Buffer.from('data: [DONE]'));
              streamTail = probe.subarray(Math.max(0, probe.length - 32));
            }
            if (!res.write(value))
              await new Promise<void>((resolve) => {
                res.once('drain', resolve);
                res.once('close', resolve);
              });
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      }
      if (response.ok && isEventStream && !streamDone && !streamFailureKind && !controller.signal.aborted) {
        this.runtimeFailures.set(id, { kind: 'streamAborted', at: new Date().toISOString() });
        res.destroy(
          new Error('GGUF:streamAborted: llama-server closed the event stream before [DONE]')
        );
        return;
      }
      if (response.ok && !streamFailureKind) this.runtimeFailures.delete(id);
      await cleanupKv();
      res.end();
    } catch (error) {
      if (controller.signal.aborted) {
        diagnostic('cancelled', { slot: kvLease?.slot });
        this.runtimeFailures.set(id, { kind: 'cancelled', at: new Date().toISOString() });
        return;
      }
      const failureCode = classifyManagedGatewayFailure(error, controller.signal, res.headersSent);
      // Only this local typed error contains safe measured numbers. Arbitrary
      // upstream/transport messages can contain private input and stay redacted.
      const budgetDetails = error instanceof GgufContextBudgetError ? {
        effectiveLimit: error.effectiveLimit, promptTokens: error.promptTokens,
      } : {};
      diagnostic('error', { kind: failureCode, slot: kvLease?.slot, streaming: res.headersSent, ...budgetDetails });
      this.runtimeFailures.set(id, {
        kind: failureCode.slice('GGUF:'.length).replace(/:$/, ''),
        at: new Date().toISOString(),
      });
      if (!res.destroyed) {
        if (res.headersSent) {
          // Once SSE starts, close the stream so Goose can classify a truncated response.
          res.destroy(error instanceof Error ? error : undefined);
        } else {
          res.writeHead(failureCode === 'GGUF:contextExceeded:' ? 413 : failureCode === 'GGUF:unsupportedBudget:' ? 422 : 503, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                message: error instanceof GgufContextBudgetError ? error.message : failureCode,
                type: 'local_runtime_error',
                ...budgetDetails,
              },
            })
          );
        }
      }
    } finally {
      await cleanupKv();
      releaseInference?.();
      observation?.finish();
      if (counted) {
        counted = false;
        this.requests.set(id, Math.max(0, (this.requests.get(id) ?? 1) - 1));
      }
      leaveRuntimeRequest?.();
    }
  }
  async activate(
    id: string,
    fromRequest = false,
    requestSignal?: AbortSignal
  ): Promise<GgufEndpoint> {
    await this.initialize();
    if (!fromRequest && this.runtimeLease) throw runtimeError('runtimeBusy');
    // Saved profile edits remain pending for the loaded shared process until explicit reload.
    if (
      fromRequest &&
      this.state.profileId === id &&
      this.state.phase === 'ready' &&
      this.endpoint &&
      this.owned?.exitCode === null &&
      this.owned.signalCode === null
    )
      return this.endpoint;
    const profile = this.profile(id);
    const launchProfile = profile.engine === 'strata' ? this.launchProfile(profile) : await resolveFlashAttentionDefault(this.launchProfile(profile));
    const fingerprint = runtimeFingerprint(launchProfile);
    if (
      this.state.phase === 'ready' &&
      this.currentFingerprint === fingerprint &&
      this.endpoint &&
      this.owned?.exitCode === null &&
      this.owned.signalCode === null
    )
      return this.endpoint;
    if (!fromRequest && this.runtimeRequestCount > 0) throw runtimeError('runtimeBusy');
    if (
      this.state.phase === 'ready' &&
      this.currentFingerprint !== fingerprint &&
      (this.requests.get(id) ?? 0) > (fromRequest ? 1 : 0)
    )
      throw runtimeError('runtimeBusy');
    if ([...this.requests].some(([other, count]) => other !== id && count > 0)) {
      if (!fromRequest) throw runtimeError('runtimeBusy');
      await this.waitAdmission(requestSignal);
      return this.activate(id, true, requestSignal);
    }
    if (this.flight) {
      if (this.flightId === id) return this.flight;
      if (!fromRequest) throw runtimeError('runtimeBusy');
      await Promise.race([
        this.flight.catch(() => {}),
        new Promise<never>((_, reject) => {
          const abort = () =>
            reject(new DOMException('Local runtime request cancelled', 'AbortError'));
          requestSignal?.addEventListener('abort', abort, { once: true });
          this.flight
            ?.finally(() => requestSignal?.removeEventListener('abort', abort))
            .catch(() => {});
        }),
      ]);
      return this.activate(id, true, requestSignal);
    }
    this.controller = new AbortController();
    this.flightId = id;
    const signal = this.controller.signal;
    this.flight = this.start(launchProfile, signal).finally(() => {
      this.flight = undefined;
      this.flightId = undefined;
    });
    return this.flight;
  }
  private launchProfile(profile: GgufProfile): GgufProfile {
    const override = this.runtimeOverrides.get(profile.id!);
    return override
      ? {
          ...profile,
          context: override.context,
          ...(override.cacheK ? { cacheK: override.cacheK, cacheV: override.cacheV } : {}),
        }
      : { ...profile };
  }
  private async waitForRuntimeLease(): Promise<void> {
    while (this.runtimeLease) await this.runtimeLease.released;
  }
  private async start(
    profile: GgufProfile,
    signal: AbortSignal,
    verboseDiagnostics = false,
    diagnosticLogPath?: string
  ): Promise<GgufEndpoint> {
    const strata = profile.engine === 'strata';
    if (!strata) profile = await resolveFlashAttentionDefault(profile);
    const id = profile.id!;
    let logStart = 0;
    let strataLaunch: Awaited<ReturnType<typeof createStrataLaunch>> | undefined;
    let templateDirectory: string | undefined;
    try {
      await this.stopChild();
      this.publish({ phase: 'validating', profileId: id });
      const capabilities =
        strata || profile.backend === 'native' ? undefined : await probeRuntime(profile.executable);
      if (!strata && !capabilities) await validateProfile(profile);
      const launchConfiguration = capabilities
        ? await preflightLaunchProfile(profile, capabilities)
        : profile;
      signal.throwIfAborted();
      if (profile.backend === 'native') throw runtimeError('nativeUnsupported', 'external process');
      const port = await new Promise<number>((resolve, reject) => {
        const server = createTcpServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const port = (server.address() as { port: number }).port;
          server.close(() => resolve(port));
        });
      });
      const key = randomBytes(32).toString('hex');
      const args = strata
        ? ['--ctx-size', String(profile.context), '--cache-type-k', profile.cacheK ?? 'q8_0',
           '--cache-type-v', profile.cacheK ?? 'q8_0']
        : buildArguments(launchConfiguration, port, capabilities);
      if (!profile.chatTemplate && capabilities?.flags.includes('--chat-template-file')) {
        const metadata = await readSpeculativeMetadata(profile.model).catch(() => undefined);
        const template = compatibleChatTemplate(metadata?.chatTemplate);
        if (template) {
          templateDirectory = await fs.mkdtemp(path.join(this.root, 'gguf-template-'));
          const templatePath = path.join(templateDirectory, 'chat.jinja');
          await fs.writeFile(templatePath, template, { mode: 0o600 });
          args.push('--chat-template-file', templatePath);
        }
      }
      if (args.includes('--kv-unified') && capabilities?.flags.includes('--slot-save-path')) {
        const slotDirectory = path.join(this.root, 'runtime-slots');
        await fs.mkdir(slotDirectory, { recursive: true, mode: 0o700 });
        args.push('--slot-save-path', slotDirectory);
        if (capabilities.flags.includes('--no-context-shift')) args.push('--no-context-shift');
      }
      if (verboseDiagnostics) args.push('--verbose');
      if (
        (profile.speculativeMode ?? 'off') === 'off' &&
        capabilities?.flags.includes('--spec-type')
      )
        args.push('--spec-type', 'none');
      const logPath =
        diagnosticLogPath ??
        path.join(process.env.LOCAL_AI_DESKTOP_LOG_DIR ?? this.root, `gguf-${id}.log`);
      await fs.mkdir(path.dirname(logPath), { recursive: true });
      // Rotate between launches; never truncate a live runtime's open descriptor.
      const previousSize = await fs
        .stat(logPath)
        .then((s) => s.size)
        .catch(() => 0);
      if (previousSize > 16 * 1024 * 1024) await fs.rename(logPath, logPath + '.1');
      if (strata) strataLaunch = await createStrataLaunch(profile, port, key, this.root, logPath);
      const childArgs = strataLaunch?.args ?? args;
      const fd = openSync(logPath, 'a', 0o600);
      logStart = fstatSync(fd).size;
      this.logStarts.set(id, logStart);
      let child: ChildProcess;
      try {
        signal.throwIfAborted();
        const protectedLinux = process.platform === 'linux' && existsSync('/usr/bin/setpriv');
        child = spawn(
          protectedLinux ? '/usr/bin/setpriv' : profile.executable,
          protectedLinux ? ['--pdeathsig', 'KILL', profile.executable, ...childArgs] : childArgs,
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            env: {
              ...process.env,
              LLAMA_API_KEY: key,
              ...(strata ? { PYTHONUTF8: '1', PYTHONNOUSERSITE: '1', PYTHONHOME: '', PYTHONPATH: '' } : {}),
              ...((profile.speculativeMode ?? 'off') === 'off' ||
              profile.speculativeMode === 'mtp-embedded'
                ? { LLAMA_ARG_MODEL_DRAFT: '' }
                : {}),
            },
          }
        );
      } catch (error) {
        closeSync(fd);
        throw error;
      }
      // The quota belongs to this child, not the append-only history. A previous
      // launch near the limit must not consume the next probe's startup evidence.
      // Rotation above bounds the current append log to two launch budgets.
      let logBytes = 0;
      let logStopped = false;
      const recordLog = (chunk: Buffer) => {
        if (logStopped) return;
        try {
          if (logBytes + chunk.length > 16 * 1024 * 1024) {
            writeSync(fd, '\n[Local AI Desktop: runtime diagnostic limit reached]\n');
            logStopped = true;
          } else {
            writeSync(fd, chunk);
            logBytes += chunk.length;
          }
        } catch {
          logStopped = true;
        }
      };
      child.stdout?.on('data', recordLog);
      child.stderr?.on('data', recordLog);
      this.childClosed.set(
        child,
        new Promise<void>((resolve) =>
          child.once('close', () => {
        closeSync(fd);
        void strataLaunch?.cleanup().catch(() => {});
        resolve();
          })
        )
      );
      this.owned = child;
      let failure: Error | undefined;
      const guardedPlacement =
        profile.gpuBlockIds !== undefined || !!launchConfiguration.moeCacheMiB;
      let stopMemoryWatch: (() => void) | undefined;
      if (guardedPlacement) {
        try {
          await attachOwnedMemoryScope(child.pid!);
        } catch (error) {
          child.kill('SIGTERM');
          throw error;
        }
        stopMemoryWatch = watchOwnedMemory(() => {
          if (this.owned !== child) return;
          failure = runtimeError('placement', 'Memory safety stop: 7 GiB RAM reserve unavailable');
          this.publish({ phase: 'failed', profileId: id, args, logPath, error: failure.message });
          this.endpoint = undefined;
          this.currentFingerprint = undefined;
          child.kill('SIGTERM');
        });
        child.once('exit', () => stopMemoryWatch?.());
      }
      this.publish({ phase: 'starting', profileId: id, args, logPath });
      child.on('error', (error) => {
        failure = error;
      });
      child.once('exit', (code, exitSignal) => {
        if (this.owned === child) {
          this.owned = undefined;
          this.endpoint = undefined;
          this.currentFingerprint = undefined;
          this.effectiveProfile = undefined;
          this.runtimeInferenceContext = undefined;
          this.inferenceQueue.setCapacity(1);
          if (this.state.phase !== 'stopping' && !signal.aborted)
            this.publish({
              phase: 'failed',
              profileId: id,
              error: failure?.message ?? `GGUF:processExit:${code ?? exitSignal}; ${logPath}`,
              args,
              logPath,
            });
          void classifyRuntimeFailure(logPath, logStart).then((reason) => {
            if (
              reason === 'deviceMemory' &&
              this.state.phase === 'failed' &&
              this.state.logPath === logPath
            )
              this.publish({ ...this.state, error: 'GGUF:deviceMemory:' });
          });
        }
      });
      try {
        await waitForLlamaServerReadiness({
          signal,
          timeoutMs: strata ? 900_000 : undefined,
          assertRunning: () => {
            if (failure) throw failure;
            if (child.exitCode !== null || child.signalCode !== null)
              throw runtimeError('processExit', logPath);
          },
          probe: async (timeoutMs) => {
            try {
              const response = await fetch(`http://127.0.0.1:${port}/health`, {
                headers: { Authorization: `Bearer ${key}` },
                signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
              });
              if (!strata || !response.ok) return response.ok;
              const health = await response.json();
              return health.loaded === true && health.max_context === profile.context &&
                health.model === strataLaunch?.model;
            } catch {
              signal.throwIfAborted();
              return false;
            }
          },
        });
      } catch (error) {
        if (error instanceof LlamaServerReadinessTimeout) throw runtimeError('timeout', logPath);
        throw error;
      }
      signal.throwIfAborted();
      const endpoint = { url: `http://127.0.0.1:${port}`, key, args, logPath };
      const runtimeInferenceContext = strataLaunch
        ? { profileId: id, contextTokens: profile.context, totalSlots: 1, kvUnified: false,
            maxConcurrentRequests: 1, upstreamModel: strataLaunch.model }
        : await this.inspectRuntimeInferenceContext(
        id,
        endpoint,
        args,
        logPath,
        signal
      );
      signal.throwIfAborted();
      this.endpoint = endpoint;
      if (runtimeInferenceContext.kvUnified === true && runtimeInferenceContext.maxConcurrentRequests > 1) {
        for (let slot = 0; slot < runtimeInferenceContext.totalSlots; slot++) await this.eraseKvSlot(endpoint, slot);
        this.kvScheduler.configure(runtimeInferenceContext.totalSlots, runtimeInferenceContext.contextTokens);
      }
      this.runtimeInferenceContext = runtimeInferenceContext;
      this.inferenceQueue.setCapacity(runtimeInferenceContext.maxConcurrentRequests);
      this.currentFingerprint = runtimeFingerprint(profile);
      this.effectiveProfile = { ...profile };
      this.publish({ phase: 'ready', profileId: id, args, logPath });
      return this.endpoint;
    } catch (error) {
      await strataLaunch?.cleanup().catch(() => {});
      const failedLogPath = this.state.profileId === id ? this.state.logPath : undefined;
      const failedArgs = this.state.profileId === id ? this.state.args : undefined;
      const failureCode = await classifyRuntimeFailure(failedLogPath, logStart);
      await this.stopChild();
      this.publish(
        signal.aborted
          ? { phase: 'idle' }
          : {
              phase: 'failed',
              profileId: id,
              error: failureCode === 'deviceMemory' ? 'GGUF:deviceMemory:' : String(error),
              logPath: failedLogPath,
              args: failedArgs,
            }
      );
      throw error;
    } finally {
      if (templateDirectory) {
        await fs.rm(templateDirectory, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  private async stopChild() {
    const child = this.owned;
    const strata = this.profiles.some((profile) =>
      profile.id === this.state.profileId && profile.engine === 'strata');
    this.endpoint = undefined;
    this.currentFingerprint = undefined;
    this.effectiveProfile = undefined;
    this.runtimeInferenceContext = undefined;
    this.inferenceQueue.setCapacity(1);
    if (!child) return;
    this.publish({ ...this.state, phase: 'stopping' });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      if (child.exitCode !== null || child.signalCode !== null) {
        clearTimeout(timer);
        resolve();
      } else if (process.platform === 'win32' && strata && child.pid) {
        // The control Python process owns separate engine and vision processes.
        execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true },
          (error) => { if (error) child.kill('SIGTERM'); });
      } else {
        child.kill('SIGTERM');
      }
    });
    await this.childClosed.get(child);
    if (this.owned === child) this.owned = undefined;
  }
  async unload(force = false) {
    if (!force && this.runtimeLease) throw runtimeError('runtimeBusy');
    await this.waitForRuntimeLease();
    if (!force && this.runtimeRequestCount > 0) throw runtimeError('runtimeBusy');
    this.controller?.abort();
    await this.flight?.catch(() => {});
    await this.stopChild();
    this.publish({ phase: 'idle' });
  }
  async shutdown() {
    const lease = this.runtimeLease;
    lease?.controller.abort();
    if (lease && !lease.inFlight) this.releaseRuntimeLease(lease.token);
    await this.discoveryFlight?.catch(() => {});
    await this.unload(true);
    await this.telemetryWrites;
    for (const gateway of this.gateways.values()) {
      gateway.server?.closeAllConnections();
      gateway.server?.close();
    }
  }
  killOnExit() {
    this.owned?.kill('SIGKILL');
  }
}
let service: ManagedGguf;
const remoteRuntimeLeaseOwners = new Map<
  string,
  { owner: EventEmitter & { id: number }; timer?: ReturnType<typeof setTimeout> }
>();
let nextRemoteRuntimeOwnerId = -1;
const REMOTE_RUNTIME_LEASE_TIMEOUT_MS = 15 * 60 * 1000;

function renewRemoteRuntimeLease(token: string): void {
  const lease = remoteRuntimeLeaseOwners.get(token);
  if (!lease) return;
  if (lease.timer) clearTimeout(lease.timer);
  lease.timer = setTimeout(() => {
    service.cancelDiscovery(token);
    lease.owner.emit('destroyed');
    remoteRuntimeLeaseOwners.delete(token);
  }, REMOTE_RUNTIME_LEASE_TIMEOUT_MS);
}

// Modified for Local AI Desktop: route remote-client context controls to the host GPU runtime.
export async function handleRemoteGgufControlRequest(input: unknown): Promise<unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid managed GGUF request');
  }
  const request = input as Record<string, unknown>;
  const stringField = (key: string): string => {
    const value = request[key];
    if (typeof value !== 'string' || value.length > 256) throw new Error(`Invalid ${key}`);
    return value;
  };
  const tokenField = () => stringField('token');

  switch (request.action) {
    case 'ping':
      return { available: true };
    case 'profiles':
      return (await service.list()).filter(({ available }) => available);
    case 'state':
      return service.state;
    case 'capabilities':
      return service.capabilities(stringField('profileId'));
    case 'catalog':
      return service.getDiscoveryCatalog(stringField('profileId'));
    case 'status':
      if (typeof request.token === 'string') renewRemoteRuntimeLease(request.token);
      return service.discoveryStatus();
    case 'acquire': {
      const owner = Object.assign(new EventEmitter(), { id: nextRemoteRuntimeOwnerId-- });
      const token = await service.acquireRuntimeLease(owner as unknown as WebContents);
      remoteRuntimeLeaseOwners.set(token, { owner });
      renewRemoteRuntimeLease(token);
      return { token };
    }
    case 'release': {
      const token = tokenField();
      const lease = remoteRuntimeLeaseOwners.get(token);
      if (lease) {
        if (lease.timer) clearTimeout(lease.timer);
        remoteRuntimeLeaseOwners.delete(token);
        service.releaseAcquiredLease(token);
        lease.owner.emit('destroyed');
      }
      return { released: true };
    }
    case 'cancel': {
      const token = tokenField();
      service.cancelDiscovery(token);
      return { cancelled: true };
    }
    case 'discover':
      return service.runContextDiscovery(stringField('profileId'), tokenField());
    case 'apply': {
      const context = request.context;
      const kv = request.kv;
      if (!Number.isInteger(context) || (kv !== 'f16' && kv !== 'q8_0' && kv !== 'custom')) {
        throw new Error('Invalid context configuration');
      }
      return service.applyContext(
        stringField('profileId'),
        context as number,
        kv,
        tokenField()
      );
    }
    default:
      throw new Error('Unknown managed GGUF action');
  }
}

export function releaseRemoteGgufControlLeases(): void {
  for (const [token, lease] of remoteRuntimeLeaseOwners) {
    if (lease.timer) clearTimeout(lease.timer);
    service.cancelDiscovery(token);
    service.releaseAcquiredLease(token);
    lease.owner.emit('destroyed');
  }
  remoteRuntimeLeaseOwners.clear();
}

export function managedDesktopState() { return {...service.state}; }
export async function shutdownManagedGguf() {
  await service?.shutdown();
}
export async function stopManagedGguf() {
  await service?.unload();
}
export function registerManagedGguf(canonicalOverride?: string) {
  const canonical = canonicalOverride ?? (app.isPackaged
    ? path.join(process.resourcesPath, 'llama', 'llama-server')
    : path.resolve(app.getAppPath(), '../../runtime/llama/llama-server'));
  service = new ManagedGguf(
    app.getPath('userData'),
    (state) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('gguf-state', state);
    },
    canonical
  );
  ipcMain.handle('gguf-runtime', () => canonical);
  ipcMain.handle('gguf-list', () => service.list());
  const profilesChanged = () => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('gguf-profiles-changed');
  };
  ipcMain.handle('gguf-save', async (_event, profile: GgufProfile) => {
    const saved = await service.save(profile);
    profilesChanged();
    return saved;
  });
  ipcMain.handle('gguf-delete', async (_event, id: string) => {
    await service.delete(id);
    profilesChanged();
  });
  ipcMain.handle('gguf-validate', (_event, profile: GgufProfile) =>
    inspectProfile(profile.backend === 'native' ? profile : { ...profile, executable: canonical })
  );
  ipcMain.handle('gguf-diagnostics', (_event, id: string) => service.diagnostics(id));
  ipcMain.handle('gguf-set-vision', (_event, id: string, enabled: boolean) =>
    service.setVision(id, enabled)
  );
  ipcMain.handle('gguf-set-mtp', (_event, id: string, enabled: boolean) =>
    service.setEmbeddedMtp(id, enabled)
  );
  ipcMain.handle('gguf-reload-profile', (_event, id: string, token: string) =>
    service.reloadProfile(id, token)
  );
  ipcMain.handle('gguf-capabilities', (_event, id: string) => service.capabilities(id));
  ipcMain.handle('gguf-placement', async (_event, profile: GgufProfile) =>
    placementPreview({ ...profile, executable: canonical }, await probeRuntime(canonical))
  );
  ipcMain.handle('gguf-probe', (_event, _executable: string) => probeRuntime(canonical));
  ipcMain.handle('gguf-discovery-catalog', (_event, id: string) => service.getDiscoveryCatalog(id));
  ipcMain.handle('gguf-discovery-acquire', (event) => service.acquireRuntimeLease(event.sender));
  ipcMain.handle('gguf-discovery-release', (_event, token: string) =>
    service.releaseAcquiredLease(token)
  );
  ipcMain.handle('gguf-discovery-cancel', (_event, token: string) =>
    service.cancelDiscovery(token)
  );
  ipcMain.handle('gguf-discovery-run', (_event, id: string, token: string) =>
    service.runContextDiscovery(id, token)
  );
  ipcMain.handle('gguf-discovery-status', () => service.discoveryStatus());
  ipcMain.handle(
    'gguf-apply-context',
    (_event, id: string, context: number, kv: 'f16' | 'q8_0' | 'custom', token: string) =>
      service.applyContext(id, context, kv, token)
  );
  ipcMain.handle('gguf-prepare', async (_event, id: string) => {
    await service.initialize();
    return service.prepare(id);
  });
  ipcMain.handle('gguf-start', (_event, id: string) => service.activate(id));
  ipcMain.handle('gguf-state', () => service.state);
  ipcMain.handle('gguf-protocol-audit', (_event, enabled?: boolean) =>
    service.protocolAudit(enabled)
  );
  ipcMain.handle('gguf-stop', () => service.unload());
  void service
    .initialize()
    .catch((error) => console.error('Local profiles initialization failed', String(error)));
  let quitting: 'open'|'checking'|'approved' = 'open';
  app.on('before-quit', (event) => {
    if (quitting==='approved') return;
    event.preventDefault();
    if(quitting==='checking')return;
    quitting='checking';
    void (async()=>{
      try {
        await shutdownManagedGguf();
        quitting='approved';app.quit();
      }catch(error){
        quitting='open';
        console.error('Desktop shutdown blocked',String(error));
        // Keep the main event loop available for recovery. A synchronous native
        // error box here can deadlock a concurrent recovery/close request.
        void dialog.showMessageBox({type:'warning',title:'Desktop shutdown blocked',
          message:String(error),
          detail:'The app-owned model may still be active. You can return to the Desktop or exit without claiming a clean model shutdown.',
          buttons:['Return to Desktop','Exit anyway'],defaultId:0,cancelId:0})
          .then(choice=>{if(choice.response===1){quitting='approved';app.exit(0);}})
          .catch(dialogError=>console.error('Shutdown warning unavailable',String(dialogError)));
      }
    })();
  });
  process.on('exit', () => service.killOnExit());
}
