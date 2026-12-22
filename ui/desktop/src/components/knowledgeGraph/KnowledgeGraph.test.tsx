import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { IntlTestWrapper } from '../../i18n/test-utils';
import { KnowledgeGraph } from './KnowledgeGraph';
import { layout } from './GraphCanvas';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../acp/acpConnection', () => ({
  getAcpClient: async () => ({ connection: { agent: { request } } }),
}));

it('lays out converging branches after their parents without overlapping siblings', () => {
  const { positions } = layout(
    [[], [1], [1], [2, 3]].map((parents, i) => ({
      id: i + 1,
      parents,
      kind: 'fact',
      content: 'test',
    }))
  );
  expect(positions.get(2)?.y).not.toBe(positions.get(3)?.y);
  expect(positions.get(4)!.x).toBeGreaterThan(positions.get(2)!.x);
});

it('previews before attaching, links a note and requires confirmation to delete', async () => {
  const library = {
    active: null,
    selected: 7,
    graphs: [{ id: 7, title: 'Archive', sessions: 1, count: 1 }],
    nodes: [{ id: 15, content: 'Open the index', kind: 'goal', parents: [] }],
  };
  request.mockResolvedValueOnce(library).mockResolvedValue({ ...library, active: 7 });
  render(<KnowledgeGraph sessionId="other" idle={false} />, { wrapper: IntlTestWrapper });
  fireEvent.click(screen.getByRole('button', { name: 'Knowledge graphs' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Attach to chat' }));
  await screen.findByText('Detach');
  expect(request).toHaveBeenLastCalledWith('_local_ai/knowledge_graph', {
    sessionId: 'other',
    action: 'attach',
    id: 7,
  });
  fireEvent.click(screen.getByText('Open the index'));
  fireEvent.click(within(document.querySelector<HTMLElement>('.kg-detail')!).getByText('Add note'));
  fireEvent.change(screen.getByLabelText('Note text'), { target: { value: 'index.txt' } });
  fireEvent.click(screen.getByText('Save'));
  await screen.findByText('Detach');
  expect(request).toHaveBeenLastCalledWith('_local_ai/knowledge_graph', {
    sessionId: 'other',
    action: 'add',
    entry: { kind: 'fact', content: 'index.txt', graph_id: 7, parents: [15] },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Delete graph' }));
  expect(request).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete graph' }));
  request.mockResolvedValueOnce({ active: null, selected: null, graphs: [], nodes: [] });
  fireEvent.click(screen.getByRole('button', { name: 'Delete graph' }));
  await screen.findByText('Keep a trail of your research');
  expect(request).toHaveBeenLastCalledWith('_local_ai/knowledge_graph', {
    sessionId: 'other',
    action: 'delete',
    id: 7,
  });
});

it('can choose a saved graph before a new chat exists', async () => {
  request.mockReset().mockResolvedValue({
    active: null,
    selected: 8,
    graphs: [{ id: 8, title: 'Unattached', count: 0, sessions: 0 }],
    nodes: [],
  });
  const select = vi.fn();
  render(<KnowledgeGraph draft={{ select }} />, { wrapper: IntlTestWrapper });
  fireEvent.click(screen.getByRole('button', { name: 'Knowledge graphs' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Attach to chat' }));
  expect(select).toHaveBeenCalledWith(8);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith('_local_ai/knowledge_graph', {
    sessionId: '',
    action: 'list',
  });
});

it('zooms around the pointer and keeps manual notes available when automation is off', async () => {
  const library = {
    active: 1,
    selected: 1,
    automatic: true,
    graphs: [{ id: 1, title: 'Review', sessions: 1, count: 1 }],
    nodes: [{ id: 2, content: 'Checked the archive', kind: 'conclusion', parents: [] }],
  };
  request
    .mockReset()
    .mockResolvedValueOnce(library)
    .mockResolvedValue({ ...library, automatic: false });
  render(<KnowledgeGraph sessionId="research" idle={false} />, { wrapper: IntlTestWrapper });
  fireEvent.click(screen.getByRole('button', { name: 'Knowledge graphs' }));
  const toggle = await screen.findByRole('switch');
  const map = document.querySelector<HTMLElement>('.kg-map')!;
  const stage = map.firstElementChild as HTMLElement;
  const before = stage.style.transform;
  fireEvent.wheel(map, { deltaY: -100, clientX: 80, clientY: 50 });
  expect(stage.style.transform).not.toBe(before);
  expect(stage.style.transform).toMatch(/translate3d\(-/);
  fireEvent.wheel(map, { deltaY: 100, clientX: 80, clientY: 50 });
  expect(screen.getByText('100%')).toBeInTheDocument();
  fireEvent.click(toggle);
  await screen.findByText(/Only you can add notes/);
  expect(request).toHaveBeenLastCalledWith('_local_ai/knowledge_graph', {
    sessionId: 'research',
    action: 'automation',
    enabled: false,
  });
  expect(screen.getByRole('button', { name: 'Add note' })).toBeEnabled();
});
