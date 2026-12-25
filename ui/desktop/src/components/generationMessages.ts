// Local AI Desktop
import { defineMessages } from '../i18n';
export const generationMessages = defineMessages({
  native: {
    id: 'generation.native',
    defaultMessage: 'Native Model Mode',
  },
  description: {
    id: 'generation.description',
    defaultMessage:
      'Omits the app persona and extra environment information from the model context. Applies only to new sessions.',
  },
  title: {
    id: 'generation.title',
    defaultMessage: 'Generation Settings',
  },
  preset: {
    id: 'generation.preset',
    defaultMessage: 'Preset',
  },
  default: {
    id: 'generation.default',
    defaultMessage: 'Model Default',
  },
  precise: {
    id: 'generation.precise',
    defaultMessage: 'Precise',
  },
  balanced: {
    id: 'generation.balanced',
    defaultMessage: 'Balanced',
  },
  creative: {
    id: 'generation.creative',
    defaultMessage: 'Creative',
  },
  agentic: {
    id: 'generation.agentic',
    defaultMessage: 'Agentic',
  },
  antiLoop: {
    id: 'generation.antiLoop',
    defaultMessage: 'Anti-loop',
  },
  custom: {
    id: 'generation.custom',
    defaultMessage: 'Custom',
  },
  advanced: {
    id: 'generation.advanced',
    defaultMessage: 'Advanced Settings',
  },
  presets: {
    id: 'generation.presets',
    defaultMessage: 'My presets',
  },
  name: {
    id: 'generation.name',
    defaultMessage: 'Preset name',
  },
  save: {
    id: 'generation.save',
    defaultMessage: 'Save',
  },
  update: {
    id: 'generation.update',
    defaultMessage: 'Update',
  },
  duplicate: {
    id: 'generation.duplicate',
    defaultMessage: 'Duplicate',
  },
  remove: {
    id: 'generation.remove',
    defaultMessage: 'Delete',
  },
  importJson: {
    id: 'generation.importJson',
    defaultMessage: 'Import JSON',
  },
  exportJson: {
    id: 'generation.exportJson',
    defaultMessage: 'Export JSON',
  },
  reset: {
    id: 'generation.reset',
    defaultMessage: 'Reset',
  },
  apply: {
    id: 'generation.apply',
    defaultMessage: 'Apply',
  },
  applied: {
    id: 'generation.applied',
    defaultMessage: 'Applied',
  },
  unsupported: {
    id: 'generation.unsupported',
    defaultMessage: 'Unsupported by this provider',
  },
  hint: {
    id: 'generation.hint',
    defaultMessage: 'Only supported controls are shown. Blank fields use model defaults.',
  },
  failure: {
    id: 'generation.failure',
    defaultMessage: 'Could not load or save settings.',
  },
  invalid: {
    id: 'generation.invalid',
    defaultMessage: 'Check the values and use a unique preset name.',
  },
  saved: {
    id: 'generation.saved',
    defaultMessage: 'Generation settings saved. They will apply to the next request.',
  },
  busy: {
    id: 'generation.busy',
    defaultMessage:
      'Generation settings saved. Current generation is unchanged. New settings apply to the next request.',
  },
  label_temperature: {
    id: 'generation.label_temperature',
    defaultMessage: 'Temperature',
  },
  label_top_k: {
    id: 'generation.label_top_k',
    defaultMessage: 'Top K',
  },
  label_top_p: {
    id: 'generation.label_top_p',
    defaultMessage: 'Top P',
  },
  label_min_p: {
    id: 'generation.label_min_p',
    defaultMessage: 'Min P',
  },
  label_repeat_penalty: {
    id: 'generation.label_repeat_penalty',
    defaultMessage: 'Repeat Penalty',
  },
  label_repeat_last_n: {
    id: 'generation.label_repeat_last_n',
    defaultMessage: 'Repeat Last N',
  },
  label_frequency_penalty: {
    id: 'generation.label_frequency_penalty',
    defaultMessage: 'Frequency Penalty',
  },
  label_presence_penalty: {
    id: 'generation.label_presence_penalty',
    defaultMessage: 'Presence Penalty',
  },
  label_dry_multiplier: {
    id: 'generation.label_dry_multiplier',
    defaultMessage: 'DRY Multiplier',
  },
  label_dry_base: {
    id: 'generation.label_dry_base',
    defaultMessage: 'DRY Base',
  },
  label_dry_allowed_length: {
    id: 'generation.label_dry_allowed_length',
    defaultMessage: 'DRY Allowed Length',
  },
  label_dry_penalty_last_n: {
    id: 'generation.label_dry_penalty_last_n',
    defaultMessage: 'DRY Penalty Last N',
  },
  label_seed: {
    id: 'generation.label_seed',
    defaultMessage: 'Seed',
  },
  label_max_tokens: {
    id: 'generation.label_max_tokens',
    defaultMessage: 'Max Output Tokens',
  },
  temperature: {
    id: 'generation.temperature',
    defaultMessage: 'Higher values increase randomness.',
  },
  top_k: {
    id: 'generation.top_k',
    defaultMessage: 'Keep the K most likely tokens.',
  },
  top_p: {
    id: 'generation.top_p',
    defaultMessage: 'Keep tokens up to this cumulative probability.',
  },
  min_p: {
    id: 'generation.min_p',
    defaultMessage: 'Discard tokens below this fraction of the highest probability.',
  },
  repeat_penalty: {
    id: 'generation.repeat_penalty',
    defaultMessage: 'Values above 1 discourage repeats.',
  },
  repeat_last_n: {
    id: 'generation.repeat_last_n',
    defaultMessage: 'Number of recent tokens checked for repetition.',
  },
  frequency_penalty: {
    id: 'generation.frequency_penalty',
    defaultMessage: 'Penalize tokens more each time they appear.',
  },
  presence_penalty: {
    id: 'generation.presence_penalty',
    defaultMessage: 'Penalize tokens already used at least once.',
  },
  dry_multiplier: {
    id: 'generation.dry_multiplier',
    defaultMessage: 'Strength of repeated sequence suppression. Zero disables DRY.',
  },
  dry_base: {
    id: 'generation.dry_base',
    defaultMessage: 'Higher bases penalize long repeats more sharply.',
  },
  dry_allowed_length: {
    id: 'generation.dry_allowed_length',
    defaultMessage: 'How many tokens may repeat without a penalty.',
  },
  dry_penalty_last_n: {
    id: 'generation.dry_penalty_last_n',
    defaultMessage: 'Recent tokens checked for repeated sequences.',
  },
  seed: {
    id: 'generation.seed',
    defaultMessage: 'Initialize randomness for repeatable sampling.',
  },
  max_tokens: {
    id: 'generation.max_tokens',
    defaultMessage: 'Limit the response to the available context.',
  },
});
