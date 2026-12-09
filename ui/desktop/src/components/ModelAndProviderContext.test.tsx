import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { IntlTestWrapper } from '../i18n/test-utils';
import {
  GOOSE_SECURE_MODEL_PROVIDER_ID,
  GOOSE_SECURE_UNLOAD_PROFILE_ID,
} from '../secureModelProfiles';
import { ModelAndProviderProvider, useModelAndProvider } from './ModelAndProviderContext';

const mocks = vi.hoisted(() => ({
  defaults: {
    providerId: 'local-llama-secure',
    modelId: 'qwen3.8-27b-q5_k_m-uncensored-80k-vision',
  },
  profileSwitch: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('../acp/managedLocalProfiles', () => ({
  synchronizeLocalProfiles: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../acp/providers', () => ({
  acpReadDefaults: vi.fn(async () => mocks.defaults),
  acpSaveDefaults: vi.fn().mockResolvedValue(undefined),
  acpSetSessionProviderModel: vi.fn().mockResolvedValue({}),
}));

vi.mock('../toasts', () => ({
  toastError: mocks.toastError,
  toastSuccess: mocks.toastSuccess,
}));

function CurrentSelection() {
  const { currentProvider, currentModel } = useModelAndProvider();
  return <div>{`${currentProvider ?? ''}:${currentModel ?? ''}`}</div>;
}

function renderProvider() {
  return render(
    <ModelAndProviderProvider>
      <CurrentSelection />
    </ModelAndProviderProvider>,
    { wrapper: IntlTestWrapper }
  );
}

describe('persisted Goose Secure model selection', () => {
  beforeEach(() => {
    mocks.defaults = {
      providerId: GOOSE_SECURE_MODEL_PROVIDER_ID,
      modelId: 'qwen3.8-27b-q5_k_m-uncensored-80k-vision',
    };
    mocks.profileSwitch.mockReset().mockResolvedValue({
      profile: mocks.defaults.modelId,
      status: 'ready',
      changed: true,
    });
    mocks.toastError.mockReset();
    mocks.toastSuccess.mockReset();
    Object.assign(window.electron, {
      gooseSecureProfileSwitch: mocks.profileSwitch,
    });
  });

  it('restores the saved fixed profile on app startup before publishing it as active', async () => {
    renderProvider();

    await waitFor(() => expect(mocks.profileSwitch).toHaveBeenCalledWith(mocks.defaults.modelId));
    expect(
      await screen.findByText(`${GOOSE_SECURE_MODEL_PROVIDER_ID}:${mocks.defaults.modelId}`)
    ).toBeInTheDocument();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('does not reload the model when the saved choice is the unload action', async () => {
    mocks.defaults.modelId = GOOSE_SECURE_UNLOAD_PROFILE_ID;
    renderProvider();

    await waitFor(() =>
      expect(
        screen.getByText(`${GOOSE_SECURE_MODEL_PROVIDER_ID}:${GOOSE_SECURE_UNLOAD_PROFILE_ID}`)
      ).toBeInTheDocument()
    );
    expect(mocks.profileSwitch).not.toHaveBeenCalled();
  });

  it('keeps the UI from silently claiming restoration when the secure bridge fails', async () => {
    mocks.profileSwitch.mockRejectedValueOnce(new Error('runtime unavailable'));
    renderProvider();

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledOnce());
    expect(
      screen.queryByText(`${GOOSE_SECURE_MODEL_PROVIDER_ID}:${mocks.defaults.modelId}`)
    ).toBeNull();
  });
});
