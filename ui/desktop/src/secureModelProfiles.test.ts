import { describe, expect, it } from 'vitest';
import {
  GOOSE_SECURE_MODEL_LABELS,
  GOOSE_SECURE_MODEL_PROFILE_IDS,
  isGooseSecureModelProfileId,
} from './secureModelProfiles';

describe('fixed Goose Secure model profiles', () => {
  it('contains the default, paired fixed vision profiles, and the unload action', () => {
    expect(GOOSE_SECURE_MODEL_PROFILE_IDS).toEqual([
      'qwen3.8-27b-q4_K_M',
      'qwen3.6-35b-a3b-uncensored-64k-vision',
      'qwen3.6-35b-a3b-uncensored-144k-no-vision',
      'qwen3.8-27b-q5_k_m-uncensored-80k-vision',
      'qwen3.8-27b-q5_k_m-uncensored-108k-no-vision',
      'qwen3.8-27b-q4_k_m-uncensored-185k-no-vision',
      'inkling-2-mini-uncensored-ad-q4_k-110k-q8',
      'inkling-2-mini-uncensored-ad-q4_k-55k-q8',
      'inkling-2-mini-uncensored-ad-q4_k-115k-q8',
      'goose-secure-unload-model',
    ]);
    expect(GOOSE_SECURE_MODEL_LABELS[GOOSE_SECURE_MODEL_PROFILE_IDS[0]]).toContain('Default');
    expect(GOOSE_SECURE_MODEL_LABELS[GOOSE_SECURE_MODEL_PROFILE_IDS[1]]).toContain('64K');
    expect(GOOSE_SECURE_MODEL_LABELS[GOOSE_SECURE_MODEL_PROFILE_IDS[2]]).toContain('144K');
    expect(GOOSE_SECURE_MODEL_LABELS[GOOSE_SECURE_MODEL_PROFILE_IDS[3]]).toContain('80K');
    expect(GOOSE_SECURE_MODEL_LABELS[GOOSE_SECURE_MODEL_PROFILE_IDS[4]]).toContain('108K');
    expect(GOOSE_SECURE_MODEL_LABELS[GOOSE_SECURE_MODEL_PROFILE_IDS[5]]).toContain('185K');
    expect(GOOSE_SECURE_MODEL_LABELS[GOOSE_SECURE_MODEL_PROFILE_IDS[6]]).toContain('Inkling');
    expect(GOOSE_SECURE_MODEL_LABELS[GOOSE_SECURE_MODEL_PROFILE_IDS[9]]).toContain('Выгрузить');
  });

  it('rejects file paths and unknown IDs at the renderer boundary', () => {
    expect(isGooseSecureModelProfileId(GOOSE_SECURE_MODEL_PROFILE_IDS[1])).toBe(true);
    expect(isGooseSecureModelProfileId('/tmp/model.gguf')).toBe(false);
    expect(isGooseSecureModelProfileId('../arbitrary')).toBe(false);
    expect(isGooseSecureModelProfileId(null)).toBe(false);
  });
});
