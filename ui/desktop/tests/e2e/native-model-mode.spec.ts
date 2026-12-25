// Local AI Desktop. Use only a disposable profile and a placeholder endpoint.
import { test, expect } from './fixtures';

process.env.LAD_E2E_ISOLATE = '1';
process.env.LAD_E2E_PROVIDER_URL = 'http://127.0.0.1:9';

test('Native Model Mode persists across visits to Chat settings', async ({ goosePage: page }) => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const chat = page.getByTestId('settings-chat-tab');
  await chat.click();
  const toggle = page.getByRole('switch', { name: 'Native Model Mode' });
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await page.getByTestId('settings-models-tab').click();
  await chat.click();
  await expect(toggle).toBeChecked();
});
