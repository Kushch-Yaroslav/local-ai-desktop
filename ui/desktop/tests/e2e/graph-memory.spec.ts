// Local AI Desktop. Run against an isolated packaged profile without inference.
import { expect, test } from './fixtures';

test('opens the graph library over ACP before the first chat', async ({ goosePage }) => {
  test.skip(process.env.LAD_E2E_ISOLATE !== '1', 'Requires a temporary empty profile');
  await goosePage.getByRole('button', { name: 'Knowledge graphs' }).click();
  await expect(goosePage.getByText('Keep a trail of your research')).toBeVisible();
  await expect(goosePage.locator('.kg [role="alert"]')).toHaveCount(0);
});
