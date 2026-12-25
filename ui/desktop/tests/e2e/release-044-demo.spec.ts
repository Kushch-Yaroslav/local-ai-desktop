// Local AI Desktop. Generate screenshots in a disposable profile using the real embeddings worker.
import { execFileSync } from 'node:child_process';
import { test, expect } from './fixtures';
import { resizeNativeWindow } from './native-window-shot';
import { join } from 'node:path';

process.env.LAD_E2E_ISOLATE = '1';
process.env.LAD_E2E_PROVIDER_URL = 'http://127.0.0.1:9';
process.env.LAD_E2E_LANGUAGE = 'en';

test('capture the indexed Atlas research project', async ({ goosePage: page }) => {
  test.skip(!process.env.LAD_GRAPH_DEMO_OUTPUT, 'Requires a directory for release screenshots');
  test.setTimeout(120_000);
  const out = process.env.LAD_GRAPH_DEMO_OUTPUT!;
  await resizeNativeWindow(page, 1550, 960);
  await page.getByRole('button', { name: 'Knowledge graphs' }).click();
  await expect(page.getByText('Keep a trail of your research')).toBeVisible();
  await page.keyboard.press('Escape');
  const root = await page.evaluate(() => String(window.electron.getConfig().GOOSE_PATH_ROOT));
  expect(root).toMatch(/^\/tmp\/lad-e2e-[a-zA-Z0-9]+\/goose-backend$/);
  const db = join(root, 'data/sessions/sessions.db');
  execFileSync('python3', ['-c', `
import sqlite3,json,sys
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute('select count(*) from knowledge_graphs').fetchone()[0] == 0
    projects=['Observatory equipment','Archive restoration','Coastal sensor network','Fieldwork itinerary','Library digitization','River sampling','Atlas · Map archive']
    for title in projects:
        graph=db.execute('insert into knowledge_graphs(title) values (?)',(title,)).lastrowid
        goal=db.execute('insert into graph_nodes(graph_id,kind,content,parents) values (?,?,?,?)',(graph,'goal','Make historic maps searchable by place and date' if title.startswith('Atlas') else 'Collect reliable notes for '+title.lower(),'[]')).lastrowid
        notes=[
            ('plan','Scan the 1904 survey sheets and record their catalog IDs'),
            ('fact','The north district maps use a local grid with a 500 m offset'),
            ('observation','Three maps give different spellings for the same harbor'),
            ('decision','Use the gazetteer to reconcile historical place names'),
            ('plan','Attach geographic coordinates to each scanned map'),
            ('fact','The 1912 atlas lists ferry routes and seasonal crossings'),
            ('result','Linked the harbor maps to survey notes and catalog entries'),
            ('conclusion','Publish the normalized catalog with sources and uncertainties'),
        ] if title.startswith('Atlas') else [('fact','Primary references catalogued'), ('plan','Review the remaining records')]
        ids=[goal]
        parents=[0,1,0,3,0,5,5,7] if title.startswith('Atlas') else [0,0]
        for (kind,note),parent in zip(notes,parents):
            nid=db.execute('insert into graph_nodes(graph_id,kind,content,parents) values (?,?,?,?)',(graph,kind,note,json.dumps([ids[parent]]))).lastrowid
            ids.append(nid)
            db.execute("insert into graph_origin(node,source,explicit_links) values (?,'user','[]')",(nid,))
        db.execute("update graph_memory set config=? where graph=?", (json.dumps({'enabled':True,'external':False}),graph))
`, db]);
  await page.getByRole('button', { name: 'Knowledge graphs' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Atlas · Map archive' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Attach to chat', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const chat = page.getByTestId('chat-input');
  await chat.fill('Atlas map archive research workspace');
  await chat.press('Enter');
  await expect(page.getByText('Atlas map archive research workspace', { exact: true })).toBeVisible();
  await expect(page.getByText(/Could not connect to 127\.0\.0\.1:9/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Knowledge graphs' })).toHaveAttribute('title', 'Knowledge graphs · Attached to this chat');
  await page.getByRole('button', { name: 'Knowledge graphs' }).click();
  await expect(dialog.getByRole('button', { name: 'Memory · 9/9' })).toBeVisible({ timeout: 60_000 });
  await dialog.getByTitle('Fit graph', { exact: true }).click();
  await dialog.getByRole('heading', { name: 'Atlas · Map archive' }).hover();
  await dialog.screenshot({ path: join(out, 'indexed-knowledge-graphs.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: 'Memory · 9/9' }).click();
  await expect(dialog.getByText(/1024D/)).toBeVisible();
  await expect(dialog.getByText(/Qwen3-Embedding-0.6B runs locally on CPU/)).toBeVisible();
  await dialog.screenshot({ path: join(out, 'cpu-embedding-settings.png'), animations: 'disabled' });
});
