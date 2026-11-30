/**
 * P31-02 race (Codex independent review of 0948fe7): another connection creates, upgrades or recreates the database
 * BETWEEN this build's initial inspection and its writable open. Expected outcomes, defined independently of the code:
 *
 *   INV-R2-1  the app never modifies a database it does not support, even when it changes concurrently: native version,
 *             store names, index definitions and every record are identical before and after the refused start-up
 *             (compared through raw IndexedDB, not Dexie) – in particular no "patch" to version + 1 and no added stores.
 *   INV-R2-2  start-up is refused (ok:false, IncompatibleDatabaseError) – a recovery screen after a mutation is a failure.
 *   INV-R2-3  supported paths still work: existing database, fresh installation, and a supported upgrade (with snapshot).
 *
 * The race is injected deterministically: the first writable open of the database (the one carrying this build's native
 * version) is intercepted and, before it is issued, a competing connection performs its change; IndexedDB queues the
 * app's open behind it, exactly as when another tab acts in that window.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { WeightDB, SCHEMA_V1, SCHEMA_VERSIONS, type SchemaVersion } from '../../src/db/schema';
import { openDatabase, IncompatibleDatabaseError, expectedShape } from '../../src/db/open';
import { dataRevision } from '../../src/db/revision';

let n = 0;
const fresh = () => `t-p31-race-${++n}-${Math.random().toString(36).slice(2)}`;
const NATIVE = 10;
const factory = indexedDB as IDBFactory & { open: IDBFactory['open'] };
const realOpen = factory.open.bind(factory);
afterEach(() => { factory.open = realOpen; });

async function rawState(name: string) {
  const exists = (await indexedDB.databases()).some((d) => d.name === name);
  if (!exists) return { exists: false as const };
  const idb: IDBDatabase = await new Promise((res, rej) => { const r = realOpen(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  try {
    const names = [...idb.objectStoreNames].sort();
    const shape: Record<string, unknown> = {}; const data: Record<string, unknown[]> = {};
    if (names.length) {
      const tx = idb.transaction(names, 'readonly');
      await Promise.all(names.map((s) => new Promise<void>((res, rej) => {
        const os = tx.objectStore(s);
        shape[s] = { keyPath: os.keyPath, autoIncrement: os.autoIncrement, indexes: [...os.indexNames].sort().map((i) => { const ix = os.index(i); return [i, ix.keyPath, ix.unique, ix.multiEntry]; }) };
        const r = os.getAll(); r.onsuccess = () => { data[s] = r.result; res(); }; r.onerror = () => rej(r.error);
      })));
    }
    return { exists: true as const, version: idb.version, names, shape: JSON.stringify(shape), revision: dataRevision(data) };
  } finally { idb.close(); }
}

/** A competing connection's change, run to completion with raw IndexedDB. */
function competitorUpgrade(name: string, version: number, stores: string[]): Promise<void> {
  return new Promise((res, rej) => {
    const r = realOpen(name, version);
    r.onupgradeneeded = () => { for (const s of stores) { if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s, { keyPath: 'id' }).put({ id: `${s}-1`, marker: 'competitor' }); } };
    r.onsuccess = () => { r.result.close(); res(); };
    r.onerror = () => rej(r.error);
  });
}
const competitorDelete = (name: string) => new Promise<void>((res, rej) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = () => res(); r.onerror = () => rej(r.error); });

/** Intercepts the app's first open carrying a version (Dexie's writable open) and runs `race` just before it. */
function raceBeforeWritableOpen(name: string, race: () => void) {
  let fired = false;
  factory.open = ((dbName: string, version?: number) => {
    if (!fired && dbName === name && version !== undefined) { fired = true; race(); }
    return version === undefined ? realOpen(dbName) : realOpen(dbName, version);
  }) as IDBFactory['open'];
}

async function supported(name: string) {
  const db = new WeightDB(name); await db.open(); await db.kv.put({ key: 'mine', value: 1 }); db.close();
}

describe('P31-02 race – concurrent changes between inspection and writable open never modify the database', () => {
  it('Codex reproduction: another connection upgrades 10 → 99 (with a new store) after inspection → refused, stays at 99, no store added', async () => {
    const name = fresh(); await supported(name);
    let done: Promise<void> = Promise.resolve();
    raceBeforeWritableOpen(name, () => { done = competitorUpgrade(name, 99, ['future']); });
    const r = await openDatabase(name, SCHEMA_VERSIONS, `${name}-snap`);
    await done; factory.open = realOpen;
    const after = await rawState(name);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBeInstanceOf(IncompatibleDatabaseError);
    expect(after.exists && after.version).toBe(99);          // not patched to 100
    expect(after.exists && after.names).toContain('future');
    // reference: exactly what the competitor alone produces
    const ref = fresh(); await supported(ref); await competitorUpgrade(ref, 99, ['future']);
    const refState = await rawState(ref);
    expect(after.exists && after.shape).toBe(refState.exists && refState.shape);
  });

  it('concurrent creation of a higher-version database during a fresh install → refused, the other database unchanged', async () => {
    const name = fresh();
    let done: Promise<void> = Promise.resolve();
    raceBeforeWritableOpen(name, () => { done = competitorUpgrade(name, 120, ['otherApp']); });
    const r = await openDatabase(name, SCHEMA_VERSIONS, `${name}-snap`);
    await done; factory.open = realOpen;
    const after = await rawState(name);
    expect(r.ok).toBe(false);
    expect(after.exists && after.version).toBe(120);
    expect(after.exists && after.names).toEqual(['otherApp']);
  });

  it('deletion and recreation at a higher version during start-up → refused, recreated database unchanged', async () => {
    const name = fresh(); await supported(name);
    let done: Promise<void> = Promise.resolve();
    raceBeforeWritableOpen(name, () => { done = competitorDelete(name).then(() => competitorUpgrade(name, 50, ['x'])); });
    const r = await openDatabase(name, SCHEMA_VERSIONS, `${name}-snap`);
    await done; factory.open = realOpen;
    const after = await rawState(name);
    expect(r.ok).toBe(false);
    expect(after.exists && after.version).toBe(50);
    expect(after.exists && after.names).toEqual(['x']);
  });

  it('deletion and recreation at the SAME native version with a different structure → refused, unchanged', async () => {
    const name = fresh(); await supported(name);
    let done: Promise<void> = Promise.resolve();
    raceBeforeWritableOpen(name, () => { done = competitorDelete(name).then(() => competitorUpgrade(name, NATIVE, ['alien'])); });
    const r = await openDatabase(name, SCHEMA_VERSIONS, `${name}-snap`);
    await done; factory.open = realOpen;
    const after = await rawState(name);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBeInstanceOf(IncompatibleDatabaseError);
    expect(after.exists && after.version).toBe(NATIVE);
    expect(after.exists && after.names).toEqual(['alien']);   // no Dexie store added, no version bump
  });

  it('an unsupported higher native version present from the start → refused, identical (raw compare)', async () => {
    const name = fresh(); await competitorUpgrade(name, 99, ['future']);
    const before = await rawState(name);
    const r = await openDatabase(name, SCHEMA_VERSIONS, `${name}-snap`);
    expect(r.ok).toBe(false);
    expect(await rawState(name)).toEqual(before);
  });

  it('same-version incompatible structure present from the start → refused, identical', async () => {
    const name = fresh(); await competitorUpgrade(name, NATIVE, ['alien']);
    const before = await rawState(name);
    const r = await openDatabase(name, SCHEMA_VERSIONS, `${name}-snap`);
    expect(r.ok).toBe(false);
    expect(await rawState(name)).toEqual(before);
  });

  it('INV-R2-3: existing supported database and fresh installation still open normally', async () => {
    const a = fresh(); await supported(a);
    const ra = await openDatabase(a, SCHEMA_VERSIONS, `${a}-snap`);
    expect(ra.ok).toBe(true);
    if (ra.ok) { expect((await ra.db.kv.get('mine'))?.value).toBe(1); ra.db.close(); }
    const b = fresh();
    const rb = await openDatabase(b, SCHEMA_VERSIONS, `${b}-snap`);
    expect(rb.ok).toBe(true);
    if (rb.ok) { expect(rb.db.backendDB().version).toBe(NATIVE); expect([...rb.db.backendDB().objectStoreNames].sort()).toEqual(Object.keys(expectedShape(SCHEMA_V1)).sort()); rb.db.close(); }
  });

  it('INV-R2-3: a supported upgrade (v1 → v2 test schema) still runs, with a snapshot, and keeps data', async () => {
    const name = fresh(); await supported(name);
    const v2: SchemaVersion[] = [...SCHEMA_VERSIONS, { version: 2, stores: { extraTest: 'id' } }];
    const r = await openDatabase(name, v2, `${name}-snap`);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.upgradedFrom).toBe(1); expect(r.snapshotId).not.toBeNull();
      expect(r.db.backendDB().version).toBe(20);
      expect((await r.db.kv.get('mine'))?.value).toBe(1);
      r.db.close();
    }
  });

  it('a concurrent upgrade racing a supported upgrade → refused, competitor result unchanged, no patch', async () => {
    const name = fresh(); await supported(name);
    const v2: SchemaVersion[] = [...SCHEMA_VERSIONS, { version: 2, stores: { extraTest: 'id' } }];
    let done: Promise<void> = Promise.resolve();
    raceBeforeWritableOpen(name, () => { done = competitorUpgrade(name, 90, ['future']); });
    const r = await openDatabase(name, v2, `${name}-snap`);
    await done; factory.open = realOpen;
    const after = await rawState(name);
    expect(r.ok).toBe(false);
    expect(after.exists && after.version).toBe(90);
    expect(after.exists && after.names).not.toContain('extraTest');
  });
});
