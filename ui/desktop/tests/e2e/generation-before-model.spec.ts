// Local AI Desktop. Model startup uses a temporary profile and is opt-in.
import { expect, test } from './fixtures';

process.env.LAD_E2E_ISOLATE = '1';
process.env.LAD_E2E_PROVIDER_URL = 'http://127.0.0.1:9';

test('sets generation parameters before loading a model', async ({ goosePage: page }) => {
  const openSettings = page.getByRole('button', { name: 'Session settings', exact: true });
  await openSettings.click();
  await page.getByText('Generation Settings', { exact: true }).click();
  await page.getByRole('spinbutton', { name: 'Temperature', exact: true }).fill('0.35');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await openSettings.click();
  await page.getByText('Generation Settings', { exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Temperature', exact: true })).toHaveValue('0.35');
  expect((await page.evaluate(() => window.electron.ggufState())).phase).toBe('idle');
});

test('starts Relic GGUF and renders nested tool schemas before generation', async ({
  goosePage: page,
}) => {
  const model = process.env.LAD_E2E_AION_GGUF;
  test.skip(!model, 'Requires a local Aion GGUF and sufficient GPU memory');
  test.setTimeout(180_000);
  const id = await page.evaluate(
    async ({ model, context }) =>
      (
        await window.electron.ggufSave({
          name: 'Aion startup QA',
          model,
          executable: await window.electron.ggufRuntime(),
          gpuLayers: 999,
          context,
          flashAttention: 'on',
          cacheK: 'f16',
          cacheV: 'f16',
        })
      ).id!,
    { model: model!, context: Number(process.env.LAD_E2E_AION_CONTEXT ?? 8192) }
  );
  try {
    const endpoint = await page.evaluate((id) => window.electron.ggufStart(id), id);
    const response = await fetch(endpoint.url + '/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + endpoint.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'Greet me in one short sentence.' }],
        max_tokens: 64,
        temperature: 0.35,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    expect(response.ok).toBe(true);
    expect((await response.json()).usage.completion_tokens).toBeGreaterThan(0);

    const tools = [{
      type: 'function',
      function: {
        name: 'lookup_city',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'object', properties: { city_name: { type: 'string' } } },
          },
        },
      },
    }];
    const history = [
      { role: 'user', content: 'Look up Kyiv.' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'lookup_city', arguments: '{"target":{"city_name":"Kyiv"}}' },
        }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'Kyiv is the capital of Ukraine.' },
    ];
    const toolResponse = await fetch(endpoint.url + '/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + endpoint.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: history, tools, max_tokens: 32, stream: true }),
      signal: AbortSignal.timeout(30_000),
    });
    const events = await toolResponse.text();
    expect(toolResponse.status, events).toBe(200);
    expect(events).toContain('data: [DONE]');
  } finally {
    await page.evaluate(() => window.electron.ggufStop());
  }
});
