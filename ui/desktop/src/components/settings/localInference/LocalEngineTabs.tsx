// Local AI Desktop: distinguish the two local inference engines.
export type LocalEngine = 'llama' | 'strata';

export default function LocalEngineTabs({ engine, onChange }: {
  engine: LocalEngine;
  onChange: (engine: LocalEngine) => void;
}) {
  return (
    <div role="group" aria-label="Local inference engine" className="mb-1 grid grid-cols-2 gap-1 rounded-lg bg-background-secondary p-0.5">
      {(['llama', 'strata'] as const).map((value) => (
        <button key={value} type="button" aria-pressed={value === engine}
          onClick={() => onChange(value)}
          onKeyDown={(event) => { if (event.key !== 'Escape') event.stopPropagation(); }}
          className={`rounded-md px-2 py-1 text-xs ${value === engine ? 'bg-background-primary text-text-primary' : 'text-text-secondary'}`}>
          {value === 'strata' ? 'STRATA' : 'Llama'}
        </button>
      ))}
    </div>
  );
}
