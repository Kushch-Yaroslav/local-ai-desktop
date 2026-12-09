// Local AI Desktop: persisted GGUF profiles may reference a different provider store.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerLocalProfile } from './managedLocalProfiles';
import { acpCreateCustomProviderFromRequest, acpUpdateCustomProviderFromRequest } from './providers';
import type { GgufProfile } from '../ggufTypes';
vi.mock('./providers', () => ({ acpCreateCustomProviderFromRequest: vi.fn(), acpUpdateCustomProviderFromRequest: vi.fn(), acpDeleteCustomProvider: vi.fn() }));
vi.mock('./local-inference', () => ({ getModelSettings: vi.fn(), updateModelSettings: vi.fn() }));
const profile = { id: 'fixture-id', name: 'fixture', backend: 'external', model: '/fixture/model.gguf', providerId: 'custom_fixture', context: 12345, gpuLayers: 23 } as GgufProfile;
beforeEach(() => {
  vi.resetAllMocks();
  window.electron = { ...window.electron,
    ggufPrepare: vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:12345/v1', key: 'synthetic' }),
    ggufCapabilities: vi.fn().mockResolvedValue({ thinking: false, vision: false }),
    ggufSave: vi.fn().mockImplementation(async value => value),
  };
  vi.mocked(acpCreateCustomProviderFromRequest).mockResolvedValue({ provider_name: 'custom_repaired' });
});
describe('GGUF provider registration', () => {
  it('recreates only an explicitly missing custom provider without changing model settings', async () => {
    vi.mocked(acpUpdateCustomProviderFromRequest).mockRejectedValue({ code: -32602, data: 'Unknown provider: custom_fixture' });
    expect(await registerLocalProfile(profile)).toEqual({ ...profile, providerId: 'custom_repaired' });
    expect(acpCreateCustomProviderFromRequest).toHaveBeenCalledTimes(1);
    expect(window.electron.ggufSave).toHaveBeenCalledWith({ ...profile, providerId: 'custom_repaired' });
  });
  it('keeps an existing provider and profile intact', async () => {
    expect(await registerLocalProfile(profile)).toEqual(profile);
    expect(acpCreateCustomProviderFromRequest).not.toHaveBeenCalled();
    expect(window.electron.ggufSave).not.toHaveBeenCalled();
  });
  it.each([
    { code: -32602, data: 'Invalid header name: synthetic' },
    { code: -32602, data: 'Unknown provider: custom_other' },
    { code: -32603, data: 'Unknown provider: custom_fixture' },
    { code: 401, data: 'Unauthorized' },
    new Error('Disconnected'),
  ])('does not hide validation, auth or connection errors: %j', async error => {
    vi.mocked(acpUpdateCustomProviderFromRequest).mockRejectedValue(error);
    await expect(registerLocalProfile(profile)).rejects.toEqual(error);
    expect(acpCreateCustomProviderFromRequest).not.toHaveBeenCalled();
    expect(window.electron.ggufSave).not.toHaveBeenCalled();
  });
});
