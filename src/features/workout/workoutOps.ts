/**
 * Active workout logic (Phase 2 core): WO-01…17, BR-PP, BR-SES, BR-PO, PROG-06.
 * All writes go straight to IndexedDB (BR-SES-02 – no save button).
 */
import type { WeightDB } from '../../db/schema';
import type {
  Exercise, ID, ISODate, PreviousPerformance, PreviousSet, SetType, WorkoutSession, WorkoutSessionExercise, WorkoutSet,
} from '../../db/types';
import { nowIso } from '../../domain/dates';
import { uuidv7 } from '../../domain/uuid';
import { setsForWeek } from '../../domain/schedule';
import { epley, setVolume } from '../../domain/e1rm';
import { snapWeight, type Suggestion, type WeightContext } from '../../domain/progression';
import type { PRType } from '../../domain/records';
import { exercisesOfSession, markRecordsDirty, prEventsFor, recomputeRecords } from '../progress/recordsOps';

export class WorkoutError extends Error {}

/** `dateSource` values: live sessions run a clock/timer; back-logged ones (a past day) don't. */
export const DATE_SOURCE_LIVE = 'start time';
export const DATE_SOURCE_BACKLOG = 'logged afterwards for this date';

const sortKey = (s: Pick<WorkoutSession, 'localDate' | 'startedAt'>) => `${s.localDate}|${s.startedAt ?? ''}`;

/* ───────────── previous performance (BR-PP) ───────────── */

/**
 * BR-PP-01/02/07: latest completed (not discarded) session BEFORE `before` that has at least one completed working set
 * of the exercise. Program/template ignored (cross-program).
 */
export async function previousPerformance(db: WeightDB, exerciseId: ID, before: Pick<WorkoutSession, 'id' | 'localDate' | 'startedAt'>): Promise<PreviousPerformance | null> {
  // (not wrapped in one read transaction: measured on CI, requests inside one transaction are served one after
  // another – 34 ms – while separate parallel reads took 26 ms)
  // NFR-PERF-04 (< 20 ms with 10 years): few round trips to the database – the exercise's entries and the newest
  // workouts are read together, then the sets of several candidates at once – and only the newest workouts are read
  const newest = (offset: number, n: number) => db.sessions.where('localDate').belowOrEqual(before.localDate).reverse().offset(offset).limit(n).toArray();
  const PAGE0 = 24;
  const [ses, page0] = await Promise.all([db.sessionExercises.where('exerciseId').equals(exerciseId).toArray(), newest(0, PAGE0)]);
  if (!ses.length) return null;
  const bySession = new Map<ID, WorkoutSessionExercise[]>();
  for (const x of ses) bySession.set(x.sessionId, [...(bySession.get(x.sessionId) ?? []), x]);
  const limit = sortKey(before);
  const found: { se: WorkoutSessionExercise; s: WorkoutSession; working: WorkoutSet[]; warm: WorkoutSet[]; failed: WorkoutSet[] }[] = [];
  // A-06: completed sets count whatever happened to the exercise afterwards (skipped remainder, replaced)
  const candidatesOf = (list: WorkoutSession[]) => list
    .filter((s) => bySession.has(s.id) && s.id !== before.id && s.status === 'completed' && sortKey(s) < limit)
    .flatMap((s) => (bySession.get(s.id) ?? []).map((se) => ({ se, s })))
    .sort((a, b) => sortKey(b.s).localeCompare(sortKey(a.s)) || b.se.orderIndex - a.se.orderIndex);
  // One loop, no inner async functions (this also runs inside a caller's transaction – startWorkout – where only
  // Dexie promises may be awaited). Candidates come newest first from: all workouts of the exercise (few), or a walk
  // over the newest workouts by date (many; whole days at a time), then – after ~200 workouts – the rest directly.
  let queue: { se: WorkoutSessionExercise; s: WorkoutSession }[] = [];
  let source: 'bulk' | 'walk' | 'rest' | 'done' = bySession.size <= 40 ? 'bulk' : 'walk';
  const seen = new Set<ID>();
  let offset = 0, page = PAGE0;
  let batch: WorkoutSession[] | null = page0;
  while (found.length < 2) {
    if (queue.length) {
      // newest first: the sets of up to 3 candidates per round trip
      const group = queue.splice(0, 3);
      const setLists = await Promise.all(group.map((c) => db.sets.where('sessionExerciseId').equals(c.se.id).sortBy('orderIndex')));
      for (const [k, c] of group.entries()) {
        if (found.length === 2) break;
        const sets = setLists[k].filter((x) => x.completed === 1);
        const working = sets.filter((x) => x.setType !== 'warmup' && !isFailedAttempt(x));
        const failed = sets.filter((x) => x.setType !== 'warmup' && isFailedAttempt(x));
        // R-01: a workout where every set failed is still "last time"
        if (working.length || failed.length) found.push({ ...c, working, warm: sets.filter((x) => x.setType === 'warmup'), failed });
      }
      continue;
    }
    if (source === 'done') break;
    if (source === 'bulk') {
      queue = candidatesOf((await db.sessions.bulkGet([...bySession.keys()])).filter((s): s is WorkoutSession => !!s));
      source = 'done';
    } else if (source === 'walk') {
      if (seen.size >= 200) { source = 'rest'; continue; }
      batch ??= await newest(offset, page);
      if (!batch.length) { source = 'done'; continue; }
      let use = batch;
      if (batch.length === page) {
        const lastDate = batch[batch.length - 1].localDate;
        const cut = batch.filter((s) => s.localDate !== lastDate);
        if (!cut.length) { page *= 2; batch = null; continue; } // one date fills the page: read a bigger page
        use = cut;
      }
      batch = null;
      offset += use.length;
      for (const s of use) seen.add(s.id);
      queue = candidatesOf(use);
      page = Math.min(page * 2, 192);
    } else {
      const rest = [...bySession.keys()].filter((id) => !seen.has(id));
      queue = rest.length ? candidatesOf((await db.sessions.bulkGet(rest)).filter((s): s is WorkoutSession => !!s)) : [];
      source = 'done';
    }
  }
  if (!found.length) return null;
  const [p, older] = found;
  const tpl = p.s.templateName !== undefined ? { name: p.s.templateName } : p.s.templateId ? await db.templates.get(p.s.templateId) : undefined;
  const map = (x: WorkoutSet): PreviousSet => ({ weightKg: x.weightKg, reps: x.reps, setType: x.setType, durationSec: x.durationSec ?? null, ...(x.rpe != null ? { rpe: x.rpe } : {}) });
  return {
    sessionId: p.s.id, localDate: p.s.localDate, sets: p.working.map(map), warmups: p.warm.map(map), painScore: p.se.painScore ?? null, templateName: tpl?.name,
    olderSets: older?.working.map(map), ...(p.failed.length ? { failed: p.failed.map(map) } : {}),
  };
}

/** BR-PP-03: align today's working set n with previous working set n; extra rows prefill from the previous last set. */
export function alignedPrevious(prev: PreviousPerformance | null | undefined, workingIndex: number): { shown: PreviousSet | null; prefill: PreviousSet | null } {
  if (!prev || !prev.sets.length) return { shown: null, prefill: null };
  const s = prev.sets[workingIndex];
  return s ? { shown: s, prefill: s } : { shown: null, prefill: prev.sets[prev.sets.length - 1] };
}

/* Progression suggestions live in src/domain/progression.ts (Phase 3 engine). */

/* ───────────── start / continue ───────────── */

export async function activeSession(db: WeightDB): Promise<WorkoutSession | undefined> {
  return (await db.sessions.where('status').anyOf('active', 'paused').toArray()).sort((a, b) => sortKey(b).localeCompare(sortKey(a)))[0];
}

export interface StartArgs { programId?: ID; templateId?: ID; week: number | null; date: ISODate; today: ISODate }

/** WO-01 + PROG-06/BR-SES-01: snapshot targets from the template and freeze previous performance per exercise. */
/** Tables a workout is built from – one read-write transaction over them makes creation atomic (A-01/A-02). */
export const buildTables = (db: WeightDB) => [db.sessions, db.sessionExercises, db.sets, db.exercises, db.templateExercises, db.templates];
/** Runs `fn` in the read-write transaction workouts are built in (A-01) – for other creation paths (repeat). */
export const inBuildTransaction = <T>(db: WeightDB, fn: () => Promise<T>): Promise<T> => db.transaction('rw', buildTables(db), fn);

/**
 * A-01: the session, its exercises and their sets are created in ONE read-write transaction. A failure rolls everything
 * back; IndexedDB serialises read-write transactions on the same stores – also across tabs – so the "one running
 * workout" check inside the transaction cannot be raced by a double tap or a second tab.
 */
export function startWorkout(db: WeightDB, a: StartArgs): Promise<WorkoutSession> {
  if (a.date > a.today) return Promise.reject(new WorkoutError('You can only log today or a past day.'));
  return db.transaction('rw', buildTables(db), () => startWorkoutTx(db, a));
}


/** Creates the workout inside the caller's read-write transaction, which must include buildTables (P31-04). */
export function startWorkoutInTransaction(db: WeightDB, a: StartArgs): Promise<WorkoutSession> {
  if (a.date > a.today) return Promise.reject(new WorkoutError('You can only log today or a past day.'));
  return startWorkoutTx(db, a);
}

async function startWorkoutTx(db: WeightDB, a: StartArgs): Promise<WorkoutSession> {
  const running = await activeSession(db);
  if (running) throw new WorkoutError('Another workout is still in progress. Continue or finish it first.'); // BR-SES-05
  const t = nowIso();
  const s: WorkoutSession = {
    id: uuidv7(), programId: a.programId, templateId: a.templateId, programWeek: a.week ?? undefined, status: 'active', startedAt: t, endedAt: null, pausedMs: 0,
    localDate: a.date, notes: '', source: 'app', logType: 'full', lastActivityAt: t, pausedAt: null, createdAt: t, updatedAt: t,
    dateSource: a.date === a.today ? DATE_SOURCE_LIVE : DATE_SOURCE_BACKLOG,
  };
  if (a.templateId) { const tpl = await db.templates.get(a.templateId); if (tpl) s.templateName = tpl.name; }
  const rows = a.templateId ? await db.templateExercises.where('[templateId+orderIndex]').between([a.templateId, -Infinity], [a.templateId, Infinity]).toArray() : [];
  await db.sessions.add(s);
  for (const [i, r] of rows.entries()) await addExerciseTx(db, s, r.exerciseId, i + 1, { targetSets: setsForWeek(r.targetSetsByWeek, a.week), targetReps: r.targetReps, restSec: r.restSec, templateExerciseId: r.id, role: r.role, templateNotes: r.notes }, r.supersetGroup);
  return s;
}

type Snap = { targetSets?: number; targetReps?: string; restSec?: number; templateExerciseId?: ID; role?: string; templateNotes?: string };

/** Adds an exercise with frozen previous performance and empty set rows – atomically (joins an outer transaction). */
export function addExerciseToSession(db: WeightDB, s: WorkoutSession, exerciseId: ID, orderIndex: number, snap: Snap = {}, supersetGroup: string | null = null): Promise<WorkoutSessionExercise> {
  return db.transaction('rw', buildTables(db), () => addExerciseTx(db, s, exerciseId, orderIndex, snap, supersetGroup));
}

async function addExerciseTx(db: WeightDB, s: WorkoutSession, exerciseId: ID, orderIndex: number, snap: Snap, supersetGroup: string | null): Promise<WorkoutSessionExercise> {
  const ex = await db.exercises.get(exerciseId);
  if (!ex) throw new WorkoutError('Unknown exercise.');
  const t = nowIso();
  const isCardio = ex.mechanic === 'cardio' || snap.role === 'cardio';
  const previous = await previousPerformance(db, exerciseId, s);
  const se: WorkoutSessionExercise = {
    id: uuidv7(), sessionId: s.id, exerciseId, orderIndex, status: 'pending', supersetGroup,
    snapshot: { ...snap, restSec: snap.restSec ?? ex.defaultRestSec, previous }, notes: '', painScore: null, createdAt: t, updatedAt: t,
    ...(isCardio ? { cardio: {} } : {}),
  };
  await db.sessionExercises.add(se);
  if (!isCardio) {
    const n = Math.max(1, snap.targetSets ?? previous?.sets.length ?? 3);
    await db.sets.bulkAdd(Array.from({ length: n }, (_, i) => newSet(se.id, i + 1, 'working', t)));
  }
  return se;
}

const newSet = (seId: ID, order: number, setType: SetType, t: string): WorkoutSet => ({
  id: uuidv7(), sessionExerciseId: seId, orderIndex: order, setType, weightKg: null, inputUnit: 'kg', reps: null, rpe: null, completed: 0, completedAt: null,
  side: 'both', setTypeConfidence: 'recorded', createdAt: t, updatedAt: t,
});

/** Tables of a set / exercise edit together with its bookkeeping (activity time, edited marker, records marker). */
const editTables = (db: WeightDB) => [db.sets, db.sessionExercises, db.sessions, db.exercises, db.kv];

/**
 * Inside an `editTables` transaction, in the SAME transaction as the change (S-01): a running workout gets its
 * activity time; an already logged workout gets the "edited" marker and the records dirty marker (A-03, HIST-03).
 * Returns the exercises whose records must be rebuilt after the transaction.
 */
async function noteChangeTx(db: WeightDB, sessionId: ID, exerciseId: ID): Promise<ID[]> {
  const s = await db.sessions.get(sessionId);
  if (!s || s.status === 'discarded') return [];
  const t = nowIso();
  if (s.status === 'completed') {
    await db.sessions.update(sessionId, { editedAt: t, updatedAt: t });
    await markRecordsDirty(db, [exerciseId]);
    return [exerciseId];
  }
  await db.sessions.update(sessionId, { lastActivityAt: t, updatedAt: t });
  return [];
}
/** BR-PR-05 after an edit of a logged workout; if this is interrupted the dirty marker makes start-up finish it. */
async function rebuildAfter(db: WeightDB, ids: ID[]) {
  if (ids.length) await recomputeRecords(db, ids);
}

/* ───────────── set editing (WO-04/05/06) ───────────── */

type SetPatch = Partial<Pick<WorkoutSet, 'weightKg' | 'reps' | 'rpe' | 'setType' | 'durationSec' | 'distanceM'>>;

/** A-05: reject NaN, ±Infinity, out-of-range and malformed values; normalise loads to grams. Throws WorkoutError. */
export function validateSetPatch(patch: SetPatch): SetPatch {
  const out: SetPatch = { ...patch };
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  if (patch.reps != null && (!num(patch.reps) || !Number.isInteger(patch.reps) || patch.reps < 0 || patch.reps > 200)) throw new WorkoutError('Reps must be a whole number 0–200.');
  if (patch.weightKg != null) {
    if (!num(patch.weightKg) || patch.weightKg < 0 || patch.weightKg > 1000) throw new WorkoutError('Weight must be a number between 0 and 1000 kg.');
    out.weightKg = Math.round(patch.weightKg * 1000) / 1000;
  }
  if (patch.rpe != null && (!num(patch.rpe) || patch.rpe < 6 || patch.rpe > 10 || (patch.rpe * 2) % 1 !== 0)) throw new WorkoutError('RPE must be 6–10 in 0.5 steps.');
  if (patch.durationSec != null && (!num(patch.durationSec) || !Number.isInteger(patch.durationSec) || patch.durationSec < 1 || patch.durationSec > 36000)) throw new WorkoutError('Seconds must be a whole number 1–36000.');
  if (patch.distanceM != null && (!num(patch.distanceM) || patch.distanceM < 0 || patch.distanceM > 1_000_000)) throw new WorkoutError('Distance must be between 0 and 1000 km.');
  if (patch.setType != null && !['working', 'warmup', 'drop', 'failure'].includes(patch.setType)) throw new WorkoutError('Unknown set type.');
  return out;
}

/**
 * Read + write of a set happen in one read-write transaction that is opened synchronously when called, so edits and
 * ✓ taps are applied in the order the user made them (A-05: a value typed just before ✓ is never lost).
 */
export async function updateSet(db: WeightDB, setId: ID, patch: SetPatch) {
  let clean: SetPatch;
  try { clean = validateSetPatch(patch); } catch (e) { return Promise.reject(e); }
  const ids = await db.transaction('rw', editTables(db), async () => {
    const set = await db.sets.get(setId);
    if (!set) throw new WorkoutError('Set not found.');
    const se = await db.sessionExercises.get(set.sessionExerciseId);
    if (set.completed === 1) {
      // a completed set must keep every value its exercise requires (0 reps stays allowed: a failed attempt)
      const ex = se ? await db.exercises.get(se.exerciseId) : undefined;
      const merged = { ...set, ...clean };
      const measure = ex?.tracking === 'duration' || (!ex && set.durationSec != null && set.reps == null) ? 'duration' : 'reps';
      completedValues(ex, merged, { weightKg: null, reps: null, durationSec: null }, measure);
    }
    await db.sets.update(setId, { ...clean, updatedAt: nowIso() });
    return se ? noteChangeTx(db, se.sessionId, se.exerciseId) : [];
  });
  await rebuildAfter(db, ids);
}

/**
 * WO-04 AC1 / WO-05 AC1: ticking ✓ records the shown values; empty fields take the ghost (prefill) values.
 * Returns whether a rest timer should start (BR-TIMER-01: not inside a superset round, not for warm-ups).
 */
/**
 * A-05: what a completed set must contain, by tracking type and load mode. Ghost (prefilled) values count as entered –
 * they are shown in the field. Throws a WorkoutError naming the missing value.
 */
export function completedValues(ex: Pick<Exercise, 'loadMode' | 'tracking'> | undefined, set: Pick<WorkoutSet, 'weightKg' | 'reps' | 'durationSec'>,
  ghost: { weightKg: number | null; reps: number | null; durationSec?: number | null }, measure: 'reps' | 'duration'): Partial<WorkoutSet> {
  const lm = ex?.loadMode ?? 'total';
  const w = set.weightKg ?? ghost.weightKg ?? null;
  let weightKg: number | null;
  if (lm === 'total' || lm === 'per_hand' || lm === 'stack') {
    if (w == null) throw new WorkoutError('Enter the weight first.');
    weightKg = w;
  } else if (lm === 'assist') {
    if (w == null) throw new WorkoutError('Enter the assistance (kg) first – 0 for none.');
    weightKg = w;
  } else if (lm === 'bodyweight') weightKg = w ?? 0; // no external load
  else weightKg = w; // band / none: no load to record
  if (measure === 'duration') {
    const d = set.durationSec ?? ghost.durationSec ?? null;
    if (d == null || !Number.isFinite(d) || d < 1) throw new WorkoutError('Enter the seconds first.');
    return { weightKg, durationSec: d };
  }
  const reps = set.reps ?? ghost.reps;
  if (reps == null || !Number.isFinite(reps)) throw new WorkoutError('Enter the reps first.');
  return { weightKg, reps };
}

/** A-05: a completed set with 0 reps is a failed attempt – recorded, but never counted as a working set. */
export const isFailedAttempt = (s: Pick<WorkoutSet, 'completed' | 'reps' | 'durationSec'>) => s.completed === 1 && s.reps === 0 && !s.durationSec;

export async function toggleSetComplete(db: WeightDB, setId: ID, ghost: { weightKg: number | null; reps: number | null; durationSec?: number | null }, measure: 'reps' | 'duration' = 'reps'): Promise<{ completed: boolean; startRest: boolean; restSec: number }> {
  // read + write in one transaction opened now → ordered after any edit made before this tap (A-05)
  // E-06: the set, the exercise status and the session's activity time change in ONE transaction (one screen update)
  const { se, completed, set, ids } = await db.transaction('rw', editTables(db), async () => {
    const set = await db.sets.get(setId);
    if (!set) throw new WorkoutError('Set not found.');
    const se = (await db.sessionExercises.get(set.sessionExerciseId))!;
    const t = nowIso();
    if (set.completed) {
      await db.sets.update(setId, { completed: 0, completedAt: null, updatedAt: t });
      // A-07: undoing the set that started the rest timer stops it
      const cur = (await db.kv.get(REST_KEY))?.value as RestTimerState | undefined;
      if (cur?.setId === setId) await db.kv.delete(REST_KEY);
      await refreshExerciseStatus(db, se.id);
      return { se, completed: false, set, ids: await noteChangeTx(db, se.sessionId, se.exerciseId) };
    }
    const ex = await db.exercises.get(se.exerciseId);
    const vals = completedValues(ex, set, ghost, measure);
    validateSetPatch(vals as SetPatch);
    await db.sets.update(setId, { ...vals, completed: 1, completedAt: t, updatedAt: t });
    await refreshExerciseStatus(db, se.id);
    return { se, completed: true, set, ids: await noteChangeTx(db, se.sessionId, se.exerciseId) };
  });
  await rebuildAfter(db, ids);
  const restSec = se.snapshot?.restSec ?? 90;
  if (!completed) return { completed: false, startRest: false, restSec: 0 };
  if (set.setType === 'warmup') return { completed: true, startRest: false, restSec };
  return { completed: true, startRest: await isEndOfSupersetRound(db, se, setId), restSec };
}

/**
 * BR-TIMER-01 / A-07: inside a superset, rest starts when the ROUND is complete – i.e. every exercise of the group that
 * has a working set at this position (and isn't skipped or replaced) has completed it. Order of completion, unequal set
 * counts and skipped partners are all handled.
 */
export async function isEndOfSupersetRound(db: WeightDB, se: WorkoutSessionExercise, setId?: ID): Promise<boolean> {
  if (!se.supersetGroup) return true;
  const working = async (id: ID) => (await db.sets.where('sessionExerciseId').equals(id).sortBy('orderIndex')).filter((x) => x.setType !== 'warmup');
  const mine = await working(se.id);
  const pos = setId ? mine.findIndex((x) => x.id === setId) : mine.filter((x) => x.completed).length - 1;
  if (pos < 0) return true;
  const group = (await db.sessionExercises.where('sessionId').equals(se.sessionId).toArray())
    .filter((x) => x.supersetGroup === se.supersetGroup && x.id !== se.id && x.status !== 'skipped' && x.status !== 'replaced' && !x.skippedRemaining);
  for (const other of group) {
    const sets = await working(other.id);
    if (sets[pos] && !sets[pos].completed) return false;
  }
  return true;
}

async function refreshExerciseStatus(db: WeightDB, seId: ID) {
  const se = await db.sessionExercises.get(seId);
  if (!se || se.status === 'skipped' || se.status === 'replaced' || se.skippedRemaining) return;
  const sets = await db.sets.where('sessionExerciseId').equals(seId).toArray();
  const done = sets.filter((s) => s.completed).length;
  const status = done === 0 ? 'pending' : done === sets.length ? 'completed' : 'in_progress';
  if (status !== se.status) await db.sessionExercises.update(seId, { status, updatedAt: nowIso() });
}

export async function addSet(db: WeightDB, seId: ID, setType: SetType = 'working'): Promise<WorkoutSet> {
  // S-01: the new set, the exercise status and the bookkeeping commit together (all or nothing)
  const { s: added, ids } = await db.transaction('rw', editTables(db), async () => {
    const se = await db.sessionExercises.get(seId);
    if (!se) throw new WorkoutError('Exercise not found in session.');
    const sets = await db.sets.where('sessionExerciseId').equals(seId).sortBy('orderIndex');
    const last = sets[sets.length - 1];
    const s = { ...newSet(seId, (last?.orderIndex ?? 0) + 1, setType, nowIso()), weightKg: last?.weightKg ?? null, reps: last?.reps ?? null, durationSec: last?.durationSec ?? null };
    await db.sets.add(s);
    await refreshExerciseStatus(db, seId);
    return { s, ids: await noteChangeTx(db, se.sessionId, se.exerciseId) };
  });
  await rebuildAfter(db, ids);
  return added;
}

/** Remove a set; returns it so the UI can offer undo (WO-05 AC3). */
export async function removeSet(db: WeightDB, setId: ID): Promise<WorkoutSet> {
  const { set, ids } = await db.transaction('rw', editTables(db), async () => {
    const set = await db.sets.get(setId);
    if (!set) throw new WorkoutError('Set not found.');
    await db.sets.delete(setId);
    await refreshExerciseStatus(db, set.sessionExerciseId);
    const se = await db.sessionExercises.get(set.sessionExerciseId);
    return { set, ids: se ? await noteChangeTx(db, se.sessionId, se.exerciseId) : [] };
  });
  await rebuildAfter(db, ids);
  return set;
}
export async function restoreSet(db: WeightDB, set: WorkoutSet) {
  const ids = await db.transaction('rw', editTables(db), async () => {
    const se = await db.sessionExercises.get(set.sessionExerciseId);
    if (!se) throw new WorkoutError('Exercise not found in session.');
    await db.sets.put(set);
    await refreshExerciseStatus(db, set.sessionExerciseId);
    return noteChangeTx(db, se.sessionId, se.exerciseId);
  });
  await rebuildAfter(db, ids);
}

/**
 * "Use suggestion" (BR-PO-09/10): fills the not-yet-completed working sets from the aligned previous set with the
 * suggested change, snapped to achievable loads. A deload also removes one empty set.
 */
export async function applySuggestion(db: WeightDB, seId: ID, sug: Pick<Suggestion, 'deltaKg' | 'factor' | 'snap' | 'repsTarget' | 'setsDelta'>, weights: WeightContext) {
  // S-03: removing a set and filling the others is one transaction (all or nothing)
  const ids = await db.transaction('rw', editTables(db), async () => {
  const se = await db.sessionExercises.get(seId);
  if (!se) return [];
  const prev = se.snapshot?.previous;
  let sets = (await db.sets.where('sessionExerciseId').equals(seId).sortBy('orderIndex')).filter((s) => s.setType !== 'warmup');
  if (sug.setsDelta && sug.setsDelta < 0) {
    const drop = sets.filter((s) => !s.completed).slice(sug.setsDelta);
    if (sets.length - drop.length >= 1) { await db.sets.bulkDelete(drop.map((s) => s.id)); sets = sets.filter((s) => !drop.includes(s)); }
  }
  for (const [i, s] of sets.entries()) {
    if (s.completed) continue;
    const { prefill } = alignedPrevious(prev, i);
    if (prefill?.weightKg == null) continue;
    const raw = sug.factor ? prefill.weightKg * sug.factor : prefill.weightKg + sug.deltaKg;
    const w = snapWeight(Math.max(0, raw), weights, sug.snap);
    await db.sets.update(s.id, { weightKg: w, reps: sug.repsTarget ?? s.reps, updatedAt: nowIso() });
  }
  await refreshExerciseStatus(db, seId);
  return noteChangeTx(db, se.sessionId, se.exerciseId);
  });
  await rebuildAfter(db, ids);
}

/* ───────────── exercise-level actions (WO-07/08/13/14) ───────────── */

/**
 * A-06 / BR-SES-11: skipping an exercise that already has completed sets means "skip the remaining sets" – the done
 * sets stay valid performance (status completed, `skippedRemaining`). With nothing done it is skipped.
 */
export async function skipExercise(db: WeightDB, seId: ID, skip = true) {
  const ids = await db.transaction('rw', editTables(db), async () => {
    const se = await db.sessionExercises.get(seId);
    if (!se) return [];
    const done = await db.sets.where('sessionExerciseId').equals(seId).filter((x) => x.completed === 1).count();
    if (skip) await db.sessionExercises.update(seId, done ? { status: 'completed', skippedRemaining: true, updatedAt: nowIso() } : { status: 'skipped', skippedRemaining: false, updatedAt: nowIso() });
    else { await db.sessionExercises.update(seId, { status: 'pending', skippedRemaining: false, updatedAt: nowIso() }); await refreshExerciseStatus(db, seId); }
    return noteChangeTx(db, se.sessionId, se.exerciseId);
  });
  await rebuildAfter(db, ids);
}

/** BR-SES-10: replacement gets its own previous performance; original marked replaced. */
/**
 * WO-08 replace. R-02: creating the replacement, marking the original replaced and renumbering happen in ONE
 * transaction (all or nothing, serialised against a second tab). Idempotent: repeating the same replacement returns
 * the existing one; replacing an already replaced exercise with something else is refused.
 */
export function replaceExercise(db: WeightDB, seId: ID, newExerciseId: ID): Promise<WorkoutSessionExercise> {
  return db.transaction('rw', buildTables(db), async () => {
    const se = await db.sessionExercises.get(seId);
    if (!se) throw new WorkoutError('Exercise not found in session.');
    if (se.status === 'replaced') {
      const existing = se.replacedById ? await db.sessionExercises.get(se.replacedById) : undefined;
      if (existing && existing.exerciseId === newExerciseId) return existing; // retry / second tap
      throw new WorkoutError('This exercise has already been replaced.');
    }
    const s = await db.sessions.get(se.sessionId);
    if (!s) throw new WorkoutError('Session not found.');
    const { previous: _ignored, ...targets } = se.snapshot ?? {};
    void _ignored;
    const rep = await addExerciseTx(db, s, newExerciseId, se.orderIndex + 0.5, targets, se.supersetGroup);
    await db.sessionExercises.update(seId, { status: 'replaced', replacedById: rep.id, updatedAt: nowIso() });
    await normalizeOrder(db, s.id);
    return (await db.sessionExercises.get(rep.id))!;
  });
}

export async function addExercise(db: WeightDB, sessionId: ID, exerciseId: ID): Promise<WorkoutSessionExercise> {
  const s = await db.sessions.get(sessionId);
  if (!s) throw new WorkoutError('Session not found.');
  const n = await db.sessionExercises.where('sessionId').equals(sessionId).count();
  const ex = await db.exercises.get(exerciseId);
  return addExerciseToSession(db, s, exerciseId, n + 1, { targetSets: 3, restSec: ex?.defaultRestSec });
}

export async function moveExercise(db: WeightDB, sessionId: ID, seId: ID, dir: -1 | 1) {
  // read and renumber in one transaction, so a move in another tab in between cannot be undone or duplicated
  await db.transaction('rw', db.sessionExercises, async () => {
    const list = (await db.sessionExercises.where('sessionId').equals(sessionId).toArray()).sort((a, b) => a.orderIndex - b.orderIndex);
    const i = list.findIndex((x) => x.id === seId), j = i + dir;
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    for (const [k, x] of list.entries()) if (x.orderIndex !== k + 1) await db.sessionExercises.update(x.id, { orderIndex: k + 1 });
  });
}

async function normalizeOrder(db: WeightDB, sessionId: ID) {
  const list = (await db.sessionExercises.where('sessionId').equals(sessionId).toArray()).sort((a, b) => a.orderIndex - b.orderIndex);
  for (const [k, x] of list.entries()) if (x.orderIndex !== k + 1) await db.sessionExercises.update(x.id, { orderIndex: k + 1 });
}

export async function setExerciseNotes(db: WeightDB, seId: ID, notes: string) {
  if (notes.length > 2000) throw new WorkoutError('Notes can be up to 2000 characters.');
  const n = await db.sessionExercises.update(seId, { notes, updatedAt: nowIso() });
  if (!n) throw new WorkoutError('Exercise not found.');
}
/** A-04: the workout note, saved while typing (before Finish). */
export async function setSessionNotes(db: WeightDB, sessionId: ID, notes: string) {
  if (notes.length > 5000) throw new WorkoutError('Notes can be up to 5000 characters.');
  const n = await db.sessions.update(sessionId, { notes, updatedAt: nowIso() });
  if (!n) throw new WorkoutError('Workout not found.');
}
export async function setPain(db: WeightDB, seId: ID, painScore: number | null) {
  if (painScore !== null && (!Number.isInteger(painScore) || painScore < 0 || painScore > 10)) throw new WorkoutError('Pain must be 0–10.');
  await db.sessionExercises.update(seId, { painScore, updatedAt: nowIso() });
}
/** Merges the patch into the stored cardio values (safe against fast consecutive edits). `done` undefined = keep status. */
export async function setCardio(db: WeightDB, seId: ID, patch: WorkoutSessionExercise['cardio'], done?: boolean) {
  const lim: Record<string, [number, number]> = { durationMin: [0, 600], distanceM: [0, 1_000_000], inclinePct: [0, 40], speedKmh: [0, 40], rounds: [0, 100], roundMin: [0, 60] };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined) continue;
    const [lo, hi] = lim[k] ?? [0, 1e6];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new WorkoutError(`${k} must be a number between ${lo} and ${hi}.`);
  }
  const ids = await db.transaction('rw', editTables(db), async () => {
    const se = await db.sessionExercises.get(seId);
    if (!se) return [];
    const cardio = { ...(se.cardio ?? {}), ...patch };
    for (const k of Object.keys(cardio) as (keyof typeof cardio)[]) if (cardio[k] === undefined) delete cardio[k];
    await db.sessionExercises.update(seId, { cardio, ...(done === undefined ? {} : { status: done ? 'completed' : 'pending' }), updatedAt: nowIso() });
    // cardio minutes / distance count toward records (duration, distance) – a logged workout is marked like a set edit
    return noteChangeTx(db, se.sessionId, se.exerciseId);
  });
  await rebuildAfter(db, ids);
}

/* ───────────── pause / finish / discard (WO-10, BR-SES-06/07/08/09) ───────────── */

export function pauseSession(db: WeightDB, id: ID, pause: boolean): Promise<void> {
  // read-modify-write in one transaction: a double tap (or two tabs) cannot add the paused time twice
  return db.transaction('rw', db.sessions, async () => {
    const s = await db.sessions.get(id);
    if (!s) return;
    const t = nowIso();
    if (pause && s.status === 'active') await db.sessions.update(id, { status: 'paused', pausedAt: t, updatedAt: t });
    if (!pause && s.status === 'paused') {
      const extra = s.pausedAt ? Date.now() - new Date(s.pausedAt).getTime() : 0;
      await db.sessions.update(id, { status: 'active', pausedMs: s.pausedMs + extra, pausedAt: null, updatedAt: t });
    }
  });
}

/** Elapsed training time in ms (BR-SES-08). */
export function elapsedMs(s: Pick<WorkoutSession, 'startedAt' | 'endedAt' | 'pausedMs' | 'pausedAt'>, now = Date.now()): number {
  if (!s.startedAt) return 0;
  const end = s.endedAt ? new Date(s.endedAt).getTime() : s.pausedAt ? new Date(s.pausedAt).getTime() : now;
  return Math.max(0, end - new Date(s.startedAt).getTime() - (s.pausedMs ?? 0));
}

export interface SessionSummary { durationMin: number; setsDone: number; setsPlanned: number; volumeKg: number; incomplete: string[]; painFlags: string[]; exercisesDone: number }

export async function summarize(db: WeightDB, id: ID): Promise<SessionSummary> {
  const s = (await db.sessions.get(id))!;
  const ses = (await db.sessionExercises.where('sessionId').equals(id).toArray()).sort((a, b) => a.orderIndex - b.orderIndex);
  const exs = new Map((await db.exercises.bulkGet(ses.map((x) => x.exerciseId))).filter((e): e is Exercise => !!e).map((e) => [e.id, e]));
  let setsDone = 0, setsPlanned = 0, volumeKg = 0, exercisesDone = 0;
  const incomplete: string[] = [], painFlags: string[] = [];
  for (const se of ses) {
    const ex = exs.get(se.exerciseId);
    const sets = await db.sets.where('sessionExerciseId').equals(se.id).toArray();
    const working = sets.filter((x) => x.setType !== 'warmup');
    const done = working.filter((x) => x.completed && !isFailedAttempt(x));
    if (se.status === 'replaced') { setsDone += done.length; setsPlanned += done.length; for (const x of done) volumeKg += setVolume(x.weightKg, x.reps, ex?.loadMode ?? 'total'); continue; } // A-06
    if (se.status !== 'skipped') setsPlanned += se.skippedRemaining ? done.length : working.length;
    setsDone += done.length;
    for (const x of done) volumeKg += setVolume(x.weightKg, x.reps, ex?.loadMode ?? 'total');
    if (se.cardio ? se.status === 'completed' : done.length > 0) exercisesDone++;
    else if (se.status !== 'skipped') incomplete.push(ex?.name ?? se.exerciseId);
    if ((se.painScore ?? 0) >= 4) painFlags.push(`${ex?.name ?? ''} ${se.painScore}/10`);
  }
  return { durationMin: Math.round(elapsedMs(s) / 60000), setsDone, setsPlanned, volumeKg: Math.round(volumeKg), incomplete, painFlags, exercisesDone };
}

/** BR-SES-06: finish; exercises with no completed set become skipped (unless cardio done). */
/**
 * `background`: return as soon as the workout is saved and rebuild its records afterwards (E-06: with years of history
 * the rebuild takes a moment; the dirty marker written in the same transaction guarantees it completes – A-03).
 */
export async function finishSession(db: WeightDB, id: ID, extra: { kneePain: number | null; energy: number | null; notes: string; endedAt?: string; durationMin?: number | null }, o: { background?: boolean } = {}) {
  if (extra.durationMin != null && (!Number.isFinite(extra.durationMin) || extra.durationMin < 0 || extra.durationMin > 600)) throw new WorkoutError('Minutes must be between 0 and 600.');
  if (extra.kneePain != null && (extra.kneePain < 0 || extra.kneePain > 10)) throw new WorkoutError('Knee pain must be 0–10.');
  if (extra.energy != null && (extra.energy < 1 || extra.energy > 5)) throw new WorkoutError('Energy must be 1–5.');
  const s = await db.sessions.get(id);
  if (!s) throw new WorkoutError('Session not found.');
  const exIds = await exercisesOfSession(db, id);
  await db.transaction('rw', [db.sessions, db.sessionExercises, db.sets, db.kv], async () => {
    // A-03: the rest timer and a "records need recomputing" marker change in the same transaction as the completion
    const cur = (await db.kv.get(REST_KEY))?.value as RestTimerState | undefined;
    if (cur?.sessionId === id) await db.kv.delete(REST_KEY);
    await markRecordsDirty(db, exIds);
    for (const se of await db.sessionExercises.where('sessionId').equals(id).toArray()) {
      if (se.status === 'replaced' || se.status === 'skipped') continue;
      if (se.cardio) { if (se.status !== 'completed' && !(se.cardio.durationMin || se.cardio.distanceM)) await db.sessionExercises.update(se.id, { status: 'skipped' }); else await db.sessionExercises.update(se.id, { status: 'completed' }); continue; }
      const done = await db.sets.where('sessionExerciseId').equals(se.id).filter((x) => x.completed === 1).count();
      if (done === 0) await db.sessionExercises.update(se.id, { status: 'skipped' });
    }
    const t = extra.endedAt ?? nowIso();
    const pausedExtra = s.status === 'paused' && s.pausedAt ? new Date(t).getTime() - new Date(s.pausedAt).getTime() : 0;
    const fin = { ...s, endedAt: s.endedAt ?? t, pausedMs: s.pausedMs + Math.max(0, pausedExtra), pausedAt: null };
    await db.sessions.update(id, {
      status: 'completed', endedAt: fin.endedAt, pausedMs: fin.pausedMs, pausedAt: null, durationMin: extra.durationMin !== undefined ? extra.durationMin : s.endedAt ? s.durationMin : Math.round(elapsedMs(fin) / 60000),
      kneePain: extra.kneePain, energy: extra.energy, notes: extra.notes.trim(), logType: 'full', updatedAt: nowIso(),
    });
  });
  const rebuild = recomputeRecords(db, exIds); // PR-01; if this is interrupted the dirty marker makes start-up finish it
  if (o.background) void rebuild.catch(() => undefined); else await rebuild;
}


/** Edit the summary of a completed session (minutes, knee pain, energy, note). */
export async function updateSummary(db: WeightDB, id: ID, v: { kneePain: number | null; energy: number | null; notes: string; durationMin: number | null }) {
  if (v.durationMin != null && (!Number.isFinite(v.durationMin) || v.durationMin < 0 || v.durationMin > 600)) throw new WorkoutError('Minutes must be between 0 and 600.');
  if (v.kneePain != null && (v.kneePain < 0 || v.kneePain > 10)) throw new WorkoutError('Knee pain must be 0–10.');
  if (v.energy != null && (v.energy < 1 || v.energy > 5)) throw new WorkoutError('Energy must be 1–5.');
  await db.sessions.update(id, { durationMin: v.durationMin, kneePain: v.kneePain, energy: v.energy, notes: v.notes.trim(), updatedAt: nowIso() });
}

/** BR-SES-07 soft delete (restorable for 30 days). */
export async function discardSession(db: WeightDB, id: ID) {
  const s = await db.sessions.get(id);
  if (!s) return;
  const exIds = await exercisesOfSession(db, id);
  await db.transaction('rw', db.sessions, db.kv, async () => {
    await db.sessions.update(id, { status: 'discarded', statusBeforeDiscard: s.status === 'discarded' ? s.statusBeforeDiscard : s.status, discardedAt: nowIso(), updatedAt: nowIso() });
    const cur = (await db.kv.get(REST_KEY))?.value as RestTimerState | undefined;
    if (cur?.sessionId === id) await db.kv.delete(REST_KEY);
    if (s.status === 'completed') await markRecordsDirty(db, exIds);
  });
  if (s.status === 'completed') await recomputeRecords(db, exIds); // BR-PR-05
}

/** Discarded sessions still restorable (30 days), newest first. */
export async function discardedSessions(db: WeightDB, now = Date.now()): Promise<WorkoutSession[]> {
  return (await db.sessions.where('status').equals('discarded').toArray())
    .filter((s) => s.discardedAt && restorableUntil(s.discardedAt).getTime() > now)
    .sort((a, b) => (b.discardedAt ?? '').localeCompare(a.discardedAt ?? ''));
}
export async function restoreSession(db: WeightDB, id: ID) {
  const s = await db.sessions.get(id);
  if (!s || s.status !== 'discarded') return;
  const back = s.statusBeforeDiscard === 'active' || s.statusBeforeDiscard === 'paused' ? ((await activeSession(db)) ? 'completed' : 'paused') : (s.statusBeforeDiscard ?? 'completed');
  const exIds = await exercisesOfSession(db, id);
  await db.transaction('rw', db.sessions, db.kv, async () => {
    await db.sessions.update(id, { status: back, discardedAt: null, updatedAt: nowIso() });
    if (back === 'completed') await markRecordsDirty(db, exIds);
  });
  if (back === 'completed') await recomputeRecords(db, exIds);
}
export const restorableUntil = (discardedAt: string) => new Date(new Date(discardedAt).getTime() + 30 * 86400000);

/** BR-SES-09: an active session untouched for > 6 h. */
export const isStale = (s: Pick<WorkoutSession, 'status' | 'lastActivityAt' | 'startedAt'>, now = Date.now()) =>
  (s.status === 'active' || s.status === 'paused') && now - new Date(s.lastActivityAt ?? s.startedAt ?? now).getTime() > 6 * 3600000;

/** Convert a quick log (QL-01) into a full, editable log for the same day. */
/**
 * Convert a quick log (QL-01) into a full, editable log. A-02: one transaction (all or nothing) and idempotent – a
 * concurrent or repeated call finds the session already converted and changes nothing.
 */
export function quickToFull(db: WeightDB, sessionId: ID): Promise<void> {
  return db.transaction('rw', buildTables(db), async () => {
    const s = await db.sessions.get(sessionId);
    if (!s) throw new WorkoutError('Session not found.');
    if (s.logType !== 'quick') return; // already converted (retry / second tap / other tab)
    const rows = s.templateId ? await db.templateExercises.where('[templateId+orderIndex]').between([s.templateId, -Infinity], [s.templateId, Infinity]).toArray() : [];
    const existing = new Set((await db.sessionExercises.where('sessionId').equals(sessionId).toArray()).map((x) => x.snapshot?.templateExerciseId));
    for (const [i, r] of rows.entries()) {
      if (existing.has(r.id)) continue;
      await addExerciseTx(db, s, r.exerciseId, i + 1, { targetSets: setsForWeek(r.targetSetsByWeek, s.programWeek ?? null), targetReps: r.targetReps, restSec: r.restSec, templateExerciseId: r.id, role: r.role, templateNotes: r.notes }, r.supersetGroup);
    }
    await db.sessions.update(sessionId, { logType: 'full', updatedAt: nowIso() });
  });
}

/* ───────────── exercise history (WO-12) ───────────── */

export interface HistoryEntry { sessionId: ID; localDate: ISODate; templateName?: string; week?: number; sets: WorkoutSet[]; best: WorkoutSet | null; painScore: number | null; notes: string }

export async function exerciseHistory(db: WeightDB, exerciseId: ID, limit = 50): Promise<HistoryEntry[]> {
  const ses = await db.sessionExercises.where('exerciseId').equals(exerciseId).toArray();
  const sessions = new Map((await db.sessions.bulkGet([...new Set(ses.map((x) => x.sessionId))])).filter((s): s is WorkoutSession => !!s).map((s) => [s.id, s]));
  const out: HistoryEntry[] = [];
  for (const se of ses) {
    const s = sessions.get(se.sessionId);
    if (!s || s.status !== 'completed') continue;
    const sets = (await db.sets.where('sessionExerciseId').equals(se.id).sortBy('orderIndex')).filter((x) => x.completed === 1);
    if (!sets.length && !se.cardio) continue;
    const working = sets.filter((x) => x.setType !== 'warmup' && !isFailedAttempt(x));
    const best = working.reduce<WorkoutSet | null>((b, x) => (!b || (x.weightKg ?? 0) > (b.weightKg ?? 0) || ((x.weightKg ?? 0) === (b.weightKg ?? 0) && (x.reps ?? 0) > (b.reps ?? 0)) ? x : b), null);
    const tpl = s.templateName !== undefined ? { name: s.templateName } : s.templateId ? await db.templates.get(s.templateId) : undefined;
    out.push({ sessionId: s.id, localDate: s.localDate, templateName: tpl?.name, week: s.programWeek, sets, best, painScore: se.painScore ?? null, notes: se.notes });
  }
  return out.sort((a, b) => b.localDate.localeCompare(a.localDate)).slice(0, limit);
}

/* ───────────── rest timer state (TMR-02, persisted as timestamps) ───────────── */

export interface RestTimerState { sessionId: ID; exerciseName: string; startedAt: number; durationSec: number; pausedAt: number | null; pausedTotalMs: number; /** A-07: the set whose completion started it. */ setId?: ID }
export const REST_KEY = 'restTimer';
export function restRemaining(t: RestTimerState, now = Date.now()): number {
  const elapsed = (t.pausedAt ?? now) - t.startedAt - t.pausedTotalMs;
  return Math.ceil(t.durationSec - elapsed / 1000);
}
export async function startRest(db: WeightDB, st: Omit<RestTimerState, 'startedAt' | 'pausedAt' | 'pausedTotalMs'>, now = Date.now()) {
  await db.kv.put({ key: REST_KEY, value: { ...st, startedAt: now, pausedAt: null, pausedTotalMs: 0 } satisfies RestTimerState });
}
export function adjustRest(db: WeightDB, action: 'plus' | 'minus' | 'pause' | 'resume' | 'restart' | 'skip', now = Date.now()): Promise<void> {
  // S-02: read-modify-write in one transaction opened at the tap, so quick consecutive taps all count
  return db.transaction('rw', db.kv, async () => {
  const cur = (await db.kv.get(REST_KEY))?.value as RestTimerState | undefined;
  if (!cur) return;
  if (action === 'skip') { await db.kv.delete(REST_KEY); return; }
  let next: RestTimerState = { ...cur };
  if (action === 'plus') next.durationSec += 15;
  if (action === 'minus') next.durationSec = Math.max(0, next.durationSec - 15);
  if (action === 'pause' && !cur.pausedAt) next.pausedAt = now;
  if (action === 'resume' && cur.pausedAt) next = { ...next, pausedTotalMs: cur.pausedTotalMs + (now - cur.pausedAt), pausedAt: null };
  if (action === 'restart') next = { ...next, startedAt: now, pausedAt: null, pausedTotalMs: 0 };
  await db.kv.put({ key: REST_KEY, value: next });
  });
}

/* ───────────── personal bests (WO-02 PR badge, WO-10 summary) ───────────── */

export interface Best { maxWeightKg: number; maxE1rm: number; maxReps: number }

/** Best values of an exercise in completed sessions strictly before `before` (BR-PR: same load mode only, warm-ups excluded). */
export async function bestBefore(db: WeightDB, exerciseId: ID, before: Pick<WorkoutSession, 'id' | 'localDate' | 'startedAt'>): Promise<Best | null> {
  return (await bestsBefore(db, [exerciseId], before)).get(exerciseId) ?? null;
}

/**
 * Bests of several exercises before a session, with three bulk reads (E-06: the per-session loop issued one query per
 * past workout – thousands with years of history – and made every ✓ wait for it).
 */
export async function bestsBefore(db: WeightDB, exerciseIds: ID[], before: Pick<WorkoutSession, 'id' | 'localDate' | 'startedAt'>): Promise<Map<ID, Best>> {
  const out = new Map<ID, Best>();
  if (!exerciseIds.length) return out;
  const exs = new Map((await db.exercises.bulkGet(exerciseIds)).filter((e): e is Exercise => !!e).map((e) => [e.id, e]));
  const ses = await db.sessionExercises.where('exerciseId').anyOf(exerciseIds).toArray();
  const sessions = new Map((await db.sessions.bulkGet([...new Set(ses.map((x) => x.sessionId))])).filter((s): s is WorkoutSession => !!s).map((s) => [s.id, s]));
  const limit = sortKey(before);
  const keep = new Map(ses.filter((se) => { const s = sessions.get(se.sessionId); return !!s && s.id !== before.id && s.status === 'completed' && sortKey(s) < limit; }).map((se) => [se.id, se.exerciseId]));
  if (!keep.size) return out;
  const sets = await db.sets.where('sessionExerciseId').anyOf([...keep.keys()]).toArray();
  for (const x of sets) {
    if (x.completed !== 1 || x.setType === 'warmup' || isFailedAttempt(x)) continue;
    const exId = keep.get(x.sessionExerciseId)!;
    const b = out.get(exId) ?? { maxWeightKg: 0, maxE1rm: 0, maxReps: 0 };
    b.maxWeightKg = Math.max(b.maxWeightKg, x.weightKg ?? 0);
    b.maxReps = Math.max(b.maxReps, x.reps ?? 0);
    b.maxE1rm = Math.max(b.maxE1rm, epley(x.weightKg, x.reps, exs.get(exId)?.loadMode ?? 'total') ?? 0);
    out.set(exId, b);
  }
  return out;
}

export interface PR { exerciseId: ID; exerciseName: string; kind: PRType; value: number; previous: number; unit: string; setId?: ID; weightKg?: number }

/** PRs achieved in this session (running or completed) versus all earlier history – BR-PR-01…06 via the records engine. */
export async function sessionPRs(db: WeightDB, sessionId: ID): Promise<PR[]> {
  const s = await db.sessions.get(sessionId);
  if (!s) return [];
  const ids = await exercisesOfSession(db, sessionId);
  const out: PR[] = [];
  for (const ex of (await db.exercises.bulkGet(ids)).filter((e): e is Exercise => !!e && e.status !== 'unresolved')) {
    for (const e of await prEventsFor(db, ex, { includeSessionId: sessionId })) {
      if (e.sessionId === sessionId) out.push({ exerciseId: ex.id, exerciseName: ex.name, kind: e.type, value: e.value, previous: e.previous, unit: e.unit, setId: e.setId, weightKg: e.weightKg });
    }
  }
  const order: PRType[] = ['max_weight', 'e1rm', 'reps_at_weight', 'max_reps', 'exercise_volume', 'duration', 'distance', 'speed'];
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/**
 * WO-17 AC1 estimated duration (an estimate, shown with "≈"): 40 s per working set + its rest, cardio minutes from the
 * target text ("20 min"), warm-up minutes from the prescription (else 1 min per item). Rounded to 5 min.
 */
export function estimateMinutes(rows: { sets: number; rest: number; role: string; reps: string }[], warmup: { prescription: string }[] = []): number {
  const minIn = (txt: string) => { const m = txt.match(/(\d+(?:\.\d+)?)\s*(?:[-–]\s*\d+\s*)?min/i); return m ? Number(m[1]) : null; };
  let sec = 0;
  for (const r of rows) {
    if (r.role === 'cardio') sec += (minIn(r.reps) ?? 20) * 60;
    else sec += r.sets * (40 + r.rest);
  }
  for (const w of warmup) sec += (minIn(w.prescription) ?? 1) * 60;
  return Math.max(5, Math.round(sec / 300) * 5);
}
