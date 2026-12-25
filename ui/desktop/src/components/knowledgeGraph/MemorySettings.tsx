// Local AI Desktop. Settings belong to the shared graph, independent of the chat model.
import { useState } from 'react';
import { useIntl } from '../../i18n';
import { Button } from '../ui/button';
import { messages as m } from './messages';

export type Config = {
  enabled: boolean;
  external?: boolean;
  model: string;
  revision: string;
  port: number;
  budget: number;
  batch: number;
  depth: number;
  consolidate: boolean;
};
export type Memory = {
  config: Config;
  available?: boolean;
  managed?: boolean;
  indexed: number;
  dimension?: number;
  error?: string;
  cursor: number;
  consolidated: number;
};
export function MemorySettings({
  memory,
  count,
  pending,
  onSave,
  onClose,
}: {
  memory: Memory;
  count: number;
  pending: boolean;
  onSave: (config: Config, reset: boolean) => void;
  onClose: () => void;
}) {
  const { formatMessage: t } = useIntl();
  const [config, set] = useState(memory.config);
  const [managed, setManaged] = useState(!!memory.managed);
  const [reset, rebuild] = useState(false);
  return (
    <form
      className="kg-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(
          managed
            ? {
                ...config,
                external: false,
                model: 'Qwen3-Embedding-0.6B',
                revision: 'Q8_0-v1',
                port: 18947,
              }
            : memory.available
              ? { ...config, external: true }
              : config,
          reset
        );
      }}
    >
      <h3>{t(m.memory)}</h3>
      <small>
        {t(m.indexed)} · {memory.indexed} / {count}{' '}
        {memory.dimension && ' · ' + memory.dimension + 'D'}
      </small>
      {memory.error && (
        <small role="alert">{t(memory.error === 'startup' ? m.startupError : m.offline)}</small>
      )}
      <label>
        <input
          type="checkbox"
          checked={config.enabled}
          onChange={(e) => set({ ...config, enabled: e.target.checked })}
        />
        {t(m.embedding)}
      </label>
      <small>{t(managed ? m.autostart : m.server)}</small>
      {config.enabled && (
        <>
          {memory.available && (
            <label>
              <input
                type="checkbox"
                checked={!managed}
                onChange={(e) => setManaged(!e.target.checked)}
              />
              {t(m.external)}
            </label>
          )}
          {!managed && (
            <>
              {(['model', 'revision'] as const).map((key) => (
                <label key={key}>
                  {t(m[key])}
                  <input
                    required
                    maxLength={160}
                    value={config[key]}
                    onChange={(e) => set({ ...config, [key]: e.target.value })}
                  />
                </label>
              ))}
              <label>
                http://127.0.0.1 · /v1/embeddings
                <input
                  type="number"
                  required
                  min={1}
                  max={65535}
                  value={config.port}
                  onChange={(e) => set({ ...config, port: Number(e.target.value) })}
                />
              </label>
            </>
          )}
          <label>
            <input type="checkbox" checked={reset} onChange={(e) => rebuild(e.target.checked)} />
            {t(m.reindex)}
          </label>
        </>
      )}
      {(['batch', 'budget', 'depth'] as const).map((key) => (
        <label key={key}>
          {t(m[key])}
          <input
            type="number"
            required
            min={{ batch: 1, budget: 600, depth: 0 }[key]}
            max={{ batch: 8, budget: 8000, depth: 2 }[key]}
            value={config[key]}
            onChange={(e) => set({ ...config, [key]: Number(e.target.value) })}
          />
        </label>
      ))}
      <label>
        <input
          type="checkbox"
          checked={config.consolidate}
          onChange={(e) => set({ ...config, consolidate: e.target.checked })}
        />
        {t(m.consolidate)}
      </label>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>
          {t(m.cancel)}
        </Button>
        <Button disabled={pending} type="submit">
          {t(m.save)}
        </Button>
      </div>
    </form>
  );
}
