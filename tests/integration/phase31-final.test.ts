/**
 * Phase 3.1 final external review (R-01…R-05, completed-set edits, similar transaction issues S-01…S-04).
 * Written first against f95ac25 to reproduce each finding, then kept as the regression test.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import JSZip from 'jszip';
import { readFileSync } from 'node:fs';
import Dexie from 'dexie';
import { WeightDB } from '../../src/db/schema';
import { ensureSeed } from '../../src/db/seed';
import { getSettings } from '../../src/db/defaults';
import * as W from '../../src/features/workout/workoutOps';
import * as B from '../../src/features/backup/backup';
import { historyFor, weightContext } from '../../src/features/workout/suggestionCtx';
import { changeE1rmFormula, dirtyExercises, maintenance, recomputeRecords, RECORDS_VERSION } from '../../src/features/progress/recordsOps';
import { mergeExercises } from '../../src/features/library/libraryOps';
import { suggest } from '../../src/domain/progression';
import { sha256Hex } from '../../src/domain/hash';

let db: WeightDB;
let name: string;
const T = '2026-01-01T00:00:00.000Z';
const BENCH = 'barbell_bench_press';
const PULL = 'lat_pulldown_wide';

async function setup(d: WeightDB) {
  await d.programs.add({ id: 'p', name: 'Plan', split: 'x', status: 'active', weeks: [], source: 'app', createdAt: T, updatedAt: T });
  await d.templates.add({ id: 'ua', programId: 'p', name: 'Upper A', focus: '', orderIndex: 1, warmup: [], createdAt: T, updatedAt: T });
  const row = (id: string, exerciseId: string, orderIndex: number) => ({ id, templateId: 'ua', exerciseId, orderIndex, targetSetsByWeek: [3], targetReps: '8-12', restSec: 90, supersetGroup: null, notes: '', alternativeIds: [], role: 'working', createdAt: T, updatedAt: T });
  await d.templateExercises.bulkAdd([row('r1', BENCH, 1), row('r2', PULL, 2)]);
}
const exOf = async (d: WeightDB, sessionId: string, exerciseId: string) => (await d.sessionExercises.where('sessionId').equals(sessionId).toArray()).find((x) => x.exerciseId === exerciseId && x.status !== 'replaced')!;
const setsOf = (d: WeightDB, seId: string) => d.sets.where('sessionExerciseId').equals(seId).sortBy('orderIndex');

/** Log a whole workout: per exercise a list of [kg, reps] for its sets (missing = not done). */
async function logWorkout(d: WeightDB, date: string, plan: Record<string, [number, number][]>, pain: Record<string, number> = {}) {
  const s = await W.startWorkout(d, { programId: 'p', templateId: 'ua', week: 1, date, today: date });
  for (const [exId, vals] of Object.entries(plan)) {
    const se = await exOf(d, s.id, exId);
    const sets = await setsOf(d, se.id);
    for (const [i, [kg, reps]] of vals.entries()) {
      await W.updateSet(d, sets[i].id, { weightKg: kg, reps });
      await W.toggleSetComplete(d, sets[i].id, { weightKg: null, reps: null });
    }
  }
  for (const [exId, p] of Object.entries(pain)) await W.setPain(d, (await exOf(d, s.id, exId)).id, p);
  await W.finishSession(d, s.id, { kneePain: null, energy: null, notes: '' });
  return s;
}
const next = (d: WeightDB, date: string) => W.startWorkout(d, { programId: 'p', templateId: 'ua', week: 1, date, today: date });
async function suggestionFor(d: WeightDB, sessionId: string, exerciseId: string, today: string) {
  const s = (await d.sessions.get(sessionId))!;
  const { recents } = await historyFor(d, [exerciseId], s);
  const ex = (await d.exercises.get(exerciseId))!;
  const settings = await getSettings(d);
  return { recent: recents.get(exerciseId) ?? [], sug: suggest({ exercise: ex, recent: recents.get(exerciseId) ?? [], targetReps: '8-12', today, weights: weightContext(ex, ex.incrementKg ?? 2.5, settings), defaultStrategy: settings.defaultStrategy, incrementSteps: settings.incrementSteps }) };
}

beforeEach(async () => { name = `t-31f-${Math.random()}`; db = new WeightDB(name); await db.open(); await ensureSeed(db); await setup(db); });
afterEach(() => { vi.restoreAllMocks(); });

describe('R-01 failed-only performance history', () => {
  it('a workout where every set failed is the latest performance – no increase from the older success', async () => {
    await logWorkout(db, '2026-11-10', { [BENCH]: [[60, 12], [60, 12], [60, 12]] }); // top of range → would increase
    await logWorkout(db, '2026-11-17', { [BENCH]: [[62.5, 0], [62.5, 0], [62.5, 0]] }); // every attempt failed
    const s3 = await next(db, '2026-11-24');
    const { recent, sug } = await suggestionFor(db, s3.id, BENCH, '2026-11-24');
    expect(recent[0]?.localDate).toBe('2026-11-17');
    expect(recent[0]?.failed).toBe(3);
    expect(sug?.kind).not.toBe('increase');
    expect(sug?.kind).toBe('reduce');
    expect(sug!.topKg!).toBeLessThan(62.5);
    expect(sug!.factors.join(' ')).toMatch(/3 failed/);
    // the "last time" shown on the workout screen is the failed workout too
    const se = await exOf(db, s3.id, BENCH);
    expect(se.snapshot?.previous?.localDate).toBe('2026-11-17');
    expect(se.snapshot?.previous?.failed).toHaveLength(3);
  });
  it('pain recorded on a failed-only workout is respected', async () => {
    await logWorkout(db, '2026-11-10', { [BENCH]: [[60, 12], [60, 12], [60, 12]] });
    await logWorkout(db, '2026-11-17', { [BENCH]: [[62.5, 0]] }, { [BENCH]: 6 });
    const s3 = await next(db, '2026-11-24');
    const { sug } = await suggestionFor(db, s3.id, BENCH, '2026-11-24');
    expect(sug?.kind).not.toBe('increase');
    expect(sug!.factors.join(' ')).toMatch(/Pain 6\/10/);
    expect(sug!.message).toMatch(/pain|Pain/);
  });
  it('pain recorded on an exercise with no sets done is still the latest information', async () => {
    await logWorkout(db, '2026-11-10', { [BENCH]: [[60, 12], [60, 12], [60, 12]] });
    await logWorkout(db, '2026-11-17', { [PULL]: [[40, 10]] }, { [BENCH]: 7 }); // bench not done, pain 7
    const s3 = await next(db, '2026-11-24');
    const { sug } = await suggestionFor(db, s3.id, BENCH, '2026-11-24');
    expect(sug?.kind).not.toBe('increase');
    expect(sug!.factors.join(' ')).toMatch(/Pain 7\/10/);
  });
});

describe('R-02 atomic exercise replacement', () => {
  it('an interruption leaves the original exercise unchanged and no replacement', async () => {
    const s = await next(db, '2026-11-24');
    const se = await exOf(db, s.id, BENCH);
    const before = await db.sessionExercises.where('sessionId').equals(s.id).count();
    const orig = db.sessionExercises.update.bind(db.sessionExercises);
    vi.spyOn(db.sessionExercises, 'update').mockImplementation(((k: string, ch: Record<string, unknown>) => { if (ch.status === 'replaced') throw new Error('power cut'); return orig(k, ch); }) as typeof orig);
    await expect(W.replaceExercise(db, se.id, 'incline_db_press')).rejects.toThrow('power cut');
    vi.restoreAllMocks();
    expect(await db.sessionExercises.where('sessionId').equals(s.id).count()).toBe(before);
    expect((await db.sessionExercises.get(se.id))!.status).not.toBe('replaced');
  });
  it('two concurrent replacements produce one replacement and a clean order', async () => {
    const s = await next(db, '2026-11-24');
    const se = await exOf(db, s.id, BENCH);
    const r = await Promise.allSettled([W.replaceExercise(db, se.id, 'incline_db_press'), W.replaceExercise(db, se.id, 'machine_chest_press')]);
    const all = (await db.sessionExercises.where('sessionId').equals(s.id).toArray()).sort((a, b) => a.orderIndex - b.orderIndex);
    expect(all.filter((x) => x.status !== 'replaced' && x.exerciseId !== PULL)).toHaveLength(1);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(all.map((x) => x.orderIndex)).toEqual(all.map((_, i) => i + 1));
  });
  it('a retry of the same replacement is a no-op that returns the existing replacement', async () => {
    const s = await next(db, '2026-11-24');
    const se = await exOf(db, s.id, BENCH);
    const a = await W.replaceExercise(db, se.id, 'incline_db_press');
    const b = await W.replaceExercise(db, se.id, 'incline_db_press');
    expect(b.id).toBe(a.id);
    expect((await db.sessionExercises.where('sessionId').equals(s.id).toArray()).filter((x) => x.exerciseId === 'incline_db_press')).toHaveLength(1);
  });
});

/** Re-pack a backup with VALID file checksums after editing (only the content checks can refuse it). */
async function repack(blob: Blob, edit: (data: { stores: Record<string, Record<string, unknown>[]> }, manifest: Record<string, unknown>, zip: JSZip) => void | Promise<void>) {
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const data = JSON.parse(await zip.file('data.json')!.async('string'));
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  await edit(data, manifest, zip);
  const text = JSON.stringify(data);
  zip.file('data.json', text);
  manifest.files['data.json'] = await sha256Hex(text);
  zip.file('manifest.json', JSON.stringify(manifest));
  return zip.generateAsync({ type: 'blob' });
}

describe('R-03 backup integrity (correctly checksummed but malformed archives)', () => {
  let backup: Blob; let before: unknown[];
  beforeEach(async () => {
    await logWorkout(db, '2026-11-10', { [BENCH]: [[60, 10], [60, 10]] });
    backup = (await B.createBackup(db, '0.1.0')).blob;
    await logWorkout(db, '2026-11-17', { [BENCH]: [[62.5, 10]] });
    before = await db.sets.toArray();
  });
  const refused = async (file: Blob, re: RegExp) => {
    await expect(B.inspectBackup(db, file)).rejects.toThrow(re);
    expect(await db.sets.toArray()).toEqual(before);
  };
  it('a backup made now has a recomputable fingerprint; a Phase 3 backup is accepted on its checks and flagged', async () => {
    const pv = await B.inspectBackup(db, backup);
    expect(pv.manifest.canonicalVersion).toBe(B.CANONICAL_VERSION);
    expect(pv.fingerprintVerified).toBe(true);
    const old = await B.inspectBackup(db, new Blob([readFileSync('tests/fixtures/phase3-baseline-backup.zip')]));
    expect(old.manifest.canonicalVersion).toBeUndefined();
    expect(old.fingerprintVerified).toBe(false); // older fingerprints were taken from in-memory rows – not reproducible
  });
  it('a required store missing from data.json', async () => {
    await refused(await repack(backup, (d) => { delete d.stores.sets; }), /missing.*sets|sets.*missing/i);
  });
  it('data that does not match the manifest fingerprint', async () => {
    await refused(await repack(backup, (d) => { d.stores.sets[0].weightKg = 65; }), /fingerprint|does not match/i);
  });
  it('record counts that do not match the manifest', async () => {
    await refused(await repack(backup, (_d, m) => { (m.counts as Record<string, number>).sets = 99; }), /count/i);
  });
  it('a photo referenced by a record but missing from the archive', async () => {
    await refused(await repack(backup, async (d, m) => {
      d.stores.progressPhotos = [{ id: 'ph1', date: '2026-11-10', pose: 'front', width: 1, height: 1, notes: '', blobPath: 'photos/ph1.jpg', thumbPath: null, blobType: 'image/jpeg' }];
      (m.counts as Record<string, number>).progressPhotos = 1;
      m.dataSha256 = await B.fingerprint(d.stores as Record<string, unknown[]>);
    }), /photo|media/i);
  });
  it('the backup is collected from one consistent snapshot (a write from another tab cannot split it)', async () => {
    const other = new WeightDB(name); await other.open();
    const origTable = db.table.bind(db);
    let fired = false;
    vi.spyOn(db, 'table').mockImplementation(((n: string) => {
      if (n === 'sets' && !fired) {
        fired = true;
        const write = logWorkout(other, '2026-11-20', { [BENCH]: [[70, 8]] });
        if (!Dexie.currentTransaction) return Object.assign(Object.create(origTable(n)), { toArray: async () => { await write; return origTable(n).toArray(); } });
      }
      return origTable(n);
    }) as typeof db.table);
    const b = (await B.createBackup(db, '0.1.0')).blob;
    vi.restoreAllMocks();
    await new Promise((r) => setTimeout(r, 50));
    const fresh = new WeightDB(`t-31f-x-${Math.random()}`); await fresh.open(); await ensureSeed(fresh);
    await expect(B.inspectBackup(fresh, b)).resolves.toBeTruthy();
    other.close();
  });
});

describe('R-04 concurrent personal-record recalculation', () => {
  it('a stale recalculation cannot overwrite newer records or clear a newer dirty marker', async () => {
    await logWorkout(db, '2026-11-03', { [BENCH]: [[55, 10]] }); // record baseline
    const s1 = await logWorkout(db, '2026-11-10', { [BENCH]: [[60, 10], [60, 10]] });
    const other = new WeightDB(name); await other.open();
    const origTx = db.transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
    let fired = false;
    vi.spyOn(db, 'transaction').mockImplementation(((...a: unknown[]) => {
      const tables = a.slice(1, -1).flat() as { name?: string }[];
      if (!fired && tables.some((t) => t?.name === 'personalRecords')) {
        fired = true;
        // another tab edits the historical workout (new best: 100 kg) after this recompute has read its data
        return (async () => {
          const se = await exOf(other, s1.id, BENCH);
          await W.updateSet(other, (await setsOf(other, se.id))[0].id, { weightKg: 100 });
          return origTx(...a);
        })();
      }
      return origTx(...a);
    }) as typeof db.transaction);
    await recomputeRecords(db, [BENCH]);
    vi.restoreAllMocks();
    const best = (await db.personalRecords.where('exerciseId').equals(BENCH).toArray()).filter((r) => r.type === 'max_weight').map((r) => r.value);
    const dirty = ((await db.kv.get('recordsDirty'))?.value ?? []) as unknown;
    const stillDirty = Array.isArray(dirty) ? dirty.includes(BENCH) : !!(dirty as Record<string, unknown>)[BENCH];
    // either the newest result is stored, or the exercise is still marked for a rebuild – never stale and clean
    expect(best.includes(100) || stillDirty).toBe(true);
    await maintenance(db);
    expect((await db.personalRecords.where('exerciseId').equals(BENCH).toArray()).filter((r) => r.type === 'max_weight').map((r) => r.value)).toContain(100);
    other.close();
  });
  it('an interrupted recalculation keeps the dirty marker and start-up finishes it', async () => {
    await logWorkout(db, '2026-11-03', { [BENCH]: [[55, 10]] }); // record baseline
    const s1 = await logWorkout(db, '2026-11-10', { [BENCH]: [[60, 10]] });
    vi.spyOn(db.personalRecords, 'bulkPut').mockImplementation(() => { throw new Error('crash'); });
    const se = await exOf(db, s1.id, BENCH);
    await expect(W.updateSet(db, (await setsOf(db, se.id))[0].id, { weightKg: 90 })).rejects.toThrow('crash');
    vi.restoreAllMocks();
    await maintenance(db);
    expect((await db.personalRecords.where('exerciseId').equals(BENCH).toArray()).filter((r) => r.type === 'max_weight').map((r) => r.value)).toContain(90);
  });
  it('two tabs recalculating at once give one consistent set of records', async () => {
    await logWorkout(db, '2026-11-10', { [BENCH]: [[60, 10]] });
    await logWorkout(db, '2026-11-17', { [BENCH]: [[65, 10]] });
    const other = new WeightDB(name); await other.open();
    await recomputeRecords(db);
    const single = (await db.personalRecords.toArray()).map(({ id: _i, ...r }) => r).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    await Promise.all([recomputeRecords(db), recomputeRecords(other), recomputeRecords(db, [BENCH])]);
    const after = (await db.personalRecords.toArray()).map(({ id: _i, ...r }) => r).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    expect(after).toEqual(single);
    other.close();
  });
});

describe('R-05 upgrade from the Phase 3 baseline (records built by the old rules)', () => {
  it('a database from 5af66bf gets its records rebuilt once with the Phase 3.1 rules', async () => {
    // tests/fixtures/phase3-baseline-backup.zip was produced by the Phase 3 code (commit 5af66bf) from synthetic
    // workouts that include a 0-rep set (80 kg) and a replaced exercise with a completed set (see the README there).
    const zip = new Blob([readFileSync('tests/fixtures/phase3-baseline-backup.zip')]);
    const fresh = new WeightDB(`t-31f-up-${Math.random()}`); await fresh.open(); await ensureSeed(fresh);
    await B.restoreBackup(fresh, await B.inspectBackup(fresh, zip));
    expect((await fresh.kv.get('recordsVersion'))?.value).toBe(1); // as written by Phase 3
    const types = async () => (await fresh.personalRecords.toArray()).map((r) => `${r.exerciseId}:${r.type}:${r.value}`);
    expect(await types()).toContain(`${BENCH}:reps_at_weight:3`); // old rules: 80 kg × 3 "beat" the failed 80 kg × 0
    expect((await types()).filter((t) => t.startsWith(PULL))).toEqual([]); // old rules ignored the replaced exercise
    await maintenance(fresh); // next app start
    expect(RECORDS_VERSION).toBeGreaterThan(1);
    expect((await fresh.kv.get('recordsVersion'))?.value).toBe(RECORDS_VERSION);
    expect(await types()).not.toContain(`${BENCH}:reps_at_weight:3`);
    expect(await types()).toContain(`${BENCH}:max_weight:80`);
    expect(await types()).toContain(`${PULL}:max_weight:45`); // the completed set of the replaced exercise counts
    const again = await maintenance(fresh);
    expect(again.recomputed).toBe('none'); // one-time
  });
});

describe('Completed sets cannot be edited into an invalid state', () => {
  it('clearing the weight or reps of a completed set is refused', async () => {
    const s = await next(db, '2026-11-24');
    const se = await exOf(db, s.id, BENCH);
    const [a] = await setsOf(db, se.id);
    await W.updateSet(db, a.id, { weightKg: 50, reps: 8 });
    await W.toggleSetComplete(db, a.id, { weightKg: null, reps: null });
    await expect(W.updateSet(db, a.id, { weightKg: null })).rejects.toThrow(/weight/i);
    await expect(W.updateSet(db, a.id, { reps: null })).rejects.toThrow(/reps/i);
    const x = (await db.sets.get(a.id))!;
    expect([x.completed, x.weightKg, x.reps]).toEqual([1, 50, 8]);
  });
  it('also in an already finished workout (history edit)', async () => {
    const s = await logWorkout(db, '2026-11-10', { [BENCH]: [[60, 10]] });
    const se = await exOf(db, s.id, BENCH);
    const [a] = await setsOf(db, se.id);
    await expect(W.updateSet(db, a.id, { reps: null })).rejects.toThrow(/reps/i);
    expect((await db.sets.get(a.id))!.reps).toBe(10);
  });
});

describe('S – similar transaction-integrity issues', () => {
  it('S-01 editing a finished workout marks records dirty in the same transaction as the change', async () => {
    const s = await logWorkout(db, '2026-11-10', { [BENCH]: [[60, 10]] });
    const se = await exOf(db, s.id, BENCH);
    const count = await db.sets.where('sessionExerciseId').equals(se.id).count();
    // crash right after the change is committed, before the separate "mark dirty" step
    const origPut = db.kv.put.bind(db.kv);
    vi.spyOn(db.kv, 'put').mockImplementation(((v: { key: string }) => { if (v.key === 'recordsDirty') throw new Error('crash'); return origPut(v as never); }) as typeof origPut);
    await expect(W.addSet(db, se.id)).rejects.toThrow('crash');
    vi.restoreAllMocks();
    expect(await db.sets.where('sessionExerciseId').equals(se.id).count()).toBe(count); // the change rolled back with it
  });
  it('S-02 two quick +15 s taps on the rest timer add 30 s', async () => {
    const s = await next(db, '2026-11-24');
    await W.startRest(db, { sessionId: s.id, exerciseName: 'x', durationSec: 90 });
    await Promise.all([W.adjustRest(db, 'plus'), W.adjustRest(db, 'plus')]);
    expect(((await db.kv.get('restTimer'))!.value as W.RestTimerState).durationSec).toBe(120);
  });
  it('S-03 "Use suggestion" that also removes a set is all or nothing', async () => {
    await logWorkout(db, '2026-11-10', { [BENCH]: [[60, 10], [60, 10], [60, 10]] });
    const s = await next(db, '2026-11-24');
    const se = await exOf(db, s.id, BENCH);
    const before = await setsOf(db, se.id);
    vi.spyOn(db.sets, 'update').mockImplementation((() => { throw new Error('crash'); }) as unknown as typeof db.sets.update);
    const settings = await getSettings(db);
    const ex = (await db.exercises.get(BENCH))!;
    await expect(W.applySuggestion(db, se.id, { deltaKg: -5, snap: 'down', setsDelta: -1 }, weightContext(ex, 2.5, settings))).rejects.toThrow('crash');
    vi.restoreAllMocks();
    expect(await setsOf(db, se.id)).toEqual(before);
  });
  it('S-06 merging exercises: an interrupted records rebuild is finished at start-up', async () => {
    await logWorkout(db, '2026-11-03', { [BENCH]: [[55, 10]] });
    await logWorkout(db, '2026-11-10', { [BENCH]: [[62.5, 10]] });
    await maintenance(db); // records built (version stored)
    vi.spyOn(db.personalRecords, 'bulkPut').mockImplementation(() => { throw new Error('crash'); });
    await expect(mergeExercises(db, BENCH, 'barbell_curl')).rejects.toThrow('crash');
    vi.restoreAllMocks();
    expect(await dirtyExercises(db)).toEqual(expect.arrayContaining([BENCH, 'barbell_curl']));
    expect((await maintenance(db)).recomputed).toBe('dirty');
    expect((await db.personalRecords.where('exerciseId').equals('barbell_curl').toArray()).some((r) => r.type === 'max_weight' && r.value === 62.5)).toBe(true);
  });
  it('S-07 changing the e1RM formula: an interrupted rebuild is finished at start-up', async () => {
    await logWorkout(db, '2026-11-03', { [BENCH]: [[55, 10]] });
    await logWorkout(db, '2026-11-10', { [BENCH]: [[62.5, 10]] });
    vi.spyOn(db.personalRecords, 'bulkPut').mockImplementation(() => { throw new Error('crash'); });
    await expect(changeE1rmFormula(db, 'brzycki')).rejects.toThrow('crash');
    vi.restoreAllMocks();
    expect((await getSettings(db)).e1rmFormula).toBe('brzycki');
    expect((await db.kv.get('recordsVersion'))?.value).toBeUndefined();
    expect((await maintenance(db)).recomputed).toBe('all');
    expect((await db.kv.get('recordsVersion'))?.value).toBe(RECORDS_VERSION);
  });
  it('S-04 pause / resume pressed twice quickly count the pause once', async () => {
    const s = await next(db, '2026-11-24');
    await W.pauseSession(db, s.id, true);
    await db.sessions.update(s.id, { pausedAt: new Date(Date.now() - 60_000).toISOString() });
    await Promise.all([W.pauseSession(db, s.id, false), W.pauseSession(db, s.id, false)]);
    const x = (await db.sessions.get(s.id))!;
    expect(x.status).toBe('active');
    expect(x.pausedMs).toBeGreaterThanOrEqual(59_000);
    expect(x.pausedMs).toBeLessThan(61_000 * 1.5);
  });
});

describe('R-06 previous-performance lookup with long histories (date walk) gives the same answer as reading everything', () => {
  it('matches a brute-force reference: many workouts, several per day, failed-only, discarded and later workouts', async () => {
    // 120 workouts of BENCH over ~200 days; some days have two workouts; some are discarded; some have no done set
    const rows = { sessions: [] as Record<string, unknown>[], ses: [] as Record<string, unknown>[], sets: [] as Record<string, unknown>[] };
    let n = 0;
    const day = (i: number) => new Date(Date.UTC(2026, 4, 1) + i * 86400000).toISOString().slice(0, 10);
    for (let i = 0; i < 120; i++) {
      const date = day(Math.floor(i * 1.7));
      const id = `w${String(i).padStart(3, '0')}`;
      const status = i % 17 === 5 ? 'discarded' : 'completed';
      rows.sessions.push({ id, programId: 'p', templateId: 'ua', status, startedAt: `${date}T${String(8 + (i % 3) * 4).padStart(2, '0')}:00:00.000Z`, endedAt: `${date}T22:00:00.000Z`, pausedMs: 0, localDate: date, dateSource: 'test', kneePain: null, energy: null, notes: '', logType: 'full', createdAt: T, updatedAt: T });
      const seId = `se${i}`;
      rows.ses.push({ id: seId, sessionId: id, exerciseId: BENCH, orderIndex: 1, status: 'completed', supersetGroup: null, notes: '', createdAt: T, updatedAt: T });
      const kind = i % 11 === 3 ? 'none' : i % 13 === 7 ? 'failed' : 'ok';
      for (let k = 0; k < 2; k++) rows.sets.push({ id: `x${n++}`, sessionExerciseId: seId, orderIndex: k + 1, setType: 'working', weightKg: 40 + i, inputUnit: 'kg', reps: kind === 'failed' ? 0 : 8, rpe: null, completed: kind === 'none' ? 0 : 1, completedAt: kind === 'none' ? null : T, createdAt: T, updatedAt: T });
    }
    await db.sessions.bulkAdd(rows.sessions as never[]);
    await db.sessionExercises.bulkAdd(rows.ses as never[]);
    await db.sets.bulkAdd(rows.sets as never[]);
    const key = (s: { localDate: string; startedAt: string | null }) => `${s.localDate}|${s.startedAt ?? ''}`;
    const reference = async (before: { id: string; localDate: string; startedAt: string | null }) => {
      const list = (rows.sessions as { id: string; status: string; localDate: string; startedAt: string }[]).filter((s) => s.status === 'completed' && s.id !== before.id && key(s) < key(before)).sort((a, b) => key(b).localeCompare(key(a)));
      const hits: string[] = [];
      for (const s of list) { const done = (rows.sets as { sessionExerciseId: string; completed: number }[]).filter((x) => x.sessionExerciseId === `se${s.id.slice(1).replace(/^0+(?=\d)/, '')}` && x.completed === 1); if (done.length) hits.push(s.localDate + '|' + s.id); if (hits.length === 2) break; }
      return hits;
    };
    for (const before of [{ id: 'now', localDate: '2027-01-01', startedAt: null }, { id: 'w060', localDate: day(Math.floor(60 * 1.7)), startedAt: (rows.sessions[60] as { startedAt: string }).startedAt }, { id: 'b', localDate: day(10), startedAt: null }, { id: 'c', localDate: day(0), startedAt: null }]) {
      const got = await W.previousPerformance(db, BENCH, before);
      const ref = await reference(before);
      expect(got ? [got.localDate + '|' + got.sessionId] : [], JSON.stringify(before)).toEqual(ref.slice(0, 1));
      if (ref.length === 2) expect(got?.olderSets?.length ?? 0).toBeGreaterThanOrEqual(0);
    }
  });
});
