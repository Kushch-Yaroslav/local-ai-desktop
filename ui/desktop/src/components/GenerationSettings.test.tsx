// Local AI Desktop
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { IntlTestWrapper } from '../i18n/test-utils';
import { GenerationSettings } from './GenerationSettings';
import { builtins, parsePresets, storageKey, type Generation } from './generation';
import { NativeModelToggle } from './settings/chat/NativeModelToggle';
const { request, success, write } = vi.hoisted(() => ({
  request: vi.fn(),
  success: vi.fn(),
  write: vi.fn(),
}));
vi.mock('../acp/acpConnection', () => ({
  getAcpClient: async () => ({ connection: { agent: { request } } }),
}));
vi.mock('../acp/config', () => ({ acpReadConfig: async () => false, acpUpsertConfig: write }));
vi.mock('react-toastify', () => ({ toast: { success, error: vi.fn() } }));
const click = (s: string) => fireEvent.click(screen.getByText(s));
const change = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
async function open(running = false) {
  const view = render(<GenerationSettings sessionId="a" running={running} />, {
    wrapper: IntlTestWrapper,
  });
  click('Generation Settings');
  await screen.findByLabelText('Preset');
  return view;
}
describe('Generation Settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    let applied: Generation = { preset: 'default', values: {} };
    request.mockImplementation(async (_: string, { apply }: { apply?: Generation }) => {
      if (apply) applied = apply;
      return {
        applied,
        ranges: { temperature: [0, 2, false], top_k: [1, 64, true], seed: [0, 100, true] },
      };
    });
  });
  it('keeps settings for the next chat before creating a session or contacting ACP', async () => {
    const onApply = vi.fn();
    const view = render(<GenerationSettings sessionId={null} onApply={onApply} />, {
      wrapper: IntlTestWrapper,
    });
    click('Generation Settings');
    await screen.findByLabelText('Preset');
    change('Temperature', '0.35');
    expect(onApply).not.toHaveBeenCalled();
    click('Apply');
    const applied = { preset: 'custom', values: { temperature: 0.35 } };
    expect(onApply).toHaveBeenCalledWith(applied);
    expect(request).not.toHaveBeenCalled();
    view.unmount();
    render(<GenerationSettings sessionId={null} initial={applied} onApply={onApply} />, {
      wrapper: IntlTestWrapper,
    });
    click('Generation Settings');
    expect(await screen.findByLabelText('Temperature')).toHaveValue(0.35);
  });
  it('applies a separate draft during a turn and restores confirmed values', async () => {
    const view = await open(true);
    change('Preset', 'balanced');
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Min P')).toBeNull();
    change('Temperature', '0.4');
    expect(screen.getByLabelText('Preset')).toHaveValue('custom');
    expect(builtins.balanced.temperature).toBe(0.7);
    click('Apply');
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith(
        expect.stringContaining('Current generation is unchanged')
      )
    );
    expect(request).toHaveBeenLastCalledWith('_local_ai/generation', {
      sessionId: 'a',
      apply: { preset: 'custom', values: { temperature: 0.4, top_k: 40 } },
    });
    view.unmount();
    await open();
    expect(screen.getByLabelText('Temperature')).toHaveValue(0.4);
    click('Reset');
    click('Apply');
    await waitFor(() =>
      expect(request).toHaveBeenLastCalledWith('_local_ai/generation', {
        sessionId: 'a',
        apply: { preset: 'default', values: {} },
      })
    );
  });
  it('rejects out-of-range and non-integer draft values', async () => {
    await open();
    change('Preset', 'creative');
    expect(screen.getByText('Apply')).toBeDisabled();
    change('Top K', '12.5');
    expect(screen.getByText('Apply')).toBeDisabled();
    change('Top K', '12');
    expect(screen.getByText('Apply')).toBeEnabled();
  });
  it('round trips saved presets without applying, edits, duplicates and deletes', async () => {
    await open();
    change('Preset', 'precise');
    click('My presets');
    change('Preset name', 'mine');
    click('Save');
    change('Temperature', '0.6');
    click('Update');
    change('Preset name', 'copy');
    click('Duplicate');
    const list = parsePresets(localStorage.getItem(storageKey)!);
    expect(list.map((p) => p.values.temperature)).toEqual([0.6, 0.6]);
    expect(parsePresets(JSON.stringify(list))).toEqual(list);
    click('Delete');
    expect(parsePresets(localStorage.getItem(storageKey)!)).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('imports a JSON file and keeps an applied copy after a preset edit', async () => {
    const view = await open();
    click('My presets');
    const values = { temperature: 0.35, top_k: 24 };
    const file = { size: 90, text: async () => JSON.stringify([{ name: 'portable', values }]) };
    fireEvent.change(view.container.querySelector('input[type=file]')!, {
      target: { files: [file] },
    });
    await screen.findByText('portable');
    change('Preset', 'user:portable');
    click('Apply');
    await waitFor(() => expect(success).toHaveBeenCalledOnce());
    change('Temperature', '0.8');
    click('Update');
    expect(parsePresets(localStorage.getItem(storageKey)!)[0].values.temperature).toBe(0.8);
    view.unmount();
    await open();
    expect(screen.getByLabelText('Temperature')).toHaveValue(0.35);
    expect(screen.getByLabelText('Preset')).toHaveValue('user:portable');
  });
  it('keeps the applied state when persistence fails', async () => {
    await open();
    request.mockRejectedValueOnce(Error('offline'));
    change('Preset', 'precise');
    click('Apply');
    await screen.findByRole('alert');
    expect(screen.getByText('Applied · Model Default')).toBeInTheDocument();
    expect(success).not.toHaveBeenCalled();
  });
  it('rejects unsafe JSON and invalid ranges', () => {
    for (const values of [
      { temperature: 23 },
      { seed: 1.5 },
      { messages: 1 },
      { top_k: '40' },
      null,
    ])
      expect(() => parsePresets(JSON.stringify([{ name: 'bad', values }]))).toThrow();
  });
  it('writes only the global default when toggled', async () => {
    render(<NativeModelToggle />, { wrapper: IntlTestWrapper });
    const control = screen.getByRole('switch');
    await waitFor(() => expect(control).toBeEnabled());
    fireEvent.click(control);
    await waitFor(() => expect(control).toHaveAttribute('aria-checked', 'true'));
    expect(write).toHaveBeenCalledWith('GOOSE_NATIVE_MODEL_MODE', true);
    expect(request).not.toHaveBeenCalled();
  });
});
