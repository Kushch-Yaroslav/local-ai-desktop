import type { ManagedReasoningCapabilities } from './ggufReasoningCapabilities';
/** Existing Goose transport IDs; capabilities are detected from template/runtime, not names. */
export function managedProviderHeaders(capabilities: {
  thinking: boolean;
  nativeEfforts?: boolean;
  vision: boolean;
  reasoning?: ManagedReasoningCapabilities;
}): Record<string, string> {
  const toggle = capabilities.reasoning?.thinkingToggleSupported ?? capabilities.thinking;
  const efforts = capabilities.reasoning?.reasoningEffortSupported ?? capabilities.nativeEfforts;
  const nativeQwen = capabilities.reasoning
    ? capabilities.reasoning.nativeQwenEfforts === true || (toggle && !efforts)
    : true;
  return {
    'X-Local-AI-Managed-GGUF': '1',
    ...(capabilities.reasoning?.reasoningEffortSupported && !nativeQwen
      ? {
          'X-Local-AI-Managed-Template': 'gguf-effort-v1',
          'X-Local-AI-Reasoning-Efforts': capabilities.reasoning.supportedEfforts.join(','),
          ...(capabilities.reasoning.thinkingToggleSupported
            ? { 'X-Local-AI-Reasoning-Toggle': '1' }
            : {}),
        }
      : {}),
    ...(capabilities.reasoning?.thinkingToggleSupported && !efforts && !nativeQwen
      ? { 'X-Local-AI-Managed-Template': 'gguf-toggle-v1' }
      : {}),
    ...(toggle && nativeQwen
      ? {
          'X-Local-AI-Managed-Qwen': efforts ? 'qwen35-v1' : 'qwen35-toggle-v1',
          'X-Local-AI-Vision': capabilities.vision ? '1' : '0',
        }
      : capabilities.vision ? { 'X-Local-AI-Vision': '1' } : {}),
  };
}
