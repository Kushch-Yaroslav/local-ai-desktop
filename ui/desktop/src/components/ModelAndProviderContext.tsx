// Modified for Local AI Desktop: restore profile endpoints without loading weights.
import { synchronizeLocalProfiles } from '../acp/managedLocalProfiles';
import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
} from 'react';
import { toastError, toastSuccess } from '../toasts';
import Model, { getProviderMetadata } from './settings/models/modelInterface';
import type { ProviderMetadata } from '../types/providers';
import { acpChatSessionActions, acpChatSessionStore } from '../acp/chatSessionStore';
import {
  acpReadDefaults,
  acpSaveDefaults,
  acpSetSessionProviderModel,
  type AppliedSessionProviderModel,
} from '../acp/providers';
import { errorMessage } from '../utils/conversionUtils';
import {
  getModelDisplayName,
  getProviderDisplayName,
} from './settings/models/predefinedModelsUtils';
import { defineMessages, useIntl } from '../i18n';
// Modified for Local AI Desktop: wait for fixed Goose Secure profiles to load before selecting them.
import {
  isGooseSecureModelProfileId,
  canonicalGooseSecureModelProfileId,
  GOOSE_SECURE_MODEL_PROVIDER_ID,
  GOOSE_SECURE_UNLOAD_PROFILE_ID,
} from '../secureModelProfiles';

const i18n = defineMessages({
  unknownProviderTitle: {
    id: 'modelAndProviderContext.unknownProviderTitle',
    defaultMessage: 'Provider name lookup',
  },
  unknownProviderMsg: {
    id: 'modelAndProviderContext.unknownProviderMsg',
    defaultMessage: 'Unknown provider in config -- please inspect your config.yaml',
  },
  modelChangedTitle: {
    id: 'modelAndProviderContext.modelChangedTitle',
    defaultMessage: 'Model changed',
  },
  switchModelSuccess: {
    id: 'modelAndProviderContext.switchModelSuccess',
    defaultMessage: 'Successfully switched models -- using {model} from {provider}',
  },
  modelUnloadedTitle: {
    id: 'modelAndProviderContext.modelUnloadedTitle',
    defaultMessage: 'Model unloaded',
  },
  modelUnloadedMsg: {
    id: 'modelAndProviderContext.modelUnloadedMsg',
    defaultMessage: 'VRAM was released. Select a Goose Secure model to load it again.',
  },
  modelChangeFailed: {
    id: 'modelAndProviderContext.modelChangeFailed',
    defaultMessage: '{provider}/{model} failed',
  },
  selectModel: {
    id: 'modelAndProviderContext.selectModel',
    defaultMessage: 'Select Model',
  },
});

interface ModelAndProviderContextType {
  currentModel: string | null;
  currentProvider: string | null;
  changeModel: (sessionId: string | null, model: Model) => Promise<boolean>;
  getCurrentModelAndProvider: () => Promise<{ model: string; provider: string }>;
  getFallbackModelAndProvider: () => Promise<{ model: string; provider: string }>;
  getCurrentModelAndProviderForDisplay: () => Promise<{ model: string; provider: string }>;
  getCurrentModelDisplayName: () => Promise<string>;
  getCurrentProviderDisplayName: () => Promise<string>; // Gets provider display name from subtext
  refreshCurrentModelAndProvider: () => Promise<void>;
}

interface ModelAndProviderProviderProps {
  children: React.ReactNode;
}

const ModelAndProviderContext = createContext<ModelAndProviderContextType | undefined>(undefined);

export { i18n as modelAndProviderMessages };

function patchAcpSessionProviderModel(
  sessionId: string,
  { providerId, modelId }: AppliedSessionProviderModel
) {
  if (!providerId && !modelId) return;

  const currentSession = acpChatSessionStore.getSnapshot(sessionId)?.session;
  if (!currentSession) return;

  acpChatSessionActions.setSessionMetadata(sessionId, {
    ...currentSession,
    provider_name: providerId ?? currentSession.provider_name,
    model_config: modelId
      ? {
          ...(currentSession.model_config ?? { toolshim: false }),
          model_name: modelId,
        }
      : currentSession.model_config,
  });
}

export const ModelAndProviderProvider: React.FC<ModelAndProviderProviderProps> = ({ children }) => {
  const [currentModel, setCurrentModel] = useState<string | null>(null);
  const [currentProvider, setCurrentProvider] = useState<string | null>(null);
  const restoredSecureProfile = useRef<string | null>(null);
  const intl = useIntl();

  const changeModel = useCallback(
    async (sessionId: string | null, model: Model) => {
      const providerName = model.provider;
      const modelName =
        providerName === GOOSE_SECURE_MODEL_PROVIDER_ID
          ? (canonicalGooseSecureModelProfileId(model.name) ?? model.name)
          : model.name;
      let phase = 'agent';

      try {
        if (providerName === GOOSE_SECURE_MODEL_PROVIDER_ID) {
          phase = 'secure-profile';
          await window.electron.gooseSecureProfileSwitch(modelName);
          restoredSecureProfile.current = modelName;
          if (modelName === GOOSE_SECURE_UNLOAD_PROFILE_ID) {
            toastSuccess({
              title: intl.formatMessage(i18n.modelUnloadedTitle),
              msg: intl.formatMessage(i18n.modelUnloadedMsg),
            });
            return true;
          }
        }

        if (sessionId) {
          const applied = await acpSetSessionProviderModel(
            sessionId,
            providerName,
            modelName,
            model.request_params?.thinking_effort ?? null
          );
          patchAcpSessionProviderModel(sessionId, applied);
        }

        // Only update the global config default when there's no session
        // (i.e. changing from settings, not from within an existing chat)
        if (!sessionId) {
          phase = 'config';
          await acpSaveDefaults(providerName, modelName);
        }

        if (!sessionId) {
          setCurrentProvider(providerName);
          setCurrentModel(modelName);
        }

        toastSuccess({
          title: intl.formatMessage(i18n.modelChangedTitle),
          msg: intl.formatMessage(i18n.switchModelSuccess, {
            model: model.alias ?? modelName,
            provider: model.subtext ?? providerName,
          }),
        });
        return true;
      } catch (error) {
        console.error(`Failed to change model at ${phase} step -- ${modelName} ${providerName}`);
        toastError({
          title: intl.formatMessage(i18n.modelChangeFailed, {
            provider: providerName,
            model: modelName,
          }),
          msg: `${error}`,
          traceback: errorMessage(error),
        });
        return false;
      }
    },
    [intl]
  );

  const getFallbackModelAndProvider = useCallback(async () => {
    const provider = window.appConfig.get('GOOSE_DEFAULT_PROVIDER') as string;
    const model = window.appConfig.get('GOOSE_DEFAULT_MODEL') as string;
    if (provider && model) {
      try {
        await acpSaveDefaults(provider, model);
      } catch (error) {
        console.error('[getFallbackModelAndProvider] Failed to write to config', error);
      }
    }
    return { model: model, provider: provider };
  }, []);

  const getCurrentModelAndProvider = useCallback(async () => {
    let model: string | null;
    let provider: string | null;

    try {
      const defaults = await acpReadDefaults();
      model = defaults.modelId;
      provider = defaults.providerId;
    } catch {
      console.error(`Failed to read default model or provider`);
      throw new Error('Failed to read default model or provider');
    }
    if (!model || !provider) {
      return getFallbackModelAndProvider();
    }
    return { model: model, provider: provider };
  }, [getFallbackModelAndProvider]);

  const getCurrentModelAndProviderForDisplay = useCallback(async () => {
    const modelProvider = await getCurrentModelAndProvider();
    const gooseModel = modelProvider.model;
    const gooseProvider = modelProvider.provider;

    // lookup display name
    let metadata: ProviderMetadata;

    try {
      metadata = await getProviderMetadata(String(gooseProvider));
    } catch {
      return { model: gooseModel, provider: gooseProvider };
    }
    const providerDisplayName = metadata.display_name;

    return { model: gooseModel, provider: providerDisplayName };
  }, [getCurrentModelAndProvider]);

  const getCurrentModelDisplayName = useCallback(async () => {
    try {
      const { modelId } = await acpReadDefaults();
      return getModelDisplayName(modelId ?? '');
    } catch {
      return intl.formatMessage(i18n.selectModel);
    }
  }, [intl]);

  const getCurrentProviderDisplayName = useCallback(async () => {
    try {
      const { modelId } = await acpReadDefaults();
      const providerDisplayName = getProviderDisplayName(modelId ?? '');
      if (providerDisplayName) {
        return providerDisplayName;
      }
      // Fall back to regular provider display name lookup
      const { provider } = await getCurrentModelAndProviderForDisplay();
      return provider;
    } catch {
      return '';
    }
  }, [getCurrentModelAndProviderForDisplay]);

  const refreshCurrentModelAndProvider = useCallback(async () => {
    try {
      await synchronizeLocalProfiles().catch((error) =>
        console.warn('Local profiles unavailable; retaining other Goose providers', String(error))
      );
      let { model, provider } = await getCurrentModelAndProvider();
      if (!provider || !model) {
        const profiles = await window.electron.ggufList().catch(() => []);
        const bundled = profiles.find(({ profile, available }) =>
          available && profile.id === 'strata-windows-qwen4-q6' && profile.providerId);
        if (bundled?.profile.providerId) {
          provider = bundled.profile.providerId;
          model = 'local-gguf';
          await acpSaveDefaults(provider, model);
        }
      }


      // Host-side llama-server returns to its fixed default when the VM stops.
      // Restore only a persisted, fixed Goose Secure profile through the existing
      // authenticated inference-only IPC. The unload action intentionally stays
      // unloaded and arbitrary provider/model values never reach this bridge.
      if (provider === GOOSE_SECURE_MODEL_PROVIDER_ID) {
        if (model === GOOSE_SECURE_UNLOAD_PROFILE_ID) {
          restoredSecureProfile.current = model;
        } else if (isGooseSecureModelProfileId(model)) {
          const canonicalModel = canonicalGooseSecureModelProfileId(model) ?? model;
          if (canonicalModel !== model) {
            await acpSaveDefaults(provider, canonicalModel);
            model = canonicalModel;
          }
          if (restoredSecureProfile.current !== canonicalModel) {
            restoredSecureProfile.current = canonicalModel;
            try {
              await window.electron.gooseSecureProfileSwitch(canonicalModel);
            } catch (error) {
              restoredSecureProfile.current = null;
              toastError({
                title: intl.formatMessage(i18n.modelChangeFailed, {
                  provider,
                  model,
                }),
                msg: `${error}`,
                traceback: errorMessage(error),
              });
              throw error;
            }
          }
        }
      } else {
        restoredSecureProfile.current = null;
      }

      setCurrentModel(model);
      setCurrentProvider(provider);
    } catch (_error) {
      console.error('Failed to refresh current model and provider:', _error);
    }
  }, [getCurrentModelAndProvider, intl]);

  // Load initial model and provider on mount
  useEffect(() => {
    refreshCurrentModelAndProvider();
  }, [refreshCurrentModelAndProvider]);

  const contextValue = useMemo(
    () => ({
      currentModel,
      currentProvider,
      changeModel,
      getCurrentModelAndProvider,
      getFallbackModelAndProvider,
      getCurrentModelAndProviderForDisplay,
      getCurrentModelDisplayName,
      getCurrentProviderDisplayName,
      refreshCurrentModelAndProvider,
    }),
    [
      currentModel,
      currentProvider,
      changeModel,
      getCurrentModelAndProvider,
      getFallbackModelAndProvider,
      getCurrentModelAndProviderForDisplay,
      getCurrentModelDisplayName,
      getCurrentProviderDisplayName,
      refreshCurrentModelAndProvider,
    ]
  );

  return (
    <ModelAndProviderContext.Provider value={contextValue}>
      {children}
    </ModelAndProviderContext.Provider>
  );
};

export const useModelAndProvider = () => {
  const context = useContext(ModelAndProviderContext);
  if (context === undefined) {
    throw new Error('useModelAndProvider must be used within a ModelAndProviderProvider');
  }
  return context;
};
