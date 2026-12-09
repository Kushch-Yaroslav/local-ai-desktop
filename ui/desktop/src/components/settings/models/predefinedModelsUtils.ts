import Model from './modelInterface';
// Modified for Local AI Desktop: human-readable labels for fixed Goose Secure profiles.
import { GOOSE_SECURE_MODEL_LABELS } from '../../../secureModelProfiles';

// Helper functions for predefined models - shared across components
export function getPredefinedModelsFromEnv(): Model[] {
  try {
    const envModels = window.appConfig.get('GOOSE_PREDEFINED_MODELS'); // process.env.GOOSE_PREDEFINED_MODELS
    if (envModels && typeof envModels === 'string') {
      return JSON.parse(envModels) as Model[];
    }
  } catch (error) {
    console.warn('Failed to parse GOOSE_PREDEFINED_MODELS environment variable:', error);
  }
  return [];
}

export function shouldShowPredefinedModels(): boolean {
  return getPredefinedModelsFromEnv().length > 0;
}

export function getModelDisplayName(modelName: string): string {
  if (Object.prototype.hasOwnProperty.call(GOOSE_SECURE_MODEL_LABELS, modelName)) {
    return GOOSE_SECURE_MODEL_LABELS[modelName as keyof typeof GOOSE_SECURE_MODEL_LABELS];
  }
  const predefinedModels = getPredefinedModelsFromEnv();
  const matchingModel = predefinedModels.find((model) => model.name === modelName);
  return matchingModel?.alias || modelName;
}

export function getProviderDisplayName(modelName: string): string {
  const predefinedModels = getPredefinedModelsFromEnv();
  const matchingModel = predefinedModels.find((model) => model.name === modelName);
  return matchingModel?.subtext || '';
}
