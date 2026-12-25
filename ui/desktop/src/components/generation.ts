// Local AI Desktop. The server advertises the active transport's ranges.
import { getAcpClient } from '../acp/acpConnection';

export const fields = [
  'temperature',
  'top_k',
  'top_p',
  'min_p',
  'repeat_penalty',
  'repeat_last_n',
  'frequency_penalty',
  'presence_penalty',
  'dry_multiplier',
  'dry_base',
  'dry_allowed_length',
  'dry_penalty_last_n',
  'seed',
  'max_tokens',
] as const;
export type Field = (typeof fields)[number];
export type Values = Partial<Record<Field, number>>;
export type Ranges = Partial<Record<Field, [number, number, boolean]>>;
export type Generation = { preset: string; values: Values };
export type State = { applied: Generation; ranges: Ranges; native: boolean };
export type Saved = { name: string; values: Values };
const preset = (
  temperature: number,
  top_k: number,
  top_p: number,
  min_p: number,
  repeat_penalty: number,
  dry_multiplier: number
) => ({ temperature, top_k, top_p, min_p, repeat_penalty, dry_multiplier });
export const builtins: Record<string, Values> = {
  default: {},
  precise: preset(0.2, 40, 0.9, 0.05, 1.05, 0),
  balanced: preset(0.7, 40, 0.95, 0.05, 1.05, 0),
  creative: preset(1.1, 80, 0.98, 0.02, 1.05, 0),
  agentic: preset(0.5, 40, 0.95, 0.05, 1, 0),
  antiLoop: preset(0.7, 40, 0.95, 0.05, 1.08, 0.8),
  custom: {},
};
export function valid(values: Values, ranges: Ranges) {
  return Object.entries(values).every(([key, value]) => {
    const range = ranges[key as Field];
    return (
      range &&
      Number.isFinite(value) &&
      value >= range[0] &&
      value <= range[1] &&
      (!range[2] || Number.isInteger(value))
    );
  });
}
export const storageKey = 'local-ai.generation-presets.v1';
export function parsePresets(input: string): Saved[] {
  const items: unknown = JSON.parse(input);
  if (!Array.isArray(items) || items.length > 256) throw Error();
  const names = new Set<string>();
  return items.map((item) => {
    if (
      !item ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      item.name.length > 56 ||
      item.name !== item.name.trim() ||
      /[\p{Cc}]/u.test(item.name) ||
      names.has(item.name) ||
      !item.values ||
      typeof item.values !== 'object' ||
      Array.isArray(item.values)
    )
      throw Error();
    names.add(item.name);
    for (const [key, num] of Object.entries(item.values)) {
      if (
        !fields.includes(key as Field) ||
        typeof num !== 'number' ||
        !Number.isFinite(num) ||
        !valid({ [key]: num }, portableRanges)
      )
        throw Error();
    }
    return { name: item.name, values: item.values };
  });
}
// Portable JSON accepts the full range, independent of the current provider.
export const portableRanges: Ranges = {
  temperature: [0, 2, false],
  top_k: [1, 1024, true],
  top_p: [0, 1, false],
  min_p: [0, 1, false],
  repeat_penalty: [0.01, 2, false],
  repeat_last_n: [-1, 1048576, true],
  frequency_penalty: [-2, 2, false],
  presence_penalty: [-2, 2, false],
  dry_multiplier: [0, 10, false],
  dry_base: [1, 10, false],
  dry_allowed_length: [0, 4096, true],
  dry_penalty_last_n: [-1, 1048576, true],
  seed: [0, 2147483647, true],
  max_tokens: [1, 1048576, true],
};
export async function generationRequest(sessionId: string, apply?: Generation) {
  const client = await getAcpClient();
  return (await client.connection.agent.request(
    '_local_ai/generation' as never,
    { sessionId, apply } as never
  )) as unknown as State;
}
