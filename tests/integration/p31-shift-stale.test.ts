/**
 * P31-04 remaining finding (Codex review of 0948fe7): the confirmation was bound to the schedule's updatedAt only, but
 * the moves also depend on completed workouts and the program. Expected outcomes, defined independently of the code:
 *
 *   INV-C1  the schedule changes committed are exactly the changes in the preview the user confirmed; if anything that
 *           changes them (a workout completed in another tab, a schedule edit, a program change) happened after the
 *           preview, the start is refused with NO side effects: no workout, no schedule or program change, no undo.
 *   INV-C2  an unchanged preview still succeeds atomically (one workout, the confirmed moves, one undo record);
 *           an irrelevant change elsewhere does not refuse it.
 *   INV-C3  duplicate starts on one confirmation create one workout and one shift; a failure inside the operation
 *           leaves nothing behind.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { WeightDB } from '../../src/db/schema';
import { ensureSeed } from '../../src/db/seed';
import * as PS from '../../src/features/workout/planShift';
import * as W from '../../src/features/workout/workoutOps';

const T = '2026-01-01T00:00:00.000Z';
let name: string;
let db: WeightDB;
const args = { today: '2026-11-24', source: '2026-11-23', shift: true } as const;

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
beforeEach(async () => { name = `t-p31-stale-${Math.random()}`; db = new WeightDB(name); await db.open(); await ensureSeed(db); await setup(db); });

/** What the user confirmed, passed back exactly as the screen does (ShiftSheet passes `plan.basis`). */
const confirmed = (p: PS.ShiftPreview) => p.basis;

async function sideEffects(d: WeightDB) {
  return {
    schedule: JSON.stringify((await d.schedules.get('sch'))!.planned),
    program: JSON.stringify(await d.programs.get('p')),
    running: (await d.sessions.where('status').anyOf('active', 'paused').count()),
    undo: (await d.kv.get(PS.PLAN_UNDO_KEY)) ?? null,
  };
}
const completed = (d: WeightDB, id: string, date: string, templateId: string) =>
  d.sessions.add({ id, status: 'completed', programId: 'p', templateId, startedAt: null, endedAt: null, pausedMs: 0, localDate: date, notes: '', source: 'app', createdAt: T, updatedAt: T } as never);

describe('P31-04 – the committed moves are exactly the confirmed moves', () => {
  it('INV-C1: another tab completes a workout after the preview, changing the moves → refused, no side effects', async () => {
    const preview = await PS.previewShift(db, args.today, args.source);
    const other = new WeightDB(name); await other.open();
    await completed(other, 'done-lb', '2026-11-26', 'lb'); // Lower B already done on the 26th: it is no longer moved
    const fresh = await PS.previewShift(db, args.today, args.source);
    expect(JSON.stringify(fresh.changes)).not.toBe(JSON.stringify(preview.changes)); // precondition: the effective moves differ
    const before = await sideEffects(db);
    await expect(PS.startFromDay(db, { ...args, expected: confirmed(preview) as PS.PlanBasis })).rejects.toThrow(/changed/);
    expect(await sideEffects(db)).toEqual(before);
    other.close();
  });

  it('INV-C1: another tab changes the schedule after the preview → refused, no side effects', async () => {
    const preview = await PS.previewShift(db, args.today, args.source);
    const other = new WeightDB(name); await other.open();
    const sch = (await other.schedules.get('sch'))!;
    await other.schedules.put({ ...sch, planned: [...sch.planned, { date: '2026-11-25', templateId: 'lb', week: 1, targetRpe: '7' }] }); // same updatedAt
    const before = await sideEffects(db);
    await expect(PS.startFromDay(db, { ...args, expected: confirmed(preview) as PS.PlanBasis })).rejects.toThrow(/changed/);
    expect(await sideEffects(db)).toEqual(before);
    other.close();
  });

  it('INV-C1: a relevant program change after the preview (program extended) → refused, no side effects', async () => {
    const preview = await PS.previewShift(db, args.today, args.source);
    const other = new WeightDB(name); await other.open();
    // the program is extended to the 30th: the plan's end (and what the shift writes to the program) changes
    await other.programs.update('p', { endDate: '2026-11-30', weeks: [{ week: 1, startDate: '2026-11-21', endDate: '2026-11-30', phase: 'A', rpe: '7' }] });
    const fresh = await PS.previewShift(db, args.today, args.source);
    expect(JSON.stringify([fresh.changes, fresh.oldEnd, fresh.newEnd])).not.toBe(JSON.stringify([preview.changes, preview.oldEnd, preview.newEnd]));
    const before = await sideEffects(db);
    await expect(PS.startFromDay(db, { ...args, expected: confirmed(preview) as PS.PlanBasis })).rejects.toThrow(/changed/);
    expect(await sideEffects(db)).toEqual(before);
    other.close();
  });

  it('INV-C2: an unchanged preview succeeds with exactly the confirmed moves; an irrelevant change does not refuse it', async () => {
    const preview = await PS.previewShift(db, args.today, args.source);
    await completed(db, 'old', '2026-10-01', 'ua'); // long before this plan: changes nothing
    const s = await PS.startFromDay(db, { ...args, expected: confirmed(preview) as PS.PlanBasis });
    expect(s).toMatchObject({ templateId: 'ua', localDate: '2026-11-24' });
    expect((await db.schedules.get('sch'))!.planned).toEqual(preview.schedule.planned);
    expect((await db.kv.get(PS.PLAN_UNDO_KEY))?.value).toMatchObject({ id: s.id });
  });

  it('INV-C3: duplicate starts on one confirmation → one workout, one shift', async () => {
    const preview = await PS.previewShift(db, args.today, args.source);
    const r = await Promise.allSettled([1, 2].map(() => PS.startFromDay(db, { ...args, expected: confirmed(preview) as PS.PlanBasis })));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await db.sessions.where('status').anyOf('active', 'paused').count()).toBe(1);
    expect((await db.schedules.get('sch'))!.planned).toEqual(preview.schedule.planned);
  });

  it('INV-C3: a failure inside the operation leaves nothing behind', async () => {
    const preview = await PS.previewShift(db, args.today, args.source);
    const before = await sideEffects(db);
    const sessions = db.sessions as unknown as { add: (...a: unknown[]) => Promise<unknown> };
    const origAdd = sessions.add.bind(sessions);
    sessions.add = async () => { throw new Error('injected failure'); };
    await expect(PS.startFromDay(db, { ...args, expected: confirmed(preview) as PS.PlanBasis })).rejects.toThrow(/injected failure/);
    sessions.add = origAdd;
    expect(await sideEffects(db)).toEqual(before);
    expect(W).toBeDefined();
  });
});
