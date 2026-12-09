// Local AI Desktop: metadata + selected runtime, without loading model weights.
import type { RuntimeProbe } from './ggufTypes';
import type { SpeculativeMetadata } from './ggufSpeculativeMetadata';
export interface ManagedReasoningCapabilities {
  thinkingSupported: boolean;
  thinkingToggleSupported: boolean;
  reasoningEffortSupported: boolean;
  supportedEfforts: Array<'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'>;
  nativeQwenEfforts?: boolean;
  status: 'available' | 'unsupported' | 'unknown';
  diagnostic?: 'runtime' | 'template' | 'metadata';
}
export function detectManagedReasoning(
  metadata: Pick<SpeculativeMetadata, 'thinkingToggle' | 'nativeQwenEfforts' | 'supportedEfforts' | 'reasoningControlsPresent'> | undefined,
  runtime: Pick<RuntimeProbe, 'flags'>,
  customTemplate = false
): ManagedReasoningCapabilities {
  const base: ManagedReasoningCapabilities = { thinkingSupported: false, thinkingToggleSupported: false,
    reasoningEffortSupported: false, supportedEfforts: [], status: 'unknown' };
  if (customTemplate) return { ...base, diagnostic: 'template' };
  if (!metadata) return { ...base, diagnostic: 'metadata' };
  const supportedEfforts: ManagedReasoningCapabilities['supportedEfforts'] = metadata.supportedEfforts
    ?? (metadata.nativeQwenEfforts ? ['low', 'medium', 'xhigh'] : []);
  const thinkingSupported = metadata.thinkingToggle === true || supportedEfforts.length > 0;
  if (!thinkingSupported) return metadata.reasoningControlsPresent
    ? { ...base, diagnostic: 'template' } : { ...base, status: 'unsupported' };
  // Both flags identify the llama.cpp Jinja argument transport used by Goose's
  // managed template adapter. A numeric sampler budget is independent of this.
  if (!runtime.flags.includes('--jinja') || !runtime.flags.includes('--chat-template-kwargs'))
    return { ...base, thinkingSupported, diagnostic: 'runtime' };
  const reasoningEffortSupported = supportedEfforts.length > 0;
  const thinkingToggleSupported = metadata.thinkingToggle === true;
  if (!thinkingToggleSupported && !reasoningEffortSupported) return { ...base, thinkingSupported, diagnostic: 'template' };
  return { thinkingSupported, thinkingToggleSupported, reasoningEffortSupported,
    supportedEfforts, nativeQwenEfforts: metadata.nativeQwenEfforts === true, status: 'available' };
}
