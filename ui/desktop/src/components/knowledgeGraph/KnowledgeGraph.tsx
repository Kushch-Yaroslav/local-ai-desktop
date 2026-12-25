import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Link2, Network, Plus, Trash2, Unlink } from 'lucide-react';
import { getAcpClient } from '../../acp/acpConnection';
import { useIntl } from '../../i18n';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../ui/dialog';
import { Switch } from '../ui/switch';
import { Button } from '../ui/button';
import { GraphCanvas, kinds, type Kind, type Note } from './GraphCanvas';
import { messages as m } from './messages';
import { MemorySettings, type Config, type Memory } from './MemorySettings';
import './graph.css';

const relations = [
  'part_of',
  'related_to',
  'depends_on',
  'derived_from',
  'supports',
  'contradicts',
  'supersedes',
  'follows',
  'resolves',
  'causes',
] as const;
type Relation = (typeof relations)[number];
type Graph = { id: number; title: string; count: number; sessions: number };
type Library = {
  after?: number | null;
  memory?: Memory;
  older?: boolean;
  historic?: boolean;
  search?: boolean;
  automatic: boolean;
  graphs: Graph[];
  nodes: Note[];
  active: number | null;
  selected: number | null;
};
type Action =
  | { action: 'list' | 'detach' | 'status' }
  | { action: 'automation'; enabled: boolean }
  | { action: 'attach' | 'delete'; id: number }
  | { action: 'view'; id: number; after?: number; before?: number }
  | { action: 'configure'; id: number; config: Config; reset: boolean }
  | { action: 'search'; id: number; query: string }
  | { action: 'create'; title: string }
  | {
      action: 'add';
      entry: {
        graph_id: number;
        kind: Kind;
        content: string;
        parents: number[];
        links?: Note['links'];
      };
    };

async function request(sessionId: string, action: Action) {
  const client = await getAcpClient();
  return (await client.connection.agent.request(
    '_local_ai/knowledge_graph' as never,
    { sessionId, ...action } as never
  )) as unknown as Library;
}

export async function attachGraph(sessionId: string, id: number) {
  await request(sessionId, { action: 'attach', id });
}

type GraphProps =
  | { sessionId: string; idle: boolean; draft?: never }
  | { sessionId?: never; idle?: never; draft: { id?: number; select: (id?: number) => void } };
export function KnowledgeGraph({ sessionId = '', idle = false, draft }: GraphProps) {
  const { formatMessage: t } = useIntl();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Library>();
  const [attached, setAttached] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [form, setForm] = useState<'create' | 'delete' | 'add' | 'memory'>();
  const [relation, setRelation] = useState<Relation>('part_of');
  const [parent, setParent] = useState<number>();
  const [kind, setKind] = useState<Kind>('goal');
  const [text, setText] = useState('');
  const seq = useRef(0);
  const graph = data?.graphs.find((g) => g.id === data.selected);
  const active = draft ? draft.id : data?.active;
  const linked = graph && graph.id === active;
  const hasGraph = draft ? !!draft.id : attached;
  const run = useCallback(
    async (action: Action, background = false) => {
      const ticket = ++seq.current;
      if (!background) setPending(true);
      try {
        const result = await request(sessionId, action);
        if (ticket !== seq.current) return;
        if (action.action === 'search') {
          setData((old) =>
            old && old.selected === action.id
              ? {
                  ...old,
                  nodes: result.nodes.sort((a, b) => a.id - b.id),
                  search: true,
                  older: false,
                }
              : old
          );
          setError(false);
          return;
        }
        if (action.action === 'view' && action.before) result.historic = true;
        setAttached(result.active !== null);
        if (action.action !== 'status')
          setData((old) => {
            if (result.after == null) return result;
            if (!old || old.selected !== result.selected || old.nodes.at(-1)?.id !== result.after)
              return old;
            return {
              ...result,
              older: old.older || result.older || old.nodes.length + result.nodes.length > 400,
              nodes: result.nodes.length ? [...old.nodes, ...result.nodes].slice(-400) : old.nodes,
            };
          });
        if (!background) setForm(undefined);
        setError(false);
      } catch {
        if (ticket === seq.current) setError(true);
      } finally {
        if (ticket === seq.current) setPending(false);
      }
    },
    [sessionId]
  );

  useEffect(() => {
    if (open) void run(draft?.id ? { action: 'view', id: draft.id } : { action: 'list' });
  }, [open, run, draft?.id]);
  useEffect(() => {
    if (open || draft) return;
    if (idle) {
      void run({ action: 'status' }, true);
      return;
    }
    const timer = setInterval(() => void run({ action: 'status' }, true), 5000);
    return () => clearInterval(timer);
  }, [open, idle, run, draft]);
  useEffect(() => {
    if (!open || pending || form || error || data?.historic || data?.search) return;
    const timer = setTimeout(
      () =>
        void run(
          data?.selected
            ? {
                action: 'view',
                id: data.selected,
                after:
                  data.memory &&
                  ((data.memory.consolidated < (data.nodes.at(-1)?.id ?? 0) &&
                    data.memory.config.consolidate) ||
                    (data.memory.config.enabled &&
                      !data.memory.error &&
                      data.memory.indexed < (graph?.count ?? 0)))
                    ? undefined
                    : data.nodes.at(-1)?.id,
              }
            : { action: 'list' },
          true
        ),
      4000
    );
    return () => clearTimeout(timer);
  }, [open, pending, form, error, data, run, graph?.count]);

  const selectDraft = draft?.select;
  useEffect(() => {
    if (open && data && draft?.id && !data.graphs.some((g) => g.id === draft.id))
      selectDraft?.(undefined);
  }, [data, open, draft?.id, selectDraft]);

  function add(id?: number) {
    setText('');
    setParent(id);
    setRelation('part_of');
    setKind(data?.nodes.length ? 'fact' : 'goal');
    setForm('add');
  }
  function toggle(id: number) {
    if (draft) {
      draft.select(linked ? undefined : id);
      setOpen(false);
      setData(undefined);
    } else {
      void run(linked ? { action: 'detach' } : { action: 'attach', id });
    }
  }
  function submit() {
    if (form === 'create') void run({ action: 'create', title: text.trim() });
    if (form === 'delete' && graph) {
      void run({ action: 'delete', id: graph.id });
    }
    if (form === 'add' && graph)
      void run({
        action: 'add',
        entry: {
          graph_id: graph.id,
          kind,
          content: text.trim(),
          parents: parent && relation === 'part_of' ? [parent] : [],
          ...(parent && relation !== 'part_of' ? { links: [{ target: parent, relation }] } : {}),
        },
      });
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        setForm(undefined);
        setError(false);
        if (!value) setData(undefined);
      }}
    >
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="no-drag relative h-8 w-8 p-0"
          aria-label={t(m.title)}
          title={t(m.title) + (hasGraph ? ' · ' + t(m.active) : '')}
        >
          <Network />
          {hasGraph && (
            <span className="absolute top-1 right-1 size-2 bg-emerald-500 rounded-full" />
          )}
        </Button>
      </DialogTrigger>
      <DialogContent
        aria-describedby={undefined}
        className="kg no-drag z-[150] flex h-[86vh] w-[94vw] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-[1420px]"
      >
        <DialogTitle className="flex items-center gap-3 border-b px-5 py-4">
          <Network size={20} />
          {t(m.title)}
        </DialogTitle>
        {error && (
          <div role="alert" className="flex items-center justify-between p-3 text-sm text-red-500">
            {t(m.error)}
            <Button variant="outline" onClick={() => void run({ action: 'list' })}>
              {t(m.retry)}
            </Button>
          </div>
        )}
        <div className="kg-body">
          <aside>
            <div className="kg-heading">
              {t(m.library)} · {data?.graphs.length ?? 0}
            </div>
            {!draft && (
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => {
                  setText('');
                  setForm('create');
                }}
              >
                <Plus />
                {t(m.new)}
              </Button>
            )}
            {!draft && data && (
              <label className="kg-auto">
                {t(m.automatic)}
                <Switch
                  variant="mono"
                  aria-label={t(m.automatic)}
                  checked={data.automatic ?? true}
                  disabled={pending}
                  onCheckedChange={(enabled) => void run({ action: 'automation', enabled })}
                />
              </label>
            )}
            <nav>
              {data?.graphs.map((g) => (
                <button
                  key={g.id}
                  disabled={pending}
                  aria-pressed={graph?.id === g.id}
                  onClick={() => void run({ action: 'view', id: g.id })}
                >
                  <strong>
                    {g.title}
                    {active === g.id && <Check size={15} aria-label={t(m.active)} />}
                  </strong>
                  <small>
                    {t(m.nodes)} · {g.count}
                    {' · '}
                    {t(m.chats)} · {g.sessions}
                  </small>
                </button>
              ))}
            </nav>
            {graph && <p>{t(!draft && data?.automatic === false ? m.manual : m.hint)}</p>}
          </aside>
          <main>
            {form === 'memory' && data?.memory && graph ? (
              <MemorySettings
                key={graph.id}
                memory={data.memory}
                count={graph.count}
                pending={pending}
                onClose={() => setForm(undefined)}
                onSave={(config, reset) =>
                  void run({ action: 'configure', id: graph.id, config, reset })
                }
              />
            ) : form ? (
              <form
                className="kg-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  submit();
                }}
              >
                <h3>{t(form === 'create' ? m.new : form === 'delete' ? m.delete : m.add)}</h3>
                {form === 'delete' ? (
                  <p>{t(m.confirm, { name: graph?.title })}</p>
                ) : form === 'create' ? (
                  <input
                    autoFocus
                    maxLength={120}
                    aria-label={t(m.name)}
                    placeholder={t(m.name)}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                  />
                ) : (
                  <>
                    <select
                      aria-label={t(m.type)}
                      value={kind}
                      onChange={(e) => setKind(e.target.value as Kind)}
                    >
                      {(Object.keys(kinds) as Kind[]).map((k) => (
                        <option key={k} value={k}>
                          {t(m[k])}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={t(m.from)}
                      value={parent ?? ''}
                      onChange={(e) => setParent(Number(e.target.value) || undefined)}
                    >
                      <option value="">{t(m.root)}</option>
                      {data?.nodes.map((n) => (
                        <option key={n.id} value={n.id}>
                          #{n.id} · {n.content.slice(0, 65)}
                        </option>
                      ))}
                    </select>
                    {parent && (
                      <select
                        aria-label={t(m.relation)}
                        value={relation}
                        onChange={(e) => setRelation(e.target.value as Relation)}
                      >
                        {relations.map((k) => (
                          <option key={k} value={k}>
                            {t(m[k])}
                          </option>
                        ))}
                      </select>
                    )}
                    <textarea
                      autoFocus
                      maxLength={1500}
                      rows={5}
                      aria-label={t(m.note)}
                      placeholder={t(m.note)}
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                    />
                  </>
                )}
                <div className="flex flex-wrap justify-end gap-2">
                  <Button type="button" variant="ghost" onClick={() => setForm(undefined)}>
                    {t(m.cancel)}
                  </Button>
                  <Button
                    type="submit"
                    disabled={pending || (form !== 'delete' && !text.trim())}
                    variant={form === 'delete' ? 'destructive' : 'default'}
                  >
                    {t(form === 'delete' ? m.delete : form === 'create' ? m.create : m.save)}
                  </Button>
                </div>
              </form>
            ) : graph && data ? (
              <>
                <header>
                  <div className="flex-1 min-w-0">
                    <h3 className="truncate" title={graph.title}>
                      {graph.title}
                    </h3>
                    <small>{t(linked ? m.active : m.preview)}</small>
                  </div>
                  {data.older && data.nodes.length > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void run({ action: 'view', id: graph.id, before: data.nodes[0].id })
                      }
                    >
                      {t(m.older)}
                    </Button>
                  )}
                  {(data.historic || data.search) && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void run({ action: 'view', id: graph.id })}
                    >
                      {t(data.search ? m.back : m.newest)}
                    </Button>
                  )}
                  {data.memory && linked && !draft && (
                    <Button size="sm" variant="outline" onClick={() => setForm('memory')}>
                      {t(m.memory)}
                      {data.memory.config.enabled &&
                        ' · ' +
                          data.memory.indexed +
                          '/' +
                          graph.count +
                          (data.memory.error ? ' !' : '')}
                    </Button>
                  )}
                  {linked && !draft && (
                    <Button size="sm" onClick={() => add()} disabled={pending}>
                      <Plus />
                      {t(m.add)}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant={linked ? 'outline' : 'default'}
                    disabled={pending}
                    onClick={() => toggle(graph.id)}
                  >
                    {linked ? <Unlink /> : <Link2 />}
                    {t(linked ? m.detach : m.attach)}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    title={t(m.delete)}
                    aria-label={t(m.delete)}
                    disabled={pending}
                    onClick={() => setForm('delete')}
                  >
                    <Trash2 />
                  </Button>
                </header>
                {data.nodes.length ? (
                  <GraphCanvas
                    key={
                      graph.id +
                      '-' +
                      (data.historic ? data.nodes.at(-1)?.id : 'live') +
                      '-' +
                      String(data.search)
                    }
                    nodes={data.nodes}
                    onJump={(id) => void run({ action: 'view', id: graph.id, before: id + 1 })}
                    onSearch={
                      linked && !draft
                        ? (query) => void run({ action: 'search', id: graph.id, query })
                        : undefined
                    }
                    attached={!!linked && !draft}
                    onAdd={add}
                  />
                ) : (
                  <div className="kg-empty">
                    <Network />
                    {t(data.search ? m.noMatches : m.noNodes)}
                  </div>
                )}
              </>
            ) : (
              <div className="kg-empty">
                <Network />
                <h3>{data ? t(m.empty) : !error && t(m.loading)}</h3>
                {data && <p>{t(!draft && data.automatic === false ? m.manual : m.hint)}</p>}
              </div>
            )}
            <footer>
              {(Object.keys(kinds) as Kind[]).map((k) => {
                const { icon: Icon, color } = kinds[k];
                return (
                  <span key={k}>
                    <Icon size={15} color={color} />
                    {t(m[k])}
                  </span>
                );
              })}
            </footer>
          </main>
        </div>
      </DialogContent>
    </Dialog>
  );
}
