// Local AI Desktop: session-scoped generation controls.
import { useEffect, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { useIntl } from '../i18n';
import { generationMessages as m } from './generationMessages';
import {
  builtins,
  fields,
  parsePresets,
  valid,
  storageKey,
  generationRequest,
  portableRanges,
  type Field,
  type Generation,
  type State,
  type Saved,
} from './generation';

const input =
  'rounded-md border border-border-primary bg-background-primary px-2 py-1.5 text-xs min-w-0';
const button =
  'rounded-md bg-background-secondary hover:bg-background-tertiary px-2 py-1.5 disabled:opacity-50';

export function GenerationSettings({
  sessionId,
  running,
  initial,
  onApply,
}: (
  | { sessionId: string; running: boolean; initial?: never; onApply?: never }
  | { sessionId: null; running?: never; initial?: Generation; onApply: (settings: Generation) => void }
)) {
  const intl = useIntl();
  const t = (k: keyof typeof m) => intl.formatMessage(m[k]);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<State>();
  const [draft, setDraft] = useState<Generation>({ preset: 'default', values: {} });
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [saved, setSaved] = useState<Saved[]>([]);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open || state) return;
    let live = true;
    setFailed(false);
    try {
      setSaved(parsePresets(localStorage.getItem(storageKey) ?? '[]'));
    } catch {
      setError(intl.formatMessage(m.invalid));
    }
    const settings = sessionId
      ? generationRequest(sessionId)
      : Promise.resolve({
          applied: initial ?? { preset: 'default', values: {} },
          ranges: portableRanges,
          native: false,
        });
    void settings
      .then((result) => {
        if (!live) return;
        setState(result);
        setDraft(result.applied);
        setName(result.applied.preset.startsWith('user:') ? result.applied.preset.slice(5) : '');
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [open, sessionId, initial, intl, state]);
  const ranges = state?.ranges ?? {};
  const available = fields.filter((key) => ranges[key]);
  const label = (key: string) =>
    key.startsWith('user:')
      ? key.slice(5)
      : t((Object.hasOwn(builtins, key) ? key : 'custom') as keyof typeof m);
  const keys = [...Object.keys(builtins), ...saved.map((p) => 'user:' + p.name)];
  if (!keys.includes(draft.preset)) keys.push(draft.preset);
  const select = (key: string) => {
    const selected = saved.find((p) => 'user:' + p.name === key);
    setName(selected?.name ?? '');
    setError('');
    setDraft({
      preset: key,
      values: { ...(selected?.values ?? builtins[key] ?? state?.applied.values) },
    });
  };
  const allowed = Object.fromEntries(
    Object.entries(draft.values).filter(([k]) => ranges[k as Field])
  );
  const ignored = Object.keys(draft.values).filter((k) => !ranges[k as Field]);
  const ok = valid(allowed, ranges) && (!ignored.length || Object.keys(allowed).length > 0);
  const noSampling = !fields.slice(0, 5).some((k) => ranges[k]);
  const edited = (key: Field, value: string) => {
    const values = { ...draft.values };
    if (value === '') delete values[key];
    else values[key] = Number(value);
    setDraft({ preset: 'custom', values });
    setError('');
  };
  const controls = (keys: readonly Field[]) =>
    keys.map((key) => {
      const range = ranges[key];
      if (!range) return null;
      const [min, max, integer] = range;
      const v = draft.values[key];
      const bad = v !== undefined && !valid({ [key]: v }, ranges);
      const title = t(key) + ' · ' + min + ' … ' + max;
      return (
        <label
          key={key}
          title={title}
          className="grid grid-cols-[minmax(0,1fr)_6rem] items-center gap-1 py-1"
        >
          <span className="break-words">{t(('label_' + key) as keyof typeof m)}</span>
          <input
            className={input}
            type="number"
            aria-label={t(('label_' + key) as keyof typeof m)}
            min={min}
            max={max}
            step={integer ? 1 : 'any'}
            aria-invalid={bad}
            placeholder="—"
            value={v ?? ''}
            onChange={(e) => edited(key, e.target.value)}
          />
          {bad && (
            <span role="alert" className="col-span-2 text-status-error">
              {min} … {max}
              {integer ? ' · ℤ' : ''}
            </span>
          )}
        </label>
      );
    });
  const saveList = (list: Saved[]) => {
    const checked = parsePresets(JSON.stringify(list));
    localStorage.setItem(storageKey, JSON.stringify(checked));
    setSaved(checked);
    setError('');
  };
  const store = (duplicate: boolean) => {
    try {
      let id = name.trim();
      const list = parsePresets(localStorage.getItem(storageKey) ?? '[]');
      if (duplicate && (!id || list.some((p) => p.name === id))) {
        const base = (id || label(draft.preset)).slice(0, 48);
        let n = 2;
        while (list.some((p) => p.name === base + ' (' + n + ')')) n++;
        id = base + ' (' + n + ')';
      }
      saveList([...list.filter((p) => p.name !== id), { name: id, values: draft.values }]);
      setDraft({ ...draft, preset: 'user:' + id });
      setName(id);
    } catch {
      setError(t('invalid'));
    }
  };
  const remove = () => {
    try {
      saveList(
        parsePresets(localStorage.getItem(storageKey) ?? '[]').filter((p) => p.name !== name.trim())
      );
      setDraft({ ...draft, preset: 'custom' });
      setName('');
    } catch {
      setError(t('invalid'));
    }
  };
  const apply = async () => {
    setPending(true);
    setError('');
    try {
      const settings = { preset: draft.preset, values: allowed };
      if (sessionId !== null) {
        const result = await generationRequest(sessionId, settings);
        setState(result);
        setDraft(result.applied);
      } else {
        onApply(settings);
        setState((previous) => previous && { ...previous, applied: settings });
        setDraft(settings);
      }
      toast.success(t(running ? 'busy' : 'saved'));
    } catch {
      setError(t('failure'));
    } finally {
      setPending(false);
    }
  };
  const exportList = () => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(saved, null, 2)], { type: 'application/json' })
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'generation-presets.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const exists = saved.some((p) => p.name === name.trim());
  return (
    <details
      className="my-2 border-y border-border-primary py-2 text-xs"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">{t('title')}</summary>
      {open &&
        (failed ? (
          <p role="alert">{t('failure')}</p>
        ) : !state ? (
          '…'
        ) : (
          <fieldset disabled={pending} className="mt-2 min-w-0 space-y-2">
            <p className="text-text-secondary break-words">
              {t('applied')} · {label(state.applied.preset)}
              {state.native ? ' · ' + t('native') : ''}
            </p>
            {available.length === 0 ? (
              <p>{t('unsupported')}</p>
            ) : (
              <>
                <select
                  className={input + ' w-full'}
                  aria-label={t('preset')}
                  value={draft.preset}
                  onChange={(e) => select(e.target.value)}
                >
                  {keys.map((key) => (
                    <option
                      key={key}
                      value={key}
                      disabled={
                        noSampling && !!builtins[key] && Object.keys(builtins[key]).length > 0
                      }
                    >
                      {label(key)}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-text-secondary">{t('hint')}</p>
                {ignored.length > 0 && (
                  <p role="status" className="break-words text-text-secondary">
                    {t('unsupported')} ·{' '}
                    {ignored.map((k) => t(('label_' + k) as keyof typeof m)).join(', ')}
                  </p>
                )}
                {controls(fields.slice(0, 5))}
                {fields.slice(5).some((k) => ranges[k]) && (
                  <details>
                    <summary className="cursor-pointer">{t('advanced')}</summary>
                    {controls(fields.slice(5))}
                  </details>
                )}
                <details>
                  <summary className="cursor-pointer">{t('presets')}</summary>
                  <input
                    type="text"
                    maxLength={56}
                    className={input + ' w-full my-2'}
                    placeholder={t('name')}
                    aria-label={t('name')}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      className={button}
                      disabled={!ok || !name.trim()}
                      onClick={() => store(false)}
                    >
                      {t(exists ? 'update' : 'save')}
                    </button>
                    <button
                      type="button"
                      className={button}
                      disabled={!ok}
                      onClick={() => store(true)}
                    >
                      {t('duplicate')}
                    </button>
                    <button type="button" className={button} disabled={!exists} onClick={remove}>
                      {t('remove')}
                    </button>
                    <button type="button" className={button} onClick={() => file.current?.click()}>
                      {t('importJson')}
                    </button>
                    <button
                      type="button"
                      className={button}
                      disabled={!saved.length}
                      onClick={exportList}
                    >
                      {t('exportJson')}
                    </button>
                    <input
                      hidden
                      ref={file}
                      type="file"
                      accept=".json,application/json"
                      onChange={async (e) => {
                        const item = e.target.files?.[0];
                        e.target.value = '';
                        if (!item) return;
                        try {
                          if (item.size > 1024 * 1024) throw Error();
                          const incoming = parsePresets(await item.text());
                          saveList([
                            ...parsePresets(localStorage.getItem(storageKey) ?? '[]'),
                            ...incoming,
                          ]);
                        } catch {
                          setError(t('invalid'));
                        }
                      }}
                    />
                  </div>
                </details>
                <div className="flex gap-2">
                  <button type="button" className={button} onClick={() => select('default')}>
                    {t('reset')}
                  </button>
                  <button
                    type="button"
                    disabled={!ok || pending}
                    className={button + ' flex-1 font-medium'}
                    onClick={() => void apply()}
                  >
                    {t('apply')}
                  </button>
                </div>
              </>
            )}
            {error && (
              <p role="alert" className="text-status-error">
                {error}
              </p>
            )}
          </fieldset>
        ))}
    </details>
  );
}
