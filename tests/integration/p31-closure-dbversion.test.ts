/**
 * P31-02 (independent closure review): this build must never open and modify a database it does not support.
 * Expected outcomes, defined independently of the implementation:
 *
 *   INV-V1  a database with a higher native IndexedDB version than this build's (Dexie version × 10) is refused before
 *           the app can write: openDatabase returns ok:false with an IncompatibleDatabaseError of kind 'newer'.
 *   INV-V2  a database at this build's version whose stores or indexes differ from this build's schema is refused
 *           (kind 'structure'), instead of being "patched" by Dexie.
 *   INV-V3  a refused database is left byte-for-byte as it was: native version, store names, index definitions and every
 *           record (compared through a raw IndexedDB read, not through Dexie).
 *   INV-V4  the supported current schema still opens, with or without other open connections.
 *   INV-V5  if another connection upgrades the database while this app has it open, this app closes its connection and
 *           does not reopen it (no automatic patch); the other connection's upgrade completes untouched.
 */
import { describe, it, expect } from 'vitest';
import { WeightDB, SCHEMA_V1, SCHEMA_VERSIONS, type SchemaVersion } from '../../src/db/schema';
import { openDatabase, IncompatibleDatabaseError, expectedShape } from '../../src/db/open';
import { dataRevision } from '../../src/db/revision';

let n = 0;
const fresh = () => `t-p31-ver-${++n}-${Math.random().toString(36).slice(2)}`;
const snapOf = (name: string) => `${name}-snap`;

/** Raw IndexedDB view of a database: version, store and index definitions, and a revision of every record. */
async function rawState(name: string) {
  const idb: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); r.onupgradeneeded = () => rej(new Error('database did not exist')); });
  try {
    const names = [...idb.objectStoreNames].sort();
    const shape: Record<string, unknown> = {};
    const data: Record<string, unknown[]> = {};
    if (names.length) {
      const tx = idb.transaction(names, 'readonly');
      await Promise.all(names.map((s) => new Promise<void>((res, rej) => {
        const os = tx.objectStore(s);
        shape[s] = { keyPath: os.keyPath, autoIncrement: os.autoIncrement, indexes: [...os.indexNames].sort().map((i) => { const ix = os.index(i); return [i, ix.keyPath, ix.unique, ix.multiEntry]; }) };
        const r = os.getAll(); r.onsuccess = () => { data[s] = r.result; res(); }; r.onerror = () => rej(r.error);
      })));
    }
    return { version: idb.version, names, shape, revision: dataRevision(data) };
  } finally { idb.close(); }
}

/** Creates a database with raw IndexedDB at an exact native version, with the given stores (and one record each). */
async function rawCreate(name: string, version: number, stores: Record<string, { keyPath: string | string[]; indexes?: [string, string | string[], boolean?, boolean?][] }>) {
  const idb: IDBDatabase = await new Promise((res, rej) => {
    const r = indexedDB.open(name, version);
    r.onupgradeneeded = () => {
      for (const [s, d] of Object.entries(stores)) {
        const os = r.result.createObjectStore(s, { keyPath: d.keyPath });
        for (const [iname, kp, unique, multi] of d.indexes ?? []) os.createIndex(iname, kp, { unique: !!unique, multiEntry: !!multi });
      }
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const names = Object.keys(stores);
  const tx = idb.transaction(names, 'readwrite');
  for (const s of names) { const kp = stores[s].keyPath; const rec: Record<string, unknown> = { marker: `raw-${s}` }; for (const k of Array.isArray(kp) ? kp : [kp]) rec[k] = `${s}-1`; tx.objectStore(s).put(rec); }
  await new Promise<void>((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
  idb.close();
}

/** The v1 stores exactly as this build defines them, as raw definitions (derived from the schema's own parser). */
const v1Raw = () => Object.fromEntries(Object.entries(expectedShape(SCHEMA_V1)).map(([s, d]) => [s, { keyPath: d.keyPath as string | string[], indexes: Object.entries(d.indexes).map(([i, x]) => [i, x.keyPath, x.unique, x.multiEntry] as [string, string | string[], boolean, boolean]) }]));

describe('P31-02 – incompatible database versions are refused without changes', () => {
  it('INV-V4: the supported schema opens (fresh, again, and with another tab connected)', async () => {
    const name = fresh();
    const r1 = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name));
    expect(r1.ok).toBe(true);
    if (r1.ok) { await r1.db.kv.put({ key: 'm', value: 1 }); r1.db.close(); }
    const other = new WeightDB(name); await other.open();
    const before = await rawState(name);
    const r2 = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name));
    expect(r2.ok).toBe(true);
    if (r2.ok) { expect((await r2.db.kv.get('m'))?.value).toBe(1); r2.db.close(); }
    expect((await rawState(name)).version).toBe(before.version);
    other.close();
  });

  it('the shape parser matches what Dexie itself creates for the v1 schema', async () => {
    const name = fresh();
    const r = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name));
    if (!r.ok) throw r.error; r.db.close();
    const raw = await rawState(name);
    const exp = Object.fromEntries(Object.entries(expectedShape(SCHEMA_V1)).map(([s, d]) => [s, { keyPath: d.keyPath, autoIncrement: d.autoIncrement, indexes: Object.entries(d.indexes).sort(([a], [b]) => (a < b ? -1 : 1)).map(([i, x]) => [i, x.keyPath, x.unique, x.multiEntry]) }]));
    expect(raw.shape).toEqual(exp);
    expect(raw.version).toBe(10);
  });

  it('INV-V1/V3: a future Dexie schema (v2: extra store and index, with data) is refused and left unchanged', async () => {
    const name = fresh();
    const v2: SchemaVersion[] = [...SCHEMA_VERSIONS, { version: 2, stores: { ...SCHEMA_V1, sessions: `${SCHEMA_V1.sessions}, future`, notes: 'id' } }];
    const newer = new WeightDB(name, v2); await newer.open();
    await newer.table('notes').put({ id: 'n1', text: 'written by a newer build' });
    await newer.kv.put({ key: 'futureKey', value: { nested: [1, 2] } });
    newer.close();
    const before = await rawState(name);
    expect(before.version).toBe(20);
    const r = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name));
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.error).toBeInstanceOf(IncompatibleDatabaseError); expect((r.error as IncompatibleDatabaseError).kind).toBe('newer'); }
    expect(await rawState(name)).toEqual(before);
  });

  it('INV-V1/V3: a higher native version holding only an unknown store (native 21) is refused and left unchanged', async () => {
    const name = fresh();
    await rawCreate(name, 21, { futureOnly: { keyPath: 'id' } });
    const before = await rawState(name);
    const r = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name));
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r.error as IncompatibleDatabaseError).kind).toBe('newer');
    expect(await rawState(name)).toEqual(before);
  });

  it('INV-V2/V3: same version (native 10) with an unknown extra store is refused and left unchanged', async () => {
    const name = fresh();
    await rawCreate(name, 10, { ...v1Raw(), unknownStore: { keyPath: 'id' } });
    const before = await rawState(name);
    const r = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name));
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r.error as IncompatibleDatabaseError).kind).toBe('structure');
    expect(await rawState(name)).toEqual(before);
  });

  it('INV-V2/V3: same version with a missing store is refused – not patched to native 11', async () => {
    const name = fresh();
    const stores = v1Raw(); delete (stores as Record<string, unknown>).recoveryLogs;
    await rawCreate(name, 10, stores);
    const before = await rawState(name);
    const r = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name));
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r.error as IncompatibleDatabaseError).kind).toBe('structure');
    expect(await rawState(name)).toEqual(before);
  });

  it('INV-V2/V3: same version with an unknown index is refused and left unchanged', async () => {
    const name = fresh();
    const stores = v1Raw(); stores.sessions.indexes!.push(['futureIndex', 'futureField', false, false]);
    await rawCreate(name, 10, stores);
    const before = await rawState(name);
    const r = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name));
    expect(r.ok).toBe(false);
    expect(await rawState(name)).toEqual(before);
  });

  it('INV-V3: a refused database with another tab connected stays unchanged', async () => {
    const name = fresh();
    const v2: SchemaVersion[] = [...SCHEMA_VERSIONS, { version: 2, stores: { ...SCHEMA_V1, notes: 'id' } }];
    const newer = new WeightDB(name, v2); await newer.open(); await newer.table('notes').put({ id: 'n1' });
    const before = await rawState(name);
    const r = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name));
    expect(r.ok).toBe(false);
    expect(await rawState(name)).toEqual(before);
    newer.close();
  });

  it('INV-V5: another tab upgrading while this app is open → this app closes, never reopens or patches', async () => {
    const name = fresh();
    let changed = 0;
    const r = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name), { onVersionChange: () => { changed++; } });
    if (!r.ok) throw r.error;
    await r.db.kv.put({ key: 'old', value: 1 });
    const v2: SchemaVersion[] = [...SCHEMA_VERSIONS, { version: 2, stores: { ...SCHEMA_V1, recoveryLogs: null, notes: 'id' } }];
    const newer = new WeightDB(name, v2); await newer.open(); // would be blocked forever if the old tab kept its connection
    expect(changed).toBe(1);
    await expect(r.db.kv.get('old')).rejects.toThrow();
    newer.close();
    const after = await rawState(name);
    expect(after.version).toBe(20); // not 21: nothing patched the store this build expects (recoveryLogs) back in
    expect(after.names).not.toContain('recoveryLogs');
  });

  it('INV-V5: an upgrade racing the start-up check ends either refused or open-then-closed – never patched', async () => {
    const name = fresh();
    const r0 = await openDatabase(name, SCHEMA_VERSIONS, snapOf(name)); if (!r0.ok) throw r0.error; r0.db.close();
    const v2: SchemaVersion[] = [...SCHEMA_VERSIONS, { version: 2, stores: { ...SCHEMA_V1, recoveryLogs: null, notes: 'id' } }];
    const newer = new WeightDB(name, v2);
    const [r] = await Promise.all([openDatabase(name, SCHEMA_VERSIONS, snapOf(name), { onVersionChange: () => undefined }), newer.open()]);
    if (r.ok) { await expect(r.db.kv.get('x')).rejects.toThrow(); }
    else expect(['newer', 'changed']).toContain((r.error as IncompatibleDatabaseError).kind);
    newer.close();
    const after = await rawState(name);
    expect(after.version).toBe(20);
    expect(after.names).not.toContain('recoveryLogs');
  });
});
