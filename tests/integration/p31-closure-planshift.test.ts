/**
 * P31-04 (independent closure review): moving the plan ("do this workout today and shift the plan") and creating the
 * workout must not separate. Expected outcomes, defined independently of the implementation:
 *
 *   INV-S1  after any attempt – success, failure, rejection or an interruption – the database holds either
 *           (a) the original plan, no new workout and no undo record from that attempt, or
 *           (b) the shifted plan, exactly one new workout for the picked day, and an undo record for that shift.
 *   INV-S2  two overlapping attempts (two tabs) produce one workout and one shift – never two shifts or a lost shift.
 *   INV-S3  an undo belongs to one operation: an older or rejected attempt can never undo another operation's shift.
 *   INV-S4  a start confirmed on a preview of an older plan is refused if the plan changed in between.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { WeightDB } from '../../src/db/schema';
import { ensureSeed } from '../../src/db/seed';
import * as PS from '../../src/features/workout/planShift';
import * as W from '../../src/features/workout/workoutOps';

const T = '2026-01-01T00:00:00.000Z';
let name: string;
let db: WeightDB;
const ORIGINAL = ['2026-11-24:co', '2026-11-26:lb']; // plan from today on
const SHIFTED = ['2026-11-24:ua', '2026-11-26:co', '2026-11-27:lb']; // picked 23rd (ua) into today 24th

async function setup(d: WeightDB) {
  await d.programs.add({ id: 'p', name: 'Plan', split: 'x', status: 'active', startDate: '2026-11-21', endDate: '2026-11-28', weeks: [{ week: 1, startDate: '2026-11-21', endDate: '2026-11-28', phase: 'A', rpe: '7' }], source: 'app', createdAt: T, updatedAt: T });
  await d.templates.bulkAdd([
    { id: 'ua', programId: 'p', name: 'Upper A', focus: '', orderIndex: 1, warmup: [], createdAt: T, updatedAt: T },
    { id: 'co', programId: 'p', name: 'Conditioning', focus: '', orderIndex: 2, warmup: [], createdAt: T, updatedAt: T },
    { id: 'lb', programId: 'p', name: 'Lower B', focus: '', orderIndex: 3, warmup: [], createdAt: T, updatedAt: T },
  ]);
  await d.templateExercises.add({ id: 'r1', templateId: 'ua', exerciseId: 'barbell_bench_press', orderIndex: 1, targetSetsByWeek: [3], targetReps: '8-10', restSec: 90, supersetGroup: null, notes: '', alternativeIds: [], role: 'working', createdAt: T, updatedAt: T });
  await d.schedules.add({ id: 'sch', programId: 'p', pattern: { SUN: null, MON: null, TUE: null, WED: null, THU: null, FRI: null, SAT: null }, startDate: '2026-11-21', endDate: '2026-11-28', exceptions: [], planned: [
    { date: '2026-11-23', templateId: 'ua', week: 1, targetRpe: '7' }, { date: '2026-11-24', templateId: 'co', week: 1, targetRpe: '7' }, { date: '2026-11-26', templateId: 'lb', week: 1, targetRpe: '7' },
  ], createdAt: T, updatedAt: T });
}

beforeEach(async () => { name = `t-p31-shift-${Math.random()}`; db = new WeightDB(name); await db.open(); await ensureSeed(db); await setup(db); });

async function state(d: WeightDB) {
  const sch = (await d.schedules.get('sch'))!;
  const planned = sch.planned.filter((p) => p.date >= '2026-11-24').map((p) => `${p.date}:${p.templateId}`);
  const running = await d.sessions.where('status').anyOf('active', 'paused').toArray();
  const undo = (await d.kv.get(PS.PLAN_UNDO_KEY))?.value as PS.PlanUndo | undefined;
  return { planned, running, undo };
}
/** INV-S1 */
async function consistent(d: WeightDB) {
  const s = await state(d);
  if (JSON.stringify(s.planned) === JSON.stringify(ORIGINAL)) { expect(s.running).toHaveLength(0); expect(s.undo).toBeUndefined(); return 'a'; }
  expect(s.planned).toEqual(SHIFTED);
  expect(s.running).toHaveLength(1);
  expect(s.running[0]).toMatchObject({ templateId: 'ua', localDate: '2026-11-24' });
  expect(s.undo).toBeDefined();
  return 'b';
}
const args = { today: '2026-11-24', source: '2026-11-23', shift: true } as const;

describe('P31-04 – plan shift and workout start are one operation', () => {
  it('success: shifted plan, one workout, one undo record (INV-S1 b)', async () => {
    await PS.startFromDay(db, args);
    expect(await consistent(db)).toBe('b');
  });

  it('workout creation fails: the plan is not shifted and no undo record remains (INV-S1 a)', async () => {
    (db.sessions as unknown as { add: unknown }).add = () => Promise.reject(new Error('simulated failure'));
    await expect(PS.startFromDay(db, args)).rejects.toThrow('simulated failure');
    expect(await consistent(db)).toBe('a');
  });

  it('interruption after the shift (no chance to compensate – e.g. the page is closed) leaves no half state after a restart', async () => {
    // creation fails AND the compensating undo cannot run: what a closed page or a killed app would leave
    (db.sessions as unknown as { add: unknown }).add = () => Promise.reject(new Error('page closed'));
    (db.kv as unknown as { get: unknown }).get = () => Promise.reject(new Error('page closed'));
    await expect(PS.startFromDay(db, args)).rejects.toThrow();
    db.close();
    const reopened = new WeightDB(name); await reopened.open(); // application restart
    expect(await consistent(reopened)).toBe('a');
    reopened.close();
  });

  it('a start rejected because a workout is already running changes nothing (INV-S1 a)', async () => {
    await W.startWorkout(db, { programId: 'p', templateId: 'lb', week: 1, date: '2026-11-24', today: '2026-11-24' });
    await expect(PS.startFromDay(db, args)).rejects.toThrow(/still in progress/);
    expect((await state(db)).planned).toEqual(ORIGINAL);
    expect((await state(db)).undo).toBeUndefined();
  });

  it('duplicate start (double tap): one workout, one shift (INV-S2)', async () => {
    const r = await Promise.allSettled([PS.startFromDay(db, args), PS.startFromDay(db, args)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await consistent(db)).toBe('b');
  });

  it('two tabs start at the same time: one workout, one shift, no undo from the rejected tab (INV-S2, INV-S3)', async () => {
    const other = new WeightDB(name); await other.open();
    const r = await Promise.allSettled([PS.startFromDay(db, args), PS.startFromDay(other, args)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await consistent(db)).toBe('b');
    other.close();
  });

  it('an undo from an earlier operation cannot undo a later shift (INV-S3)', async () => {
    const first = await PS.startFromDay(db, args);
    const firstUndo = (await state(db)).undo!;
    await W.discardSession(db, first.id);
    expect(await PS.undoShift(db, firstUndo.id)).toBe(true); // its own undo works
    const second = await PS.startFromDay(db, { ...args, source: '2026-11-26' }); // a different shift
    const after = (await state(db)).planned;
    await W.discardSession(db, second.id);
    await expect(PS.undoShift(db, firstUndo.id)).rejects.toThrow(/no longer/); // the stale notification's undo
    expect((await state(db)).planned).toEqual(after);
  });

  it('a start confirmed on a preview of an older plan is refused when another tab changed the plan (INV-S4)', async () => {
    const preview = await PS.previewShift(db, args.today, args.source);
    const other = new WeightDB(name); await other.open();
    await other.schedules.update('sch', { updatedAt: '2026-11-24T08:00:00.000Z', planned: [...(await other.schedules.get('sch'))!.planned, { date: '2026-11-28', templateId: 'lb', week: 1, targetRpe: '7' }] });
    await expect(PS.startFromDay(db, { ...args, expected: preview.basis })).rejects.toThrow(/plan changed/);
    expect((await state(db)).running).toHaveLength(0);
    other.close();
  });
});
