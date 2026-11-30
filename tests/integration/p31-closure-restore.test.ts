/**
 * P31-01 (independent closure review): a restore must never lose a workout that another connection committed while the
 * restore was running. Expected outcomes are defined independently of the implementation:
 *
 *   INV-R1  every row committed by another connection before the restore finished is either still in the live database
 *           (restore refused) or inside the recovery snapshot taken by that restore.
 *   INV-R2  a restore that reports "restored" leaves exactly the backup's data, and its snapshot equals the data that
 *           was replaced (nothing more, nothing less).
 *   INV-R3  a failed or refused restore leaves the live data unchanged.
 *
 * "Another connection" is a second WeightDB instance on the same database name: what a second browser tab is.
 */
import { describe, it, expect } from 'vitest';
import { WeightDB, SNAPSHOT_DB_NAME } from '../../src/db/schema';
import { ensureSeed } from '../../src/db/seed';
import { latestSnapshot, takeSnapshot } from '../../src/db/open';
import * as B from '../../src/features/backup/backup';
import { dataRevision } from '../../src/db/revision';

let n = 0;
const name = () => `t-p31-restore-${++n}-${Math.random()}`;
const t = '2026-11-24T00:00:00Z';

async function fresh(dbName = name()) { const db = new WeightDB(dbName); await db.open(); await ensureSeed(db); return db; }

/** A complete synthetic workout: session + exercise entry + one completed set, in one transaction. */
async function addWorkout(db: WeightDB, id: string, status: 'completed' | 'active' = 'completed') {
  await db.transaction('rw', [db.sessions, db.sessionExercises, db.sets], async () => {
    await db.sessions.add({ id, status, startedAt: null, endedAt: null, pausedMs: 0, localDate: '2026-11-21', notes: '', source: 'app', createdAt: t, updatedAt: t });
    await db.sessionExercises.add({ id: `${id}e`, sessionId: id, exerciseId: 'barbell_bench_press', orderIndex: 1, status: 'completed', supersetGroup: null, notes: '', createdAt: t, updatedAt: t });
    await db.sets.add({ id: `${id}x`, sessionExerciseId: `${id}e`, orderIndex: 1, setType: 'working', weightKg: 20, inputUnit: 'kg', reps: 10, rpe: null, completed: 1, side: 'both', setTypeConfidence: 'recorded', createdAt: t, updatedAt: t });
  });
}

async function allRows(db: WeightDB) {
  return db.transaction('r', db.tables, async () => Object.fromEntries(await Promise.all(db.tables.map(async (tb) => [tb.name, await tb.toArray()] as const))));
}

/** Runs `hook` once, right before the restore's all-store read-write (replacement) transaction starts. */
function beforeReplacement(db: WeightDB, hook: () => Promise<void>) {
  const orig = db.transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
  let fired = false;
  (db as unknown as { transaction: (...a: unknown[]) => Promise<unknown> }).transaction = async (...a: unknown[]) => {
    const [mode, tables] = a as [string, unknown[]];
    if (!fired && mode === 'rw' && Array.isArray(tables) && tables.length === db.tables.length) { fired = true; await hook(); }
    return orig(...a);
  };
}

/** Old backup (workout A only), then live data moves on (workout B) – the setting of a real restore. */
async function scenario() {
  const dbName = name();
  const db = await fresh(dbName);
  await addWorkout(db, 'A');
  const { blob } = await B.createBackup(db, 'test');
  await addWorkout(db, 'B');
  const other = new WeightDB(dbName); // second tab
  await other.open();
  return { db, other, blob };
}

const sessionIds = (rows: Record<string, unknown[]>) => (rows.sessions as { id: string }[]).map((s) => s.id).sort();

describe('P31-01 – restore and concurrent writers', () => {
  it('a workout committed by another tab after the snapshot and before replacement is never lost (INV-R1)', async () => {
    const { db, other, blob } = await scenario();
    const pv = await B.inspectBackup(db, blob);
    beforeReplacement(db, () => addWorkout(other, 'C'));
    let restored = false;
    try { await B.restoreBackup(db, pv); restored = true; } catch (e) { expect(e).toBeInstanceOf(B.StaleRestoreError); }
    const live = sessionIds(await allRows(db));
    const snap = await latestSnapshot(SNAPSHOT_DB_NAME);
    const inSnapshot = ((snap?.data.sessions ?? []) as { id: string }[]).some((s) => s.id === 'C');
    expect(live.includes('C') || (restored && inSnapshot)).toBe(true);
    // with the correction the restore is refused and nothing is replaced (INV-R3)
    expect(restored).toBe(false);
    expect(live).toEqual(['A', 'B', 'C']);
    other.close(); db.close();
  });

  it('a set edited in another tab between snapshot and replacement refuses the restore; the edit survives', async () => {
    const { db, other, blob } = await scenario();
    const pv = await B.inspectBackup(db, blob);
    beforeReplacement(db, async () => { await other.sets.update('Bx', { weightKg: 42.5, updatedAt: '2026-11-25T00:00:00Z' }); });
    await expect(B.restoreBackup(db, pv)).rejects.toBeInstanceOf(B.StaleRestoreError);
    expect((await db.sets.get('Bx'))?.weightKg).toBe(42.5);
    other.close(); db.close();
  });

  it('a workout finished in another tab between snapshot and replacement refuses the restore; the finish survives', async () => {
    const dbName = name();
    const db = await fresh(dbName);
    await addWorkout(db, 'A');
    const { blob } = await B.createBackup(db, 'test');
    await addWorkout(db, 'B', 'active');
    const other = new WeightDB(dbName); await other.open();
    const pv = await B.inspectBackup(db, blob);
    beforeReplacement(db, async () => { await other.sessions.update('B', { status: 'completed', updatedAt: '2026-11-25T00:00:00Z' }); });
    await expect(B.restoreBackup(db, pv)).rejects.toBeInstanceOf(B.StaleRestoreError);
    expect((await db.sessions.get('B'))?.status).toBe('completed');
    other.close(); db.close();
  });

  it('data changed between the confirmed preview and the restore: refused before any snapshot is taken', async () => {
    const { db, other, blob } = await scenario();
    const pv = await B.inspectBackup(db, blob);
    const before = await latestSnapshot(SNAPSHOT_DB_NAME);
    await addWorkout(other, 'D'); // after the user saw the preview and confirmed
    await expect(B.restoreBackup(db, pv)).rejects.toBeInstanceOf(B.StaleRestoreError);
    expect((await latestSnapshot(SNAPSHOT_DB_NAME))?.id ?? null).toBe(before?.id ?? null);
    expect(sessionIds(await allRows(db))).toEqual(['A', 'B', 'D']);
    other.close(); db.close();
  });

  it('without concurrent writes the restore succeeds and its snapshot equals exactly the replaced data (INV-R2)', async () => {
    const { db, other, blob } = await scenario();
    const beforeRev = dataRevision(await allRows(db));
    const pv = await B.inspectBackup(db, blob);
    const r = await B.restoreBackup(db, pv);
    expect(r.status).toBe('restored');
    const snap = await latestSnapshot(SNAPSHOT_DB_NAME);
    expect(snap?.id).toBe(r.snapshotId);
    expect(dataRevision(snap!.data)).toBe(beforeRev);
    expect(sessionIds(await allRows(db))).toEqual(['A']);
    other.close(); db.close();
  });

  it('a failure inside the replacement transaction leaves live data unchanged and adds no snapshot (INV-R3; INV-S1 since the Codex review of 0948fe7)', async () => {
    const { db, other, blob } = await scenario();
    const beforeRev = dataRevision(await allRows(db));
    const latestBefore = (await latestSnapshot(SNAPSHOT_DB_NAME))?.id ?? null;
    const pv = await B.inspectBackup(db, blob);
    const orig = db.table('sets').bulkAdd.bind(db.table('sets'));
    (db.table('sets') as unknown as { bulkAdd: unknown }).bulkAdd = () => Promise.reject(new Error('simulated failure'));
    await expect(B.restoreBackup(db, pv)).rejects.toThrow('simulated failure');
    (db.table('sets') as unknown as { bulkAdd: unknown }).bulkAdd = orig;
    expect(dataRevision(await allRows(db))).toBe(beforeRev);
    expect((await latestSnapshot(SNAPSHOT_DB_NAME))?.id ?? null).toBe(latestBefore); // a failed restore writes no snapshot
    other.close(); db.close();
  });

  it('a snapshot taken while another tab keeps adding workouts is internally consistent (every set has its exercise and session)', async () => {
    const dbName = name();
    const db = await fresh(dbName);
    const other = new WeightDB(dbName); await other.open();
    const writer = (async () => { for (let i = 0; i < 25; i++) await addWorkout(other, `W${i}`); })();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await takeSnapshot('consistency test', 1, dbName));
    await writer;
    const snap = await latestSnapshot(SNAPSHOT_DB_NAME);
    const s = new Set((snap!.data.sessions as { id: string }[]).map((x) => x.id));
    const se = new Set((snap!.data.sessionExercises as { id: string; sessionId: string }[]).map((x) => { expect(s.has(x.sessionId)).toBe(true); return x.id; }));
    for (const x of snap!.data.sets as { sessionExerciseId: string }[]) expect(se.has(x.sessionExerciseId)).toBe(true);
    other.close(); db.close();
  });
});

describe('P31-01 – other tabs are told about a restore', () => {
  it('a successful restore broadcasts "restored" on the data channel', async () => {
    const { db, other, blob } = await scenario();
    const got: unknown[] = [];
    const ch = new BroadcastChannel(B.DATA_CHANNEL);
    ch.onmessage = (m) => got.push(m.data);
    await B.restoreBackup(db, await B.inspectBackup(db, blob));
    await new Promise((r) => setTimeout(r, 50));
    ch.close();
    expect(got).toEqual([{ type: 'restored', from: B.TAB_ID }]);
    other.close(); db.close();
  });
});
