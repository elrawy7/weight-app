/** PROG-07: start any planned day's workout today, shifting the plan onward (rule in src/domain/reschedule.ts). */
import type { WeightDB } from '../../db/schema';
import type { ID, ISODate, WorkoutProgram, WorkoutSchedule, WorkoutSession } from '../../db/types';
import { planShift, slotsBetween, scheduleEnd, ShiftError, type ShiftPlan, type Slot } from '../../domain/reschedule';
import { addDays, nowIso } from '../../domain/dates';
import * as R from '../../db/repos';
import { activeSession, buildTables, startWorkout, startWorkoutInTransaction, WorkoutError } from './workoutOps';

export const PLAN_UNDO_KEY = 'planUndo';
/**
 * P31-04: `id` is the id of the workout started with this shift – one undo record per operation; `scheduleAfter` is the
 * schedule's updatedAt the shift wrote, so an undo is refused once anything else changed the plan. Both are absent in
 * records written before this change, which keep the old behaviour.
 */
export interface PlanUndo { id?: string; scheduleAfter?: string; scheduleBefore: WorkoutSchedule; programBefore: Pick<WorkoutProgram, 'id' | 'endDate' | 'weeks'>; appliedAt: string; summary: string }
/**
 * P31-04: the plan a preview was computed from; a start confirmed on that preview is refused if the plan changed.
 * `effect` is the fingerprint of everything the confirmed operation would write – the picked workout, every move, the
 * plan's end and the program fields it extends. It is recomputed inside the transaction from the current data
 * (completed workouts, schedule, program) and must be identical (Codex review of 0948fe7).
 */
export interface PlanBasis { scheduleId: string; scheduleUpdatedAt: string; effect?: string }
export type ShiftPreview = ShiftPlan & { basis: PlanBasis };

/** Stable JSON (sorted keys) – the same data always gives the same string. */
const stable = (v: unknown): string => (v === null || typeof v !== 'object' ? JSON.stringify(v) ?? 'null'
  : Array.isArray(v) ? `[${v.map(stable).join(',')}]`
    : `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`);

/** P31-04: fingerprint of the effective result of a shift: exactly what applyShiftInTx and the new workout depend on. */
export function shiftEffect(program: WorkoutProgram, plan: ShiftPlan, today: ISODate, source: ISODate): string {
  const grows = !!(plan.newEnd && program.endDate && plan.newEnd > program.endDate);
  return stable({
    today, source, programId: program.id, scheduleId: plan.schedule.id,
    picked: plan.picked, replaced: plan.replaced, changes: plan.changes, oldEnd: plan.oldEnd, newEnd: plan.newEnd,
    planned: plan.schedule.planned, exceptions: plan.schedule.exceptions,
    programEndWrite: grows ? { from: program.endDate, to: plan.newEnd, lastWeek: program.weeks.at(-1) ?? null } : null,
  });
}

async function context(db: WeightDB) {
  const program = await R.activeProgram(db);
  if (!program) throw new ShiftError('No active program.');
  const schedule = await db.schedules.where('programId').equals(program.id).first();
  if (!schedule) throw new ShiftError('This program has no schedule.');
  const done = new Set((await db.sessions.where('status').equals('completed').toArray()).map((s) => `${s.localDate}|${s.templateId}`));
  const isDone = (d: ISODate, t: ID) => done.has(`${d}|${t}`);
  return { program, schedule, isDone };
}

export async function previewShift(db: WeightDB, today: ISODate, source: ISODate): Promise<ShiftPreview> {
  const { program, schedule, isDone } = await context(db);
  const plan = planShift({ schedule, weeks: program.weeks, programEnd: program.endDate, today, source, isDone });
  return { ...plan, basis: { scheduleId: schedule.id, scheduleUpdatedAt: schedule.updatedAt, effect: shiftEffect(program, plan, today, source) } };
}

/** Planned days you can pull into today: missed earlier days (not done, not moved) and the next upcoming ones. */
export async function shiftSources(db: WeightDB, today: ISODate, upcomingLimit = 10): Promise<{ missed: Slot[]; upcoming: Slot[]; todayDone: boolean }> {
  const { program, schedule, isDone } = await context(db);
  const start = program.startDate ?? schedule.startDate ?? addDays(today, -28);
  const end = scheduleEnd(schedule, program.endDate) ?? today;
  const missed = start < today ? slotsBetween(schedule, start, addDays(today, -1), program.weeks).filter((x) => !isDone(x.date, x.templateId)) : [];
  const upcoming = end > today ? slotsBetween(schedule, addDays(today, 1), end, program.weeks).filter((x) => !isDone(x.date, x.templateId)).slice(0, upcomingLimit) : [];
  const todaySlot = slotsBetween(schedule, today, today, program.weeks)[0];
  return { missed, upcoming, todayDone: !!todaySlot && isDone(today, todaySlot.templateId) };
}

/** Writes the shifted plan and its undo record – inside the caller's read-write transaction (P31-04). */
async function applyShiftInTx(db: WeightDB, program: WorkoutProgram, schedule: WorkoutSchedule, plan: ShiftPlan, summary: string, undoId: string): Promise<void> {
  const t = nowIso();
  const undo: PlanUndo = { id: undoId, scheduleAfter: t, scheduleBefore: schedule, programBefore: { id: program.id, endDate: program.endDate, weeks: program.weeks }, appliedAt: t, summary };
  await db.schedules.put({ ...plan.schedule, updatedAt: t });
  if (plan.newEnd && program.endDate && plan.newEnd > program.endDate) {
    // The plan grew past its last week: stretch the last week (and the program) so the extra day is shown in it.
    const weeks = program.weeks.map((w, i) => (i === program.weeks.length - 1 && plan.newEnd! > w.endDate ? { ...w, endDate: plan.newEnd! } : w));
    await db.programs.update(program.id, { endDate: plan.newEnd, weeks, updatedAt: t });
  }
  await db.kv.put({ key: PLAN_UNDO_KEY, value: undo });
}

/**
 * Undo the last plan shift. P31-04: `id` (the workout the shift was made for) ties an undo button to its own operation;
 * the undo is refused if it belongs to an older operation or if the plan changed after that shift.
 */
export async function undoShift(db: WeightDB, id?: string): Promise<boolean> {
  return db.transaction('rw', [db.schedules, db.programs, db.kv], async () => {
    const u = (await db.kv.get(PLAN_UNDO_KEY))?.value as PlanUndo | undefined;
    if (!u) return false;
    const current = await db.schedules.get(u.scheduleBefore.id);
    if ((id !== undefined && u.id !== undefined && u.id !== id) || (u.scheduleAfter !== undefined && current?.updatedAt !== u.scheduleAfter)) {
      throw new ShiftError('This undo no longer applies: the plan has changed since.');
    }
    await db.schedules.put({ ...u.scheduleBefore, updatedAt: nowIso() });
    await db.programs.update(u.programBefore.id, { endDate: u.programBefore.endDate, weeks: u.programBefore.weeks, updatedAt: nowIso() });
    await db.kv.delete(PLAN_UNDO_KEY);
    return true;
  });
}

/**
 * Start the workout of planned day `source` today. `shift` = move the plan onward (PROG-07); otherwise it is an extra
 * workout and the plan is not changed.
 * P31-04: with `shift`, the running-workout check, the plan shift, its undo record and the new workout are ONE read-write
 * transaction – a failure, a closed page or a second tab can never leave a shifted plan without its workout, and a
 * rejected attempt never touches another attempt's undo. `expected` (from previewShift) refuses the start if the plan
 * changed after the preview the user confirmed.
 */
export async function startFromDay(db: WeightDB, a: { today: ISODate; source: ISODate; shift: boolean; summary?: string; expected?: PlanBasis }): Promise<WorkoutSession> {
  if (!a.shift) {
    if (await activeSession(db)) throw new WorkoutError('Another workout is still in progress. Continue or finish it first.');
    const { program, schedule } = await context(db);
    const slot = slotsBetween(schedule, a.source, a.source, program.weeks)[0];
    if (!slot) throw new ShiftError('There is no workout planned on that day.');
    return startWorkout(db, { programId: program.id, templateId: slot.templateId, week: slot.week, date: a.today, today: a.today });
  }
  return db.transaction('rw', [...buildTables(db), db.schedules, db.programs, db.kv], async () => {
    if (await activeSession(db)) throw new WorkoutError('Another workout is still in progress. Continue or finish it first.');
    const { program, schedule, isDone } = await context(db);
    if (a.expected && (a.expected.scheduleId !== schedule.id || a.expected.scheduleUpdatedAt !== schedule.updatedAt)) {
      throw new ShiftError('The plan changed after you looked at it (for example in another tab). Nothing was moved – check the change again.');
    }
    const plan = planShift({ schedule, weeks: program.weeks, programEnd: program.endDate, today: a.today, source: a.source, isDone });
    // P31-04: recomputed here, inside the transaction – it must be exactly what the user confirmed
    if (a.expected?.effect !== undefined && a.expected.effect !== shiftEffect(program, plan, a.today, a.source)) {
      throw new ShiftError('The plan changed after you looked at it (for example in another tab). Nothing was moved – check the change again.');
    }
    const s = await startWorkoutInTransaction(db, { programId: program.id, templateId: plan.picked.templateId, week: plan.picked.week, date: a.today, today: a.today });
    await applyShiftInTx(db, program, schedule, plan, a.summary ?? '', s.id);
    return s;
  });
}
