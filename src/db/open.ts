/**
 * Opening the database safely (FND-03, BAK-05, PWA-03 AC3, BR-DATA-05):
 *  1. Read the on-disk version without upgrading.
 *  2. If an upgrade is pending, export every store to the separate snapshot DB first.
 *  3. Open with the current schema. If the upgrade throws, IndexedDB aborts the version-change transaction,
 *     so the DB stays at the old version, and the caller shows the recovery screen.
 */
import Dexie from 'dexie';
import { WeightDB, SnapshotDB, DB_NAME, SNAPSHOT_DB_NAME, SCHEMA_VERSIONS, type SchemaVersion } from './schema';
import { nowIso } from '../domain/dates';
import { uuidv7 } from '../domain/uuid';

export type OpenResult =
  | { ok: true; db: WeightDB; upgradedFrom: number | null; snapshotId: string | null }
  | { ok: false; error: Error; onDiskVersion: number; snapshotId: string | null };

/**
 * P31-02: the database on this device was written by a build this app does not support. Nothing was opened for
 * writing and nothing was changed.
 *  - 'newer'     its IndexedDB version is higher than this build's (a newer app version wrote it);
 *  - 'structure' same version, but its stores or indexes differ from this build's schema;
 *  - 'changed'   another tab changed the database's version while this app was running.
 */
export class IncompatibleDatabaseError extends Error {
  constructor(readonly kind: 'newer' | 'structure' | 'changed', readonly foundNativeVersion: number, readonly expectedNativeVersion: number, readonly differences: string[] = []) {
    super(kind === 'newer'
      ? `The data on this device was saved by a newer version of Weight (database version ${foundNativeVersion / 10}, this app supports ${expectedNativeVersion / 10}). It has not been changed.`
      : kind === 'structure'
        ? `The database on this device has a structure this version of Weight does not recognise (${differences.slice(0, 3).join('; ')}). It has not been changed.`
        : 'Weight was updated in another tab while this one was open. This tab stopped using the data so nothing is overwritten.');
  }
}

export interface StoreShape { keyPath: string | string[] | null; autoIncrement: boolean; indexes: Record<string, { keyPath: string | string[]; unique: boolean; multiEntry: boolean }> }

/** P31-02: the IndexedDB structure Dexie creates for a store spec map (same rules as Dexie's own parser). */
export function expectedShape(stores: Record<string, string | null>): Record<string, StoreShape> {
  const kp = (x: string): string | string[] => (x.startsWith('[') ? x.slice(1, -1).split('+').map((p) => p.trim()) : x);
  const out: Record<string, StoreShape> = {};
  for (const [name, spec] of Object.entries(stores)) {
    if (spec === null) continue;
    const parts = spec.split(',').map((p) => p.trim());
    const primary = parts[0] ?? '';
    const pk = primary.replace(/^(\+\+|&|\*)+/, '');
    const indexes: StoreShape['indexes'] = {};
    for (const p of parts.slice(1)) {
      if (!p) continue;
      const nm = p.replace(/^(&|\*)+/, '');
      indexes[nm] = { keyPath: kp(nm), unique: p.startsWith('&'), multiEntry: p.startsWith('*') };
    }
    out[name] = { keyPath: pk ? kp(pk) : null, autoIncrement: primary.startsWith('++'), indexes };
  }
  return out;
}

/** Stores of a schema version list merged up to `version` (later versions change or remove (null) stores). */
function storesAt(versions: SchemaVersion[], version: number): Record<string, string | null> {
  const merged: Record<string, string | null> = {};
  for (const v of versions) if (v.version <= version) for (const [k, spec] of Object.entries(v.stores)) { if (spec === null) delete merged[k]; else merged[k] = spec; }
  return merged;
}

const idbFactory = (): IDBFactory => (Dexie.dependencies.indexedDB ?? indexedDB) as IDBFactory;

/** Why the guarded factory refused an open (P31-02 race); read by openDatabase to report the refusal. */
export interface OpenGate { refused: string | null }

/**
 * P31-02 race: the ONLY IndexedDB factory this build's main database is opened with. Every open Dexie issues passes here:
 *  - an open WITHOUT a version (Dexie's fallback after VersionError) is refused – it could open a newer database;
 *  - an open at any version other than this build's native target is refused – Dexie's "schema patch" (version + 1);
 *  - a version-change transaction that starts from any version not in `allowedOld` is aborted before Dexie's upgrade
 *    code runs, so nothing it would create can commit (fresh creation is 0; a supported upgrade is the version that
 *    was inspected and snapshotted).
 * Because IndexedDB itself enforces these at the moment of the real open, a database changed by another connection
 * after inspection can no longer be opened for writing or modified by this build.
 */
export function guardedFactory(nativeTarget: number, allowedOld: ReadonlySet<number>, gate: OpenGate, base: IDBFactory = idbFactory()): IDBFactory {
  const refuse = (why: string): never => { gate.refused = why; throw new Error(`P31-02: refused to open the database (${why})`); };
  const open = (name: string, version?: number): IDBOpenDBRequest => {
    if (version === undefined) return refuse('open without a version');
    if (version !== nativeTarget) return refuse(`open at version ${version / 10}, this build opens only ${nativeTarget / 10}`);
    const req = base.open(name, version);
    req.addEventListener('upgradeneeded', (e) => {
      const old = (e as IDBVersionChangeEvent).oldVersion;
      if (allowedOld.has(old)) return;
      gate.refused = `upgrade from unexpected version ${old / 10}`;
      e.stopImmediatePropagation();
      req.transaction?.abort();
    });
    return req;
  };
  return {
    open: open as IDBFactory['open'],
    deleteDatabase: (name: string) => base.deleteDatabase(name),
    cmp: (a: unknown, b: unknown) => base.cmp(a, b),
    databases: () => base.databases(),
  } as IDBFactory;
}

/** Reads the structure of an open native connection (read-only). */
function shapeOf(idb: IDBDatabase): Record<string, StoreShape> {
  const names = [...idb.objectStoreNames];
  const out: Record<string, StoreShape> = {};
  if (!names.length) return out;
  const tx = idb.transaction(names, 'readonly');
  for (const n of names) {
    const os = tx.objectStore(n);
    const indexes: StoreShape['indexes'] = {};
    for (const i of [...os.indexNames]) { const ix = os.index(i); indexes[i] = { keyPath: ix.keyPath as string | string[], unique: ix.unique, multiEntry: ix.multiEntry }; }
    out[n] = { keyPath: os.keyPath as string | string[] | null, autoIncrement: os.autoIncrement, indexes };
  }
  return out;
}

/** Differences between a found and an expected structure ([] = identical). */
export function shapeDifferences(found: Record<string, StoreShape>, expected: Record<string, StoreShape>): string[] {
  const d: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const s of Object.keys(found)) if (!(s in expected)) d.push(`unknown store ${s}`);
  for (const [s, e] of Object.entries(expected)) {
    const f = found[s];
    if (!f) { d.push(`missing store ${s}`); continue; }
    if (!same(f.keyPath, e.keyPath) || f.autoIncrement !== e.autoIncrement) d.push(`store ${s} has a different key`);
    for (const i of Object.keys(f.indexes)) if (!(i in e.indexes)) d.push(`unknown index ${s}.${i}`);
    for (const [i, x] of Object.entries(e.indexes)) {
      const y = f.indexes[i];
      if (!y) d.push(`missing index ${s}.${i}`);
      else if (!same(y.keyPath, x.keyPath) || y.unique !== x.unique || y.multiEntry !== x.multiEntry) d.push(`index ${s}.${i} differs`);
    }
  }
  return d;
}

/**
 * P31-02: opens a native connection WITHOUT a version (never upgrades). Returns null if the database does not exist (the
 * creation that indexedDB.open would start is aborted, so nothing is created). While this connection stays open no other
 * tab can change the database's version, so what it shows stays true until it is closed.
 */
function openGuard(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let creating = false;
    const req = idbFactory().open(name);
    req.onupgradeneeded = () => { creating = true; req.transaction?.abort(); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = (e) => { if (creating) { e.preventDefault(); resolve(null); } else reject(req.error); };
    req.onblocked = () => undefined;
  });
}

/** Version currently stored on disk (0 = no database). Dexie reports version ×10 for native versions; it normalises it. */
export async function onDiskVersion(name = DB_NAME): Promise<number> {
  if (!(await Dexie.exists(name))) return 0;
  const probe = new Dexie(name);
  try {
    await probe.open(); // dynamic mode – opens the existing schema without changes
    return probe.verno;
  } finally {
    probe.close();
  }
}

/**
 * Raw export of every store of an existing database, schema-agnostic. P31-01: all stores are read in ONE read-only
 * transaction, so the copy is a consistent point in time even while another tab is writing.
 */
export async function exportRaw(name = DB_NAME): Promise<{ version: number; data: Record<string, unknown[]> }> {
  const probe = new Dexie(name);
  await probe.open();
  try {
    const data: Record<string, unknown[]> = {};
    if (probe.tables.length) {
      await probe.transaction('r', probe.tables, async () => {
        for (const t of probe.tables) data[t.name] = await t.toArray();
      });
    }
    return { version: probe.verno, data };
  } finally {
    probe.close();
  }
}

/**
 * Saves a recovery copy. `pre` (P31-01): data the caller has already read in one consistent transaction – the copy is
 * then exactly the state the caller checked, not a later re-read.
 */
export async function takeSnapshot(reason: string, toVersion: number, name = DB_NAME, snapName = SNAPSHOT_DB_NAME, pre?: { version: number; data: Record<string, unknown[]> }): Promise<string> {
  const raw = pre ?? (await exportRaw(name));
  const id = newSnapshotId();
  await writeSnapshot({ id, createdAt: nowIso(), fromVersion: raw.version, toVersion, reason, data: raw.data }, snapName);
  return id;
}

/** P31-01: collision-safe snapshot id (time-ordered UUIDv7 with random bits – two in the same millisecond differ). */
export const newSnapshotId = () => `snap_${uuidv7()}`;

/** Writes (or re-writes, idempotently) one snapshot. Never removes another one – retention runs only after success. */
export async function writeSnapshot(row: { id: string; createdAt: string; fromVersion: number; toVersion: number; reason: string; data: Record<string, unknown[]> }, snapName = SNAPSHOT_DB_NAME): Promise<void> {
  const snap = new SnapshotDB(snapName);
  try {
    await snap.snapshots.put(row);
    if (!(await snap.snapshots.get(row.id))) throw new Error('The recovery copy could not be saved.');
  } finally { snap.close(); }
}

/** Keeps the `keep` most recent snapshots. Called only after an operation that needed its snapshot has succeeded. */
export async function pruneSnapshots(keep = 3, snapName = SNAPSHOT_DB_NAME): Promise<void> {
  const snap = new SnapshotDB(snapName);
  try {
    const all = await snap.snapshots.orderBy('createdAt').reverse().toArray();
    const order = all.sort((a, b) => (a.createdAt === b.createdAt ? b.id.localeCompare(a.id) : b.createdAt.localeCompare(a.createdAt))).map((x) => x.id);
    if (order.length > keep) await snap.snapshots.bulkDelete(order.slice(keep));
  } finally { snap.close(); }
}

/** Removes one snapshot. */
export async function deleteSnapshot(id: string, snapName = SNAPSHOT_DB_NAME): Promise<void> {
  const snap = new SnapshotDB(snapName);
  try { await snap.snapshots.delete(id); } finally { snap.close(); }
}

/**
 * P31-01: a restore writes its recovery copy (the exact rows it replaced) into the main database's kv store INSIDE the
 * replacement transaction, under this key; afterwards it is moved to the snapshot database. If the app stops in between,
 * the next start-up (maintenance) moves it. Excluded from backups.
 */
export const PENDING_SNAPSHOT_KEY = 'pendingRecoverySnapshot';

/** Moves a pending recovery copy to the snapshot database, then applies retention. Returns its id, or null if none. */
export async function finalizePendingSnapshot(db: WeightDB, snapName = SNAPSHOT_DB_NAME): Promise<string | null> {
  const p = (await db.kv.get(PENDING_SNAPSHOT_KEY))?.value as { id: string; createdAt: string; fromVersion: number; toVersion: number; reason: string; data: Record<string, unknown[]> } | undefined;
  if (!p) return null;
  await writeSnapshot(p, snapName);                      // idempotent: same id if this runs twice
  await db.transaction('rw', db.kv, async () => {
    const cur = (await db.kv.get(PENDING_SNAPSHOT_KEY))?.value as { id?: string } | undefined;
    if (cur?.id === p.id) await db.kv.delete(PENDING_SNAPSHOT_KEY);
  });
  await pruneSnapshots(3, snapName);
  return p.id;
}

export async function latestSnapshot(snapName = SNAPSHOT_DB_NAME) {
  if (!(await Dexie.exists(snapName))) return null;
  const snap = new SnapshotDB(snapName);
  try {
    return (await snap.snapshots.orderBy('createdAt').last()) ?? null;
  } finally {
    snap.close();
  }
}

/**
 * Restore the latest snapshot: recreate the main DB at the snapshot's original version and write the data back.
 * The original schema of that version is taken from SCHEMA_VERSIONS (or the test-provided list).
 */
export async function restoreLatestSnapshot(name = DB_NAME, snapName = SNAPSHOT_DB_NAME, versions: SchemaVersion[] = SCHEMA_VERSIONS): Promise<number> {
  const snap = await latestSnapshot(snapName);
  if (!snap) throw new Error('No snapshot available');
  await Dexie.delete(name);
  const keep = versions.filter((v) => v.version <= snap.fromVersion).map((v) => ({ ...v, upgrade: undefined }));
  const db = new WeightDB(name, keep);
  await db.open();
  let n = 0;
  try {
    await db.transaction('rw', db.tables, async () => {
      for (const [store, rows] of Object.entries(snap.data)) {
        const t = db.tables.find((x) => x.name === store);
        if (t && rows.length) {
          await t.bulkPut(rows as never[]);
          n += rows.length;
        }
      }
    });
  } finally {
    db.close();
  }
  return n;
}

export interface OpenOptions {
  /** P31-02: another tab changed the database's version while this one was open; this tab has closed its connection. */
  onVersionChange?: (error: IncompatibleDatabaseError) => void;
}

/**
 * P31-02: refuses, before anything can write, a database this build does not support (higher version, or same version
 * with a different structure) – Dexie would otherwise open a higher version unversioned and "patch" missing stores.
 * A native guard connection is held from the check until Dexie has opened, so no other tab can change the version in
 * between; afterwards a version change by another tab closes this connection for good (no automatic reopen).
 */
export async function openDatabase(name = DB_NAME, versions: SchemaVersion[] = SCHEMA_VERSIONS, snapName = SNAPSHOT_DB_NAME, o: OpenOptions = {}): Promise<OpenResult> {
  const target = versions[versions.length - 1].version;
  const nativeTarget = Math.round(target * 10);
  const refuse = (error: Error, found: number): OpenResult => ({ ok: false, error, onDiskVersion: found / 10, snapshotId: null });
  let guard = await openGuard(name);
  const foundNative = guard?.version ?? 0;
  // Another tab asking to change the version while we start: give way at once (holding the guard would deadlock its
  // upgrade and our open), and abandon this start-up – a reload then sees the new version and refuses it cleanly.
  let raced = false;
  let db: WeightDB | null = null;
  if (guard) guard.onversionchange = () => { raced = true; guard?.close(); db?.close({ disableAutoOpen: true }); };
  if (guard) {
    if (foundNative > nativeTarget) { guard.close(); return refuse(new IncompatibleDatabaseError('newer', foundNative, nativeTarget), foundNative); }
    const known = versions.find((v) => Math.round(v.version * 10) === foundNative);
    const diffs = known ? shapeDifferences(shapeOf(guard), expectedShape(storesAt(versions, known.version))) : [`unknown database version ${foundNative / 10}`];
    if (diffs.length) { guard.close(); return refuse(new IncompatibleDatabaseError('structure', foundNative, nativeTarget, diffs), foundNative); }
    if (foundNative < nativeTarget) { guard.close(); guard = null; } // a supported upgrade needs the version change
  }
  const disk = foundNative / 10;
  let snapshotId: string | null = null;
  if (disk > 0 && disk < target) {
    snapshotId = await takeSnapshot(`schema upgrade v${disk} → v${target}`, target, name, snapName);
  }
  // fresh creation (0) is allowed only if nothing existed; a supported upgrade only from the inspected (snapshotted) version
  const allowedOld = new Set<number>(foundNative > 0 && foundNative < nativeTarget ? [0, foundNative] : foundNative === 0 ? [0] : []);
  const gate: OpenGate = { refused: null };
  db = new WeightDB(name, versions, guardedFactory(nativeTarget, allowedOld, gate));
  const changed = () => refuse(new IncompatibleDatabaseError('changed', foundNative, nativeTarget, gate.refused ? [gate.refused] : []), foundNative);
  if (raced) return changed();
  try {
    await db.open();
    if (raced) { db.close({ disableAutoOpen: true }); return changed(); }
    const idb = db.backendDB();
    const after = shapeDifferences(shapeOf(idb), expectedShape(storesAt(versions, target)));
    if (idb.version !== nativeTarget || after.length) {
      db.close({ disableAutoOpen: true });
      return refuse(new IncompatibleDatabaseError(idb.version > nativeTarget ? 'newer' : 'structure', idb.version, nativeTarget, after), idb.version);
    }
    if (snapshotId) await pruneSnapshots(3, snapName); // retention only after the upgrade it protected has succeeded
    db.on('versionchange', () => {
      db.close({ disableAutoOpen: true });
      o.onVersionChange?.(new IncompatibleDatabaseError('changed', nativeTarget, nativeTarget));
      return false;
    });
    return { ok: true, db, upgradedFrom: disk > 0 && disk < target ? disk : null, snapshotId };
  } catch (e) {
    db.close({ disableAutoOpen: true });
    if (raced || gate.refused) return changed();
    return { ok: false, error: e instanceof Error ? e : new Error(String(e)), onDiskVersion: disk, snapshotId };
  } finally {
    guard?.close();
  }
}
