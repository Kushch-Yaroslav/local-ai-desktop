import { useMemo, useState } from 'react';
import {
  ArrowDown,
  CheckCircle2,
  CircleX,
  BookCheck,
  Focus,
  Lightbulb,
  ListChecks,
  Minus,
  Plus,
  Search,
  Target,
  X,
} from 'lucide-react';
import { useGraphCamera } from './useGraphCamera';
import { useIntl } from '../../i18n';
import { messages as m } from './messages';

export const kinds = {
  goal: { icon: Target, color: '#9864e9' },
  plan: { icon: ListChecks, color: '#448deb' },
  intention: { icon: Lightbulb, color: '#d99620' },
  fact: { icon: CheckCircle2, color: '#16ac83' },
  failure: { icon: CircleX, color: '#e76269' },
  conclusion: { icon: BookCheck, color: '#1ca7c8' },
};
export type Kind = keyof typeof kinds;
export type Note = { id: number; kind: Kind; content: string; parents: number[] };
const width = 218,
  height = 112,
  dx = 296,
  dy = 148;

// Parents always precede their children. Layer by longest path, keeping siblings together.
export function layout(nodes: Note[]) {
  const levels = new Map<number, number>();
  const columns: Note[][] = [];
  for (const node of nodes) {
    const level = Math.max(0, ...node.parents.map((id) => (levels.get(id) ?? -1) + 1));
    levels.set(node.id, level);
    (columns[level] ??= []).push(node);
  }
  const rows = columns.reduce((n, c) => Math.max(n, c.length), 0);
  const positions = new Map<number, { x: number; y: number }>();
  columns.forEach((column, i) => {
    const center = (node: Note) =>
      node.parents.reduce((a, id) => a + (positions.get(id)?.y ?? 0), 0) /
      Math.max(1, node.parents.length);
    column.sort((a, b) => center(a) - center(b));
    column.forEach((node, j) =>
      positions.set(node.id, { x: 32 + i * dx, y: 32 + (j + (rows - column.length) / 2) * dy })
    );
  });
  return { positions, w: columns.length * dx - dx + width + 64, h: rows * dy - dy + height + 64 };
}

export function GraphCanvas({
  nodes,
  attached,
  onAdd,
}: {
  nodes: Note[];
  attached: boolean;
  onAdd: (parent?: number) => void;
}) {
  const { formatMessage: t } = useIntl();
  const { positions, w, h } = useMemo(() => layout(nodes), [nodes]);
  const camera = useGraphCamera(w, h);
  const { x, y, zoom, zoomBy } = camera;
  const [selected, setSelected] = useState<number>();
  const [query, setQuery] = useState('');

  const note = nodes.find((n) => n.id === selected);
  const matches = useMemo(() => {
    const filter = query.trim().toLocaleLowerCase();
    return filter ? nodes.filter((n) => n.content.toLocaleLowerCase().includes(filter)) : nodes;
  }, [nodes, query]);
  function focus(id: number) {
    setSelected(id);
    const p = positions.get(id);
    if (p) camera.focus(p.x + width / 2, p.y + height / 2, Math.max(zoom, 0.8));
  }
  function next() {
    if (matches.length)
      focus(matches[(matches.findIndex((n) => n.id === selected) + 1) % matches.length].id);
  }
  const children = nodes.filter((n) => selected !== undefined && n.parents.includes(selected));
  // A camera movement only changes the outer transform, even on large graphs.
  const scene = useMemo(() => {
    const matched = new Set(matches);
    return (
      <>
        <svg width={w} height={h} aria-hidden="true">
          {nodes.map((n) =>
            n.parents.map((id) => {
              const a = positions.get(id),
                b = positions.get(n.id);
              if (!a || !b) return null;
              const x = a.x + width,
                y = a.y + height / 2,
                end = b.y + height / 2;
              const color = kinds[n.kind].color;
              return (
                <g
                  key={id + '-' + n.id}
                  opacity={!note || selected === id || selected === n.id ? 1 : 0.3}
                >
                  <path
                    d={`M${x} ${y} C${x + 46} ${y} ${b.x - 46} ${end} ${b.x - 7} ${end}`}
                    stroke={color}
                    strokeWidth="2"
                    fill="none"
                  />
                  <path d={`M${b.x - 9} ${end - 5} l9 5 -9 5Z`} fill={color} />
                </g>
              );
            })
          )}
        </svg>
        {nodes.map((n) => {
          const p = positions.get(n.id)!;
          const { icon: Icon, color } = kinds[n.kind];
          return (
            <button
              key={n.id}
              className="kg-card"
              aria-pressed={selected === n.id}
              style={{
                left: p.x,
                top: p.y,
                width,
                height,
                borderLeftColor: color,
                outlineColor: color,
                opacity: query && !matched.has(n) ? 0.35 : 1,
              }}
              onClick={() => setSelected(n.id)}
              data-node={n.id}
            >
              <span>
                <Icon color={color} size={16} />
                {t(m[n.kind])}
                <small>#{n.id}</small>
              </span>
              <p>{n.content}</p>
            </button>
          );
        })}
      </>
    );
  }, [nodes, positions, w, h, note, selected, query, matches, t]);
  return (
    <>
      <div className="kg-tools">
        <label>
          <Search size={15} />
          <input
            aria-label={t(m.search)}
            placeholder={t(m.search)}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') next();
            }}
          />
          {query && (
            <button onClick={next} title={t(m.next)}>
              {matches.length}
              <ArrowDown size={13} />
            </button>
          )}
        </label>
        <button title={t(m.latest)} onClick={() => focus(nodes[nodes.length - 1].id)}>
          <ArrowDown size={16} />
        </button>
        <span className="grow" />
        <button title={t(m.zoomOut)} onClick={() => zoomBy(1 / 1.2)}>
          <Minus size={15} />
        </button>
        <button onClick={() => zoomBy()}>{Math.max(1, Math.round(zoom * 100))}%</button>
        <button title={t(m.zoomIn)} onClick={() => zoomBy(1.2)}>
          <Plus size={15} />
        </button>
        <button title={t(m.fit)} onClick={camera.fit}>
          <Focus size={16} />
        </button>
      </div>
      <div
        className="kg-map"
        {...camera.bindings}
        onFocus={(event) => {
          if (event.target.matches('.kg-card:focus-visible'))
            focus(Number(event.target.dataset.node));
        }}
        style={{
          backgroundPosition: `${x}px ${y}px`,
          backgroundSize: `${18 * Math.max(0.55, zoom)}px ${18 * Math.max(0.55, zoom)}px`,
        }}
      >
        <div
          style={{
            width: w,
            height: h,
            transform: `translate3d(${x}px, ${y}px, 0) scale(${zoom})`,
            transformOrigin: 'top left',
          }}
        >
          {scene}
        </div>
        <span className="kg-gestures">{t(m.gestures)}</span>
      </div>
      {note && (
        <section className="kg-detail">
          <div className="flex items-center gap-2">
            <b>
              {t(m[note.kind])} · #{note.id}
            </b>
            <span className="grow" />
            {attached && (
              <button onClick={() => onAdd(note.id)}>
                <Plus size={14} />
                {t(m.add)}
              </button>
            )}
            <button title={t(m.close)} onClick={() => setSelected(undefined)}>
              <X size={16} />
            </button>
          </div>
          <p>{note.content}</p>
          {note.parents.length > 0 && (
            <div>
              {t(m.from)}{' '}
              {note.parents.map((id) => (
                <button key={id} onClick={() => focus(id)}>
                  #{id}
                </button>
              ))}
            </div>
          )}
          {children.length > 0 && (
            <div>
              {t(m.to)}{' '}
              {children.map((n) => (
                <button key={n.id} onClick={() => focus(n.id)}>
                  #{n.id}
                </button>
              ))}
            </div>
          )}
        </section>
      )}
    </>
  );
}
