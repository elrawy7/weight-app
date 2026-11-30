/**
 * Data access for Phase 3 analytics: performances from completed sessions, PR store recompute (BR-PR-05),
 * history purge (HIST-04). Everything derives from sessions/sets – records can always be rebuilt.
 */
import Dexie from 'dexie';
import { backgroundTurn } from '../../db/priority';
import type { WeightDB } from '../../db/schema';
import type { Exercise, ID, PersonalRecord, WorkoutSession, WorkoutSessionExercise, WorkoutSet } from '../../db/types';
import { detectPRs, perfVolume, sessionVolumePRs, type Performance, type PREvent } from '../../domain/records';
import { getSettings } from '../../db/defaults';
import { freezeTemplateNames } from '../workout/sessionNames';
import { finalizePendingSnapshot } from '../../db/open';

/**
 * Version of the rules stored records were built with. R-05: bumped to 2 for the Phase 3.1 rule changes
 * (0-rep sets, replaced/skipped exercises), so a database built by Phase 3 gets one full rebuild.
 */
export const RECORDS_VERSION = 2;
export const SESSION_KEY = '__session';

export interface PerfOptions { includeSessionId?: ID }

/** Completed (not replaced/skipped) performances, completed sets only. `includeSessionId` adds a running session. */
/** E-06: with years of history, one full read of a table is much faster than an index lookup with thousands of keys. */
const BULK = 400;
async function setsOf(db: WeightDB, seIds: ID[]): Promise<WorkoutSet[]> {
  if (!seIds.length) return [];
  // index lookup when the keys are a small part of all exercise entries (less memory → no long garbage-collection pause
  // on the next tap); one full read when they are most of them
  if (seIds.length <= BULK || seIds.length * 4 < (await db.sessionExercises.count())) {
    // one keyed read per entry, queued together (much faster than a cursor walking many keys) – R-06: in short
    // transactions one after another, so a ✓ tapped meanwhile is written between two of them instead of waiting
    // for years of history to be read
    const all = () => Promise.all(seIds.map((k) => db.sets.where('sessionExerciseId').equals(k).toArray())).then((x) => x.flat());
    if (Dexie.currentTransaction) return all(); // already inside a transaction (e.g. a test or a caller's own): read there
    const out: WorkoutSet[] = [];
    for (let i = 0; i < seIds.length; i += READ_CHUNK) {
      await backgroundTurn();
      const part = seIds.slice(i, i + READ_CHUNK);
      out.push(...(await db.transaction('r', db.sets, async () => (await Promise.all(part.map((k) => db.sets.where('sessionExerciseId').equals(k).toArray()))).flat())));
    }
    return out;
  }
  // most of the table: read it in primary-key pages (one short read each – see pagedAll)
  const want = new Set(seIds);
  if (Dexie.currentTransaction) return (await db.sets.toArray()).filter((x) => want.has(x.sessionExerciseId));
  const out: WorkoutSet[] = [];
  let after: string | null = null;
  for (;;) {
    await backgroundTurn();
    const page: WorkoutSet[] = await (after === null ? db.sets.orderBy(':id') : db.sets.where(':id').above(after)).limit(PAGE).toArray();
    for (const x of page) if (want.has(x.sessionExerciseId)) out.push(x);
    if (page.length < PAGE) break;
    after = page[page.length - 1].id;
  }
  return out;
}
const READ_CHUNK = 16;

/**
 * R-06: Chromium serves one database's requests one after another, so one huge read (thousands of rows) holds up the
 * small reads and writes of a ✓ tapped meanwhile. Large reads are therefore split into short ones issued one after
 * another – a tap waits for one short read at most. (Inside a caller's transaction everything is read at once.)
 */
export async function pagedAll<T extends { id: string }>(table: import('dexie').Table<T, string>): Promise<T[]> {
  if (Dexie.currentTransaction) return table.toArray();
  const out: T[] = [];
  let after: string | null = null;
  for (;;) {
    await backgroundTurn();
    const page: T[] = await (after === null ? table.orderBy(':id') : table.where(':id').above(after)).limit(PAGE).toArray();
    out.push(...page);
    if (page.length < PAGE) return out;
    after = page[page.length - 1].id;
  }
}
async function exerciseEntries(db: WeightDB, exerciseIds: ID[]): Promise<WorkoutSessionExercise[]> {
  if (Dexie.currentTransaction || exerciseIds.length <= 1) return db.sessionExercises.where('exerciseId').anyOf(exerciseIds).toArray();
  const out: WorkoutSessionExercise[] = [];
  for (const id of exerciseIds) { await backgroundTurn(); out.push(...(await db.sessionExercises.where('exerciseId').equals(id).toArray())); }
  return out;
}
const PAGE = 250;
async function sessionsOf(db: WeightDB, ids: ID[]): Promise<Map<ID, WorkoutSession>> {
  const list = ids.length <= BULK ? (await db.sessions.bulkGet(ids)).filter((s): s is WorkoutSession => !!s) : await pagedAll(db.sessions);
  const want = new Set(ids);
  return new Map(list.filter((s) => want.has(s.id)).map((s) => [s.id, s]));
}

export interface PerfOptionsRange extends PerfOptions { from?: string; to?: string; /** R-01: also exercises with no set done but a pain score */ withPainOnly?: boolean }

export async function performancesOf(db: WeightDB, exerciseIds: ID[] | null, o: PerfOptionsRange = {}): Promise<Performance[]> {
  let ses: WorkoutSessionExercise[];
  let sessions: Map<ID, WorkoutSession>;
  if (o.from || o.to) {
    // E-06: a date range (e.g. this week) reads only those sessions
    const inRange = await db.sessions.where('localDate').between(o.from ?? '0000-00-00', o.to ?? '9999-99-99', true, true).toArray();
    sessions = new Map(inRange.map((s) => [s.id, s]));
    ses = inRange.length ? await db.sessionExercises.where('sessionId').anyOf(inRange.map((s) => s.id)).toArray() : [];
    if (exerciseIds) { const want = new Set(exerciseIds); ses = ses.filter((x) => want.has(x.exerciseId)); }
  } else {
    ses = exerciseIds ? await exerciseEntries(db, exerciseIds) : await pagedAll(db.sessionExercises);
    sessions = await sessionsOf(db, [...new Set(ses.map((x) => x.sessionId))]);
  }
  // A-06 / BR-SES-11: completed sets are facts – they count whatever happened to the exercise afterwards
  const keep = ses.filter((se) => { const s = sessions.get(se.sessionId); return s && (s.status === 'completed' || s.id === o.includeSessionId); });
  const sets = await setsOf(db, keep.map((x) => x.id));
  const bySe = new Map<ID, WorkoutSet[]>();
  const rows = new Map<ID, number>();
  for (const x of sets) {
    if (x.setType !== 'warmup') rows.set(x.sessionExerciseId, (rows.get(x.sessionExerciseId) ?? 0) + 1);
    if (x.completed === 1) { const l = bySe.get(x.sessionExerciseId); if (l) l.push(x); else bySe.set(x.sessionExerciseId, [x]); }
  }
  return keep.map((se) => {
    const s = sessions.get(se.sessionId)!;
    const done = (bySe.get(se.id) ?? []).filter((x) => x.setType !== 'warmup').length;
    return {
      sessionId: s.id, localDate: s.localDate, startedAt: s.startedAt, exerciseId: se.exerciseId, painScore: se.painScore ?? null,
      // B-02: planned = working rows, except where the rest was skipped/replaced – then still all rows (incomplete)
      plannedWorking: se.status === 'replaced' ? done : (rows.get(se.id) ?? done),
      sets: (bySe.get(se.id) ?? []).sort((a, b) => a.orderIndex - b.orderIndex).map((x) => ({ setId: x.id, weightKg: x.weightKg, reps: x.reps, durationSec: x.durationSec ?? null, setType: x.setType, rpe: x.rpe })),
      cardio: se.cardio && se.status === 'completed' ? se.cardio : null,
    };
  }).filter((p) => p.sets.length || p.cardio || (o.withPainOnly && p.painScore != null));
}

const toRecord = (e: PREvent): PersonalRecord => ({
  id: `${e.type}:${e.exerciseId ?? SESSION_KEY}:${e.sessionId}${e.weightKg != null ? `:${e.weightKg}` : ''}`,
  exerciseId: e.exerciseId ?? SESSION_KEY, type: e.type, value: e.value, previous: e.previous, unit: e.unit, loadMode: e.loadMode,
  setId: e.setId, sessionId: e.sessionId, achievedAt: e.date, ...(e.weightKg != null ? { weightKg: e.weightKg } : {}),
});

export async function prEventsFor(db: WeightDB, ex: Exercise, o: PerfOptions = {}): Promise<PREvent[]> {
  const settings = await getSettings(db);
  return detectPRs(await performancesOf(db, [ex.id], o), ex, settings.e1rmFormula);
}

/** Session total volume per session (completed only, or including a running one). */
export async function sessionVolumes(db: WeightDB, o: PerfOptions = {}) {
  const perfs = await performancesOf(db, null, o);
  const exs = new Map((await db.exercises.toArray()).map((e) => [e.id, e]));
  const vol = new Map<ID, { sessionId: ID; localDate: string; startedAt: string | null; volume: number }>();
  for (const p of perfs) {
    const v = vol.get(p.sessionId) ?? { sessionId: p.sessionId, localDate: p.localDate, startedAt: p.startedAt, volume: 0 };
    v.volume += perfVolume(p, exs.get(p.exerciseId)?.loadMode ?? 'none');
    vol.set(p.sessionId, v);
  }
  return [...vol.values()];
}

/**
 * A-03: exercises whose records must be recomputed; written in the same transaction as the change that needs it.
 * R-04: the marker maps each exercise to the change sequence number (`recordsSeq.n`) of its latest change, and
 * `recordsSeq.at` remembers which sequence number each exercise's stored records were computed from. A recompute
 * that read its data before a later change can therefore neither overwrite newer records nor clear the newer marker.
 * (Before Phase 3.1 final the marker was a plain list of ids – still read.)
 */
export const DIRTY_KEY = 'recordsDirty';
export const SEQ_KEY = 'recordsSeq';
type DirtyMap = Record<ID, number>;
interface SeqState { n: number; at: Record<ID, number> }

async function readDirty(db: WeightDB): Promise<DirtyMap> {
  const v = (await db.kv.get(DIRTY_KEY))?.value as ID[] | DirtyMap | undefined;
  if (!v) return {};
  return Array.isArray(v) ? Object.fromEntries(v.map((id) => [id, 0])) : { ...v };
}
async function readSeq(db: WeightDB): Promise<SeqState> {
  const v = (await db.kv.get(SEQ_KEY))?.value as Partial<SeqState> | undefined;
  return { n: typeof v?.n === 'number' ? v.n : 0, at: { ...(v?.at ?? {}) } };
}
/** Exercises with a pending records rebuild. */
export async function dirtyExercises(db: WeightDB): Promise<ID[]> {
  return Object.keys(await readDirty(db)).filter((id) => id !== SESSION_KEY);
}

/** Must run inside a transaction that includes `kv` (together with the change itself). */
export async function markRecordsDirty(db: WeightDB, ids: ID[]): Promise<void> {
  const seq = await readSeq(db);
  seq.n += 1;
  const dirty = await readDirty(db);
  for (const id of [...ids, SESSION_KEY]) dirty[id] = seq.n; // session-volume PRs depend on every exercise
  await db.kv.put({ key: SEQ_KEY, value: seq });
  await db.kv.put({ key: DIRTY_KEY, value: dirty });
}

/**
 * BR-PR-05: rebuild the stored PRs of the given exercises (all when null) and the session-volume PRs.
 * R-04: everything is derived from data read AFTER the current change number was taken; the write transaction then
 * skips every exercise changed (or already recomputed) after that number, and clears only markers it covered.
 * Only a full rebuild records `recordsVersion` (R-05), so a partial recompute can never mask a pending rule rebuild.
 */
export async function recomputeRecords(db: WeightDB, exerciseIds: ID[] | null = null): Promise<void> {
  const taken = (await readSeq(db)).n;
  const settings = await getSettings(db);
  const exs = exerciseIds ? (await db.exercises.bulkGet(exerciseIds)).filter((e): e is Exercise => !!e) : await db.exercises.toArray();
  const perfs = await performancesOf(db, exerciseIds);
  const byEx = new Map<ID, Performance[]>();
  for (const p of perfs) byEx.set(p.exerciseId, [...(byEx.get(p.exerciseId) ?? []), p]);
  const rowsByEx = new Map<ID, PersonalRecord[]>();
  for (const id of exerciseIds ?? []) rowsByEx.set(id, []);
  for (const ex of exs) rowsByEx.set(ex.id, ex.status !== 'unresolved' ? detectPRs(byEx.get(ex.id) ?? [], ex, settings.e1rmFormula).map(toRecord) : []);
  rowsByEx.set(SESSION_KEY, sessionVolumePRs(await sessionVolumes(db)).map(toRecord));
  await db.transaction('rw', db.personalRecords, db.kv, async () => {
    const seq = await readSeq(db);
    const dirty = await readDirty(db);
    // newer than what this recompute read: a later change (still marked) or a later recompute (already stored)
    const isStale = (id: ID) => (dirty[id] ?? -1) > taken || (seq.at[id] ?? -1) > taken;
    const fresh = [...rowsByEx.keys()].filter((id) => !isStale(id));
    if (exerciseIds) await db.personalRecords.where('exerciseId').anyOf(fresh).delete();
    else {
      // full rebuild: also drops records of exercises that no longer exist – except ones changed meanwhile
      const keep = new Set([...Object.keys(dirty), ...Object.keys(seq.at)].filter(isStale));
      await db.personalRecords.filter((r) => !keep.has(r.exerciseId)).delete();
    }
    await db.personalRecords.bulkPut(fresh.flatMap((id) => rowsByEx.get(id) ?? []));
    for (const id of fresh) { seq.at[id] = taken; if (dirty[id] !== undefined && dirty[id] <= taken) delete dirty[id]; }
    if (!exerciseIds) {
      for (const id of Object.keys(dirty)) if (dirty[id] <= taken) delete dirty[id];
      // exercises skipped as stale keep their marker, so the dirty path rebuilds them – with these same rules
      await db.kv.put({ key: 'recordsVersion', value: RECORDS_VERSION });
    }
    await db.kv.put({ key: SEQ_KEY, value: seq });
    if (Object.keys(dirty).length) await db.kv.put({ key: DIRTY_KEY, value: dirty }); else await db.kv.delete(DIRTY_KEY);
  });
}

/**
 * Settings: a different e1RM formula changes every stored e1RM. The setting and "records must be rebuilt" (version
 * cleared) change in one transaction, so an interrupted rebuild is finished at the next start (R-04/R-05).
 */
export async function changeE1rmFormula(db: WeightDB, f: AppSettingsE1rm): Promise<void> {
  await db.transaction('rw', db.settings, db.kv, async () => {
    await db.settings.update('app', { e1rmFormula: f, updatedAt: new Date().toISOString() });
    await db.kv.delete('recordsVersion');
  });
  await recomputeRecords(db);
}
type AppSettingsE1rm = Awaited<ReturnType<typeof getSettings>>['e1rmFormula'];

/** Exercises touched by a session (for targeted recompute). */
export async function exercisesOfSession(db: WeightDB, sessionId: ID): Promise<ID[]> {
  return [...new Set((await db.sessionExercises.where('sessionId').equals(sessionId).toArray()).map((x) => x.exerciseId))];
}

/** HIST-04: discarded sessions are purged 30 days after discarding (with their exercises and sets). */
export async function purgeDiscarded(db: WeightDB, now = Date.now()): Promise<number> {
  const old = (await db.sessions.where('status').equals('discarded').toArray()).filter((s) => s.discardedAt && now - new Date(s.discardedAt).getTime() > 30 * 86400000);
  if (!old.length) return 0;
  await db.transaction('rw', [db.sessions, db.sessionExercises, db.sets], async () => {
    for (const s of old) {
      const ses = await db.sessionExercises.where('sessionId').equals(s.id).toArray();
      if (ses.length) await db.sets.where('sessionExerciseId').anyOf(ses.map((x) => x.id)).delete();
      await db.sessionExercises.where('sessionId').equals(s.id).delete();
      await db.sessions.delete(s.id);
    }
  });
  return old.length;
}

/**
 * Startup maintenance & repair (A-03): purge old discarded sessions; drop a rest timer whose workout is no longer
 * running; finish any records recompute that was interrupted; (re)build PRs when missing or after an import/restore.
 * Returns what it repaired (for diagnostics and tests).
 */
export async function maintenance(db: WeightDB, o: { rebuildIfMissing?: boolean; records?: boolean } = {}): Promise<{ purged: number; staleTimer: boolean; recomputed: 'none' | 'dirty' | 'all' }> {
  await finalizePendingSnapshot(db); // P31-01: a restore interrupted after its replacement committed
  const purged = o.rebuildIfMissing === false ? 0 : await purgeDiscarded(db);
  await freezeTemplateNames(db); // E: one-time backfill for workouts logged before names were frozen
  let staleTimer = false;
  const timer = (await db.kv.get('restTimer'))?.value as { sessionId?: ID } | undefined;
  if (timer) {
    const s = timer.sessionId ? await db.sessions.get(timer.sessionId) : undefined;
    if (!s || (s.status !== 'active' && s.status !== 'paused')) { await db.kv.delete('restTimer'); staleTimer = true; }
  }
  const recomputed = o.records === false ? 'none' : await maintainRecords(db, o);
  return { purged, staleTimer, recomputed };
}

/**
 * Records part of the start-up maintenance: a full rebuild when the stored records were built by other rules
 * (R-05: RECORDS_VERSION) or are missing, otherwise the exercises still marked dirty. Safe to run in the background
 * after the first screen is shown (R-06 / NFR-PERF-01): the markers stay until the rebuild commits (R-04).
 */
export async function maintainRecords(db: WeightDB, o: { rebuildIfMissing?: boolean } = {}): Promise<'none' | 'dirty' | 'all'> {
  const v = (await db.kv.get('recordsVersion'))?.value;
  const dirty = await dirtyExercises(db);
  const sessionOnly = !dirty.length && (await readDirty(db))[SESSION_KEY] !== undefined;
  let recomputed: 'none' | 'dirty' | 'all' = 'none';
  if (v !== RECORDS_VERSION) { if (o.rebuildIfMissing !== false) { await recomputeRecords(db); recomputed = 'all'; } }
  else if (dirty.length || sessionOnly) { await recomputeRecords(db, dirty); recomputed = 'dirty'; }
  return recomputed;
}
