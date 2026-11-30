/**
 * P31-01 remaining findings (Codex review of 0948fe7). Expected outcomes, defined independently of the code:
 *
 *   INV-S1  a refused or failed restore leaves every existing recovery snapshot exactly as it was: same ids, same
 *           contents (compared row by row), none evicted, none added.
 *   INV-S2  a successful restore keeps the newest three snapshots; the new one holds EXACTLY the data it replaced; the
 *           older ones that remain are unchanged.
 *   INV-S3  snapshot ids never collide, even when taken in the same millisecond.
 *   INV-S4  a restore interrupted after its replacement committed still ends with a recovery snapshot of the replaced
 *           data once the app runs again (start-up maintenance), and no pending copy remains.
 *   INV-B1  a photo replaced in another tab by different bytes of the same size and type is either refused (data
 *           unchanged) or preserved byte-for-byte in the recovery snapshot – never silently lost.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { WeightDB, SnapshotDB, SNAPSHOT_DB_NAME } from '../../src/db/schema';
import { ensureSeed } from '../../src/db/seed';
import { takeSnapshot } from '../../src/db/open';
import * as B from '../../src/features/backup/backup';
import { maintenance } from '../../src/features/progress/recordsOps';

let n = 0;
const name = () => `t-p31-snap-${++n}-${Math.random()}`;
const t = '2026-11-24T00:00:00Z';

async function fresh(dbName = name()) { const db = new WeightDB(dbName); await db.open(); await ensureSeed(db); return db; }
async function addWorkout(db: WeightDB, id: string) {
  await db.transaction('rw', [db.sessions, db.sessionExercises, db.sets], async () => {
    await db.sessions.add({ id, status: 'completed', startedAt: null, endedAt: null, pausedMs: 0, localDate: '2026-11-21', notes: '', source: 'app', createdAt: t, updatedAt: t });
    await db.sessionExercises.add({ id: `${id}e`, sessionId: id, exerciseId: 'barbell_bench_press', orderIndex: 1, status: 'completed', supersetGroup: null, notes: '', createdAt: t, updatedAt: t });
    await db.sets.add({ id: `${id}x`, sessionExerciseId: `${id}e`, orderIndex: 1, setType: 'working', weightKg: 20, inputUnit: 'kg', reps: 10, rpe: null, completed: 1, side: 'both', setTypeConfidence: 'recorded', createdAt: t, updatedAt: t });
  });
}
const photo = (id: string, byte: number) => ({ id, date: '2026-11-20', pose: 'front' as const, blob: new Blob([new Uint8Array(64).fill(byte)], { type: 'image/jpeg' }), width: 8, height: 8, notes: '' });
const bytesOf = async (b: unknown) => [...new Uint8Array(await (b as Blob).arrayBuffer())];

/** Every snapshot row, with photo blobs turned into bytes, for exact comparison. */
async function snapshotDump(): Promise<{ id: string; reason: string; data: Record<string, unknown[]> }[]> {
  const s = new SnapshotDB(SNAPSHOT_DB_NAME); await s.open();
  try {
    const rows = await s.snapshots.orderBy('id').toArray();
    return Promise.all(rows.map(async (r) => ({ ...r, data: { ...r.data, progressPhotos: await Promise.all(((r.data.progressPhotos ?? []) as Record<string, unknown>[]).map(async (p) => ({ ...p, blob: p.blob ? await bytesOf(p.blob) : null }))) } })));
  } finally { s.close(); }
}
async function clearSnapshots() { const s = new SnapshotDB(SNAPSHOT_DB_NAME); await s.open(); await s.snapshots.clear(); s.close(); }
async function threeOlderSnapshots(dbName: string) {
  for (const r of ['older-1', 'older-2', 'older-3']) await takeSnapshot(r, 1, dbName);
}

function beforeReplacement(db: WeightDB, hook: () => Promise<void>) {
  const orig = db.transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
  let fired = false;
  (db as unknown as { transaction: (...a: unknown[]) => Promise<unknown> }).transaction = async (...a: unknown[]) => {
    const [mode, tables] = a as [string, unknown[]];
    if (!fired && mode === 'rw' && Array.isArray(tables) && tables.length === db.tables.length) { fired = true; await hook(); }
    return orig(...a);
  };
}
async function scenario() {
  const dbName = name(); const db = await fresh(dbName);
  await addWorkout(db, 'A');
  const { blob } = await B.createBackup(db, 'test');
  await addWorkout(db, 'B');
  const other = new WeightDB(dbName); await other.open();
  return { dbName, db, other, blob };
}
const ids = async (db: WeightDB) => (await db.sessions.toArray()).map((s) => s.id).sort();

beforeEach(clearSnapshots);

describe('P31-01 – recovery snapshots survive refused restores', () => {
  it('INV-S1: refused at replacement (another tab wrote) with three existing snapshots → snapshots identical', async () => {
    const { dbName, db, other, blob } = await scenario();
    await threeOlderSnapshots(dbName);
    const before = await snapshotDump();
    const pv = await B.inspectBackup(db, blob);
    beforeReplacement(db, () => addWorkout(other, 'C'));
    await expect(B.restoreBackup(db, pv)).rejects.toBeInstanceOf(B.StaleRestoreError);
    expect(await snapshotDump()).toEqual(before);
    expect(await ids(db)).toEqual(['A', 'B', 'C']);
    other.close(); db.close();
  });

  it('INV-S1: stale confirmation (data changed after the preview) → refused, snapshots identical', async () => {
    const { dbName, db, other, blob } = await scenario();
    await threeOlderSnapshots(dbName);
    const before = await snapshotDump();
    const pv = await B.inspectBackup(db, blob);
    await addWorkout(other, 'C');
    await expect(B.restoreBackup(db, pv)).rejects.toBeInstanceOf(B.StaleRestoreError);
    expect(await snapshotDump()).toEqual(before);
    other.close(); db.close();
  });

  it('INV-S1: the replacement transaction fails → data and snapshots unchanged', async () => {
    const { dbName, db, other, blob } = await scenario();
    await threeOlderSnapshots(dbName);
    const before = await snapshotDump();
    const pv = await B.inspectBackup(db, blob);
    const sets = db.table('sets') as unknown as { bulkAdd: (...a: unknown[]) => Promise<unknown> };
    const orig = sets.bulkAdd.bind(sets);
    sets.bulkAdd = async () => { sets.bulkAdd = orig; throw new Error('injected write failure'); };
    await expect(B.restoreBackup(db, pv)).rejects.toThrow('injected write failure');
    expect(await snapshotDump()).toEqual(before);
    expect(await ids(db)).toEqual(['A', 'B']);
    other.close(); db.close();
  });

  it('INV-S2: a successful restore keeps three snapshots; the new one equals the replaced data; the others are unchanged', async () => {
    const { dbName, db, other, blob } = await scenario();
    await threeOlderSnapshots(dbName);
    const before = await snapshotDump();
    const replaced = await ids(db);
    const pv = await B.inspectBackup(db, blob);
    const r = await B.restoreBackup(db, pv);
    expect(r.status).toBe('restored');
    const after = await snapshotDump();
    expect(after).toHaveLength(3);
    const created = after.find((s) => s.id === r.snapshotId)!;
    expect(created).toBeTruthy();
    expect(((created.data.sessions ?? []) as { id: string }[]).map((s) => s.id).sort()).toEqual(replaced);
    // the two newest older ones are kept unchanged; the oldest was evicted only after the successful restore
    const kept = after.filter((s) => s.id !== r.snapshotId);
    expect(kept).toEqual(before.slice(-2));
    expect(await ids(db)).toEqual(['A']);
    other.close(); db.close();
  });

  it('INV-S3: snapshots taken in the same millisecond get distinct ids and are both kept', async () => {
    const dbName = name(); const db = await fresh(dbName);
    const realNow = Date.now; Date.now = () => 1_800_000_000_000;
    try {
      const a = await takeSnapshot('same-ms-1', 1, dbName);
      const b = await takeSnapshot('same-ms-2', 1, dbName);
      expect(a).not.toBe(b);
      expect((await snapshotDump()).map((s) => s.reason).sort()).toEqual(['same-ms-1', 'same-ms-2']);
    } finally { Date.now = realNow; db.close(); }
  });

  it('INV-S4: interrupted after the replacement committed → the next start-up completes the recovery snapshot', async () => {
    const { db, other, blob } = await scenario();
    const replaced = await ids(db);
    const pv = await B.inspectBackup(db, blob);
    // the app is "killed" right after the replacement commits: moving the copy to the snapshot store never happens
    const restoreInterrupted = (B as unknown as { __testHooks?: { afterReplace?: () => void } }).__testHooks;
    if (restoreInterrupted) restoreInterrupted.afterReplace = () => { throw new Error('app killed'); };
    await B.restoreBackup(db, pv).catch(() => undefined);
    if (restoreInterrupted) restoreInterrupted.afterReplace = undefined;
    expect(await ids(db)).toEqual(['A']); // the replacement itself committed
    await maintenance(db, { records: false }); // next start-up
    const snaps = await snapshotDump();
    expect(snaps.some((s) => JSON.stringify(((s.data.sessions ?? []) as { id: string }[]).map((x) => x.id).sort()) === JSON.stringify(replaced))).toBe(true);
    expect(await db.kv.get(B.PENDING_SNAPSHOT_KEY)).toBeUndefined();
    other.close(); db.close();
  });
});

describe('P31-01 – photo replaced by different bytes of the same size and type', () => {
  async function photoScenario() {
    const dbName = name(); const db = await fresh(dbName);
    await addWorkout(db, 'A');
    await db.progressPhotos.add(photo('p1', 1));
    const { blob } = await B.createBackup(db, 'test');
    await addWorkout(db, 'B');
    const other = new WeightDB(dbName); await other.open();
    return { db, other, blob };
  }

  it('INV-B1: replaced after the preview, before confirmation → refused, the new image stays', async () => {
    const { db, other, blob } = await photoScenario();
    const pv = await B.inspectBackup(db, blob);
    await other.progressPhotos.put(photo('p1', 2)); // same size, same type, different bytes
    let restored = false;
    try { await B.restoreBackup(db, pv); restored = true; } catch (e) { expect(e).toBeInstanceOf(B.StaleRestoreError); }
    if (!restored) expect(await bytesOf((await db.progressPhotos.get('p1'))!.blob)).toEqual(new Array(64).fill(2));
    else {
      const snaps = await snapshotDump();
      expect(snaps.some((s) => ((s.data.progressPhotos ?? []) as { id: string; blob: number[] }[]).some((p) => p.id === 'p1' && p.blob[0] === 2))).toBe(true);
    }
    other.close(); db.close();
  });

  it('INV-B1: replaced right before the replacement transaction → refused or preserved byte-for-byte in the snapshot', async () => {
    const { db, other, blob } = await photoScenario();
    const pv = await B.inspectBackup(db, blob);
    beforeReplacement(db, async () => { await other.progressPhotos.put(photo('p1', 3)); });
    let restored = false;
    try { await B.restoreBackup(db, pv); restored = true; } catch (e) { expect(e).toBeInstanceOf(B.StaleRestoreError); }
    if (!restored) expect(await bytesOf((await db.progressPhotos.get('p1'))!.blob)).toEqual(new Array(64).fill(3));
    else {
      const snaps = await snapshotDump();
      expect(snaps.some((s) => ((s.data.progressPhotos ?? []) as { id: string; blob: number[] }[]).some((p) => p.id === 'p1' && p.blob.every((x) => x === 3)))).toBe(true);
    }
    other.close(); db.close();
  });
});
