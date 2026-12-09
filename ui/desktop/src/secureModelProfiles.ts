// Modified for Local AI Desktop: fixed Goose Secure profiles and compatibility aliases.
// These IDs are safe to send to the guest's
// loopback-only profile bridge; no filesystem path or llama.cpp argument is
// accepted from the renderer.
export const GOOSE_SECURE_MODEL_PROVIDER_ID = 'local-llama-secure';
export const GOOSE_SECURE_UNLOAD_PROFILE_ID = 'goose-secure-unload-model';

export const GOOSE_SECURE_MODEL_PROFILE_IDS = [
  'qwen3.8-27b-q4_K_M',
  'qwen3.6-35b-a3b-uncensored-64k-vision',
  'qwen3.6-35b-a3b-uncensored-144k-no-vision',
  'qwen3.8-27b-q5_k_m-uncensored-80k-vision',
  'qwen3.8-27b-q5_k_m-uncensored-108k-no-vision',
  'qwen3.8-27b-q4_k_m-uncensored-185k-no-vision',
  'inkling-2-mini-uncensored-ad-q4_k-110k-q8',
  'inkling-2-mini-uncensored-ad-q4_k-55k-q8',
  'inkling-2-mini-uncensored-ad-q4_k-115k-q8',
  GOOSE_SECURE_UNLOAD_PROFILE_ID,
] as const;

export const GOOSE_SECURE_MODEL_LABELS: Record<
  (typeof GOOSE_SECURE_MODEL_PROFILE_IDS)[number],
  string
> = {
  'qwen3.8-27b-q4_K_M': 'Qwen3.8 27B — Default',
  'qwen3.6-35b-a3b-uncensored-64k-vision': 'Qwen3.6 35B A3B Uncensored · 64K · Vision',
  'qwen3.6-35b-a3b-uncensored-144k-no-vision': 'Qwen3.6 35B A3B Uncensored · 144K · Vision Off',
  'qwen3.8-27b-q5_k_m-uncensored-80k-vision': 'Qwen3.8 27B Uncensored · 80K · Vision',
  'qwen3.8-27b-q5_k_m-uncensored-108k-no-vision':
    'Qwen3.8 27B Uncensored Q5_K_M · 108K · Vision Off',
  'qwen3.8-27b-q4_k_m-uncensored-185k-no-vision':
    'Qwen3.8 27B Uncensored Q4_K_M · 185K · Vision Off',
  'inkling-2-mini-uncensored-ad-q4_k-110k-q8':
    'Inkling 2 Mini Uncensored AD Q4_K · 110K · Q8_0 KV · Thinking High',
  'inkling-2-mini-uncensored-ad-q4_k-55k-q8':
    'Inkling 2 Mini Uncensored AD Q4_K · 110K · Q8_0 KV · Thinking High',
  'inkling-2-mini-uncensored-ad-q4_k-115k-q8':
    'Inkling 2 Mini Uncensored AD Q4_K · 110K · Q8_0 KV · Thinking High',
  [GOOSE_SECURE_UNLOAD_PROFILE_ID]: 'Выгрузить модель · освободить VRAM',
};

export type GooseSecureModelProfileId = (typeof GOOSE_SECURE_MODEL_PROFILE_IDS)[number];

const GOOSE_SECURE_PROFILE_ALIASES: Partial<
  Record<GooseSecureModelProfileId, GooseSecureModelProfileId>
> = {
  'inkling-2-mini-uncensored-ad-q4_k-55k-q8': 'inkling-2-mini-uncensored-ad-q4_k-110k-q8',
  'inkling-2-mini-uncensored-ad-q4_k-115k-q8': 'inkling-2-mini-uncensored-ad-q4_k-110k-q8',
};

export function isGooseSecureModelProfileId(value: unknown): value is GooseSecureModelProfileId {
  return (
    typeof value === 'string' &&
    (GOOSE_SECURE_MODEL_PROFILE_IDS as readonly string[]).includes(value)
  );
}

export function canonicalGooseSecureModelProfileId(
  value: unknown
): GooseSecureModelProfileId | null {
  if (!isGooseSecureModelProfileId(value)) return null;
  return GOOSE_SECURE_PROFILE_ALIASES[value] ?? value;
}

export function isLegacyGooseSecureModelProfileId(value: string): boolean {
  return (
    value === 'inkling-2-mini-uncensored-ad-q4_k-55k-q8' ||
    value === 'inkling-2-mini-uncensored-ad-q4_k-115k-q8'
  );
}
