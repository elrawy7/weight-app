/**
 * P31-02 in the compiled app (Chromium here; WebKit in CI): a database written by a newer build is refused with
 * non-destructive guidance, and the database is left exactly as it was. Synthetic data only.
 */
import { test, expect, type Page } from '@playwright/test';

const STATIC = './icons/icon-192.png'; // same origin, does not start the app

async function rawState(page: Page) {
  return page.evaluate(async () => {
    const idb: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open('weight'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); r.onupgradeneeded = () => rej(new Error('missing')); });
    const names = [...idb.objectStoreNames].sort();
    const out: Record<string, unknown> = { version: idb.version, names };
    const tx = idb.transaction(names, 'readonly');
    for (const s of names) {
      const os = tx.objectStore(s);
      out[s] = await new Promise((res) => { const r = os.getAll(); r.onsuccess = () => res({ indexes: [...os.indexNames].sort(), rows: r.result }); });
    }
    idb.close();
    return JSON.stringify(out);
  });
}

async function createRaw(page: Page, version: number, extraStore: string) {
  await page.evaluate(async ([v, s]) => {
    await new Promise<void>((res, rej) => {
      const r = indexedDB.open('weight', v as number);
      r.onupgradeneeded = () => { const os = r.result.createObjectStore(s as string, { keyPath: 'id' }); os.createIndex('future', 'future'); };
      r.onsuccess = () => { const db = r.result; const tx = db.transaction([s as string], 'readwrite'); tx.objectStore(s as string).put({ id: 'f1', future: 'written by a newer build' }); tx.oncomplete = () => { db.close(); res(); }; };
      r.onerror = () => rej(r.error);
    });
  }, [version, extraStore]);
}

test('P31-02: a newer database is refused before start-up, guidance is non-destructive, nothing changes', async ({ page }) => {
  await page.goto(STATIC);
  await createRaw(page, 21, 'futureOnly');
  const before = await rawState(page);
  await page.goto('./');
  await expect(page.getByTestId('recovery-screen')).toBeVisible();
  await expect(page.getByTestId('recovery-body')).toContainText('newer version of the app');
  await expect(page.getByRole('button', { name: /Restore last snapshot/ })).toHaveCount(0); // no destructive action offered
  await page.goto(STATIC);
  expect(await rawState(page)).toBe(before);
});

test('P31-02: a database patched one native version higher (11) with an unknown store is refused and left unchanged', async ({ page }) => {
  await page.goto('./');
  await expect(page.getByTestId('today-date')).toBeVisible(); // the app creates its v1 database
  await page.goto(STATIC);
  // add an unknown store the way a different build would (version + 1 at native level, then re-check at the same version)
  const v = await page.evaluate(async () => new Promise<number>((res) => { const r = indexedDB.open('weight'); r.onsuccess = () => { const n = r.result.version; r.result.close(); res(n); }; }));
  expect(v).toBe(10);
  await createRaw(page, 11, 'unknownStore');
  const before = await rawState(page);
  await page.goto('./');
  await expect(page.getByTestId('recovery-screen')).toBeVisible();
  await page.goto(STATIC);
  expect(await rawState(page)).toBe(before);
});

test('P31-01: when another tab restores a backup, open app tabs reload (the restoring tab itself does not: app.spec BAK-01/02)', async ({ context }) => {
  const a = await context.newPage(), b = await context.newPage(), sender = await context.newPage();
  for (const p of [a, b]) { await p.goto('./?e2e'); await expect(p.getByTestId('today-date')).toBeVisible(); await p.evaluate(() => { (window as unknown as { __mark: number }).__mark = 1; }); }
  await sender.goto(STATIC);
  const reloads = [a.waitForEvent('load'), b.waitForEvent('load')];
  // the message restoreBackup broadcasts from the restoring tab
  await sender.evaluate(() => { const ch = new BroadcastChannel('weight-data'); ch.postMessage({ type: 'restored', from: 'restoring-tab' }); ch.close(); });
  await Promise.all(reloads);
  for (const p of [a, b]) expect(await p.evaluate(() => (window as unknown as { __mark?: number }).__mark)).toBeUndefined();
});
