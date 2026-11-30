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

/* P31-02 race (Codex review of 0948fe7): another connection creates or upgrades the database AFTER the app's start-up
   inspection and BEFORE its writable open. Injected in the page: the first versioned open of 'weight' is preceded by a
   competing upgrade, which IndexedDB completes first. The app must refuse and leave the competitor's database exactly
   as the competitor left it (no patch to version + 1, no added stores). */
async function armRace(page: Page, competitorVersion: number) {
  await page.addInitScript((cv) => {
    const f = indexedDB; const realOpen = f.open.bind(f); let fired = false;
    (f as IDBFactory & { open: IDBFactory['open'] }).open = ((name: string, version?: number) => {
      if (!fired && name === 'weight' && version !== undefined && !location.search.includes('norace')) {
        fired = true;
        const c = realOpen('weight', cv);
        c.onupgradeneeded = () => { if (!c.result.objectStoreNames.contains('raceStore')) c.result.createObjectStore('raceStore', { keyPath: 'id' }).put({ id: 'r1', marker: 'competitor' }); };
        c.onsuccess = () => c.result.close();
      }
      return version === undefined ? realOpen(name) : realOpen(name, version);
    }) as IDBFactory['open'];
  }, competitorVersion);
}

test('P31-02 race: a concurrent upgrade after inspection (existing database) is refused, nothing patched', async ({ page, context }) => {
  // the app's own v1 database is created in a separate page that is then CLOSED: a previous document of the same page
  // can stay alive in the back-forward cache with its connection open (WebKit), which would block every upgrade –
  // a different situation from the race tested here (CI run 46411549367, WebKit)
  const setup = await context.newPage();
  await setup.goto('./');
  await expect(setup.getByTestId('today-date')).toBeVisible();
  await setup.close();
  await armRace(page, 99);
  await page.goto('./');
  await expect(page.getByTestId('recovery-screen')).toBeVisible();
  await page.goto(`${STATIC}?norace`);
  const after = JSON.parse(await rawState(page));
  expect(after.version).toBe(99);                 // the competitor's version, not 100
  expect(after.names).toContain('raceStore');
  expect(after.raceStore.rows).toEqual([{ id: 'r1', marker: 'competitor' }]);
});

test('P31-02 race: a concurrent creation during a fresh install is refused, the other database untouched', async ({ page }) => {
  await armRace(page, 120);
  await page.goto('./');
  await expect(page.getByTestId('recovery-screen')).toBeVisible();
  await page.goto(`${STATIC}?norace`);
  const after = JSON.parse(await rawState(page));
  expect(after.version).toBe(120);
  expect(after.names).toEqual(['raceStore']);     // no Dexie store was added
});
