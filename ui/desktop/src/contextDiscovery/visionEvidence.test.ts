// Regression fixture uses sanitized real 5047748 startup allocation lines.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseLlamaAllocationLog } from './contextEstimate';
import { buildArguments } from '../ggufConfig';
const text = readFileSync('src/contextDiscovery/fixtures/qwen35-text-mtp-5047748.log', 'utf8');
const projector = '/models/mmproj.gguf';
const args = ['--spec-type', 'draft-mtp'];
const visionLines = `clip_model_loader: has vision encoder\nload_hparams: model size: 888.00 MiB\nreserve_compute_meta: CPU compute buffer size = 32.00 MiB\nsrv load_model: loaded multimodal model, '${projector}'\n`;
const mtmdVisionLines = `mtmd_model_loader: has vision encoder\nload_hparams: model size: 888.00 MiB\nmtmd_backends: using CUDA0 backend\nmtmd_context:      CUDA0 compute buffer size =    96.00 MiB\nmtmd_context:        CPU compute buffer size =    24.00 MiB\nsrv load_model: loaded multimodal model, '${projector}'\n`;
const vision = text.replace(/(?=^.*srv\s+load_model: initializing,)/m, visionLines);
describe('discovery Vision launch evidence', () => {
  it('accepts Vision Off without any projector mention and recognizes the renamed completion marker', () => {
    expect(text).not.toMatch(/mmproj|vision encoder/);
    const evidence = parseLlamaAllocationLog(text, args);
    expect(evidence.visionPresent).toBe(false);
    expect(evidence.unknownReasons).toEqual([]);
    expect(evidence.kvTypeK).toBe('q8_0');
    expect(evidence.speculativeKvTypeK).toBe('f16');
    expect(evidence.speculativeMode).toBe('mtp');
  });
  it('requires the correct loaded projector and completed startup for Vision On', () => {
    expect(parseLlamaAllocationLog(vision, [...args, '--mmproj', projector]).unknownReasons).toEqual([]);
    expect(parseLlamaAllocationLog(text, [...args, '--mmproj', projector]).unknownReasons.join(' ')).toContain('выбранного визуального проектора');
    expect(parseLlamaAllocationLog(vision, [...args, '--mmproj', '/wrong.gguf']).unknownReasons.join(' ')).toContain('выбранного визуального проектора');
    const failed = vision.replace(/^.*srv\s+server_run_i: model loaded.*$/m, 'CUDA allocation failed');
    expect(parseLlamaAllocationLog(failed, [...args, '--mmproj', projector]).unknownReasons.join(' ')).toContain('выбранного визуального проектора');
  });
  it('recognizes current mtmd projector allocation logs and accounts for host and CUDA memory', () => {
    const mtmdVision = text.replace(/(?=^.*srv\s+load_model: initializing,)/m, mtmdVisionLines);
    const baseline = parseLlamaAllocationLog(text, args);
    const evidence = parseLlamaAllocationLog(mtmdVision, [...args, '--mmproj', projector]);
    expect(evidence.unknownReasons).toEqual([]);
    expect(evidence.visionPresent).toBe(true);
    expect(evidence.allocations.weights.device! - baseline.allocations.weights.device!).toBe(888 * 1024 ** 2);
    expect(evidence.allocations.compute.device! - baseline.allocations.compute.device!).toBe(96 * 1024 ** 2);
    expect(evidence.allocations.compute.host! - baseline.allocations.compute.host!).toBe(24 * 1024 ** 2);
  });
  it('does not reuse Vision On evidence after switching to Off or another profile load', () => {
    const p = { name: 'model', model: '/models/target.gguf', executable: '/runtime/llama-server', context: 16384, gpuLayers: 999, projector };
    expect(buildArguments({ ...p, visionEnabled: true }, 0)).toContain('--mmproj');
    const off = buildArguments({ ...p, visionEnabled: false }, 0);
    expect(off).not.toContain('--mmproj');
    expect(p.projector).toBe(projector);
    const evidence = parseLlamaAllocationLog(vision + '\n' + text, off);
    expect(evidence.visionPresent).toBe(false);
    expect(evidence.unknownReasons).toEqual([]);
    expect(parseLlamaAllocationLog(vision, off).unknownReasons.join(' ')).toContain('Vision выключен');
  });
  it('does not certify incomplete allocation evidence just because Vision is Off', () => {
    const evidence = parseLlamaAllocationLog('srv server_run_i: model loaded', args);
    expect(evidence.visionPresent).toBe(false);
    expect(evidence.unknownReasons.length).toBeGreaterThan(0);
  });
});
