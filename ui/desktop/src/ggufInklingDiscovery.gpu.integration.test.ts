// Opt-in RTX validation for Inkling 2 architecture, Vision, reasoning metadata, and context discovery.
import { expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

vi.mock('electron', () => ({ app: {}, ipcMain: {}, BrowserWindow: { getAllWindows: () => [] } }));

import { ManagedGguf } from './managedGguf';

it.skipIf(
  process.env.LAD_INKLING_GPU !== '1' ||
    !process.env.LAD_INKLING_MODEL ||
    !process.env.LAD_INKLING_MMPROJ
)('discovers Inkling 2 context and exposes its native reasoning and Vision capabilities', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lad-inkling-discovery-'));
  const model = process.env.LAD_INKLING_MODEL!;
  const projector = process.env.LAD_INKLING_MMPROJ!;
  const executable = process.env.LAD_INKLING_RUNTIME ?? resolve('../../runtime/llama/llama-server');
  const service = new ManagedGguf(root, () => {}, executable);
  let report: unknown;

  try {
    const profile = await service.save({
      name: 'Inkling 2 Mini',
      model,
      projector,
      executable,
      backend: 'external',
      gpuLayers: 999,
      context: 16384,
      visionEnabled: true,
      flashAttention: 'on',
      speculativeMode: 'off',
    });
    const capabilities = await service.capabilities(profile.id!);
    expect(capabilities.reasoning).toMatchObject({
      thinkingSupported: true,
      thinkingToggleSupported: true,
      reasoningEffortSupported: true,
      supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(capabilities.visionSupported).toBe(true);
    expect((await service.getDiscoveryCatalog(profile.id!)).hardLimit).toBe(1048576);

    const token = await service.acquireRuntimeLease({ id: 9901, once: () => {} } as never);
    const result = await service.runContextDiscovery(profile.id!, token);
    report = result;
    await writeFile('/tmp/lad-inkling-discovery-report.json', JSON.stringify(result, null, 2));

    expect(result.result.options.some((option) => option.kvCacheType === 'f16')).toBe(true);
    expect(result.result.probes?.some((probe) => probe.startup && probe.health && probe.inference)).toBe(true);
    expect(service.state.phase).toBe('idle');
  } finally {
    await service.shutdown();
    await writeFile(
      '/tmp/lad-inkling-discovery-final.json',
      JSON.stringify(report ?? { error: service.state.error }, null, 2)
    );
    await rm(root, { recursive: true, force: true });
  }
}, 900000);
