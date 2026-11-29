/**
 * NFR-PERF-04 on the physical iPhone (owner decision, 28 Nov 2026): the < 20 ms target is verified on the device.
 * Build: npx esbuild tests/perf/device-lookup-check.ts --bundle --format=iife --outfile=device-lookup-check.js
 * Use in a Safari PRIVATE tab at https://elrawy7.github.io/weight-app/?e2e with Web Inspector (Mac) – never in the
 * installed app. Step 1 `weightDeviceCheck.insert()` (refuses if the tab's database already holds workouts), then
 * reload the tab, step 2 `weightDeviceCheck.measure()`: 8 cold + 104 warm lookups, min / p50 / p95 / p99 / max.
 * P31-06: repeat step 2 after each of 4 reloads (4 × 8 = 32 cold samples, as in CI). Every result carries a run id, the
 * exact build (the hashed script files the page loaded, which the production artifact manifest lists), the dataset
 * counts at measurement time and every raw sample, so it can be tied to one build and re-evaluated. Private-tab
 * performance measurement is NOT installed-app acceptance; that is the separate checklist.
 */
import { generateSynthetic } from './synthetic';

type Db = { tables: unknown[]; sessions: { count: () => Promise<number> }; exercises: { toCollection: () => { primaryKeys: () => Promise<string[]> } }; table: (n: string) => { bulkAdd: (r: unknown[]) => Promise<unknown> }; transaction: (m: string, t: unknown[], f: () => Promise<void>) => Promise<void>; templateExercises: { where: (k: string) => { equals: (v: string) => { toArray: () => Promise<{ exerciseId: string }[]> } } } };
type W = { __weightDb?: Db; __weightPerfApi?: { previousPerformance: (db: unknown, id: string, b: unknown) => Promise<unknown> } };

const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]; };
const r1 = (x: number) => Math.round(x * 10) / 10;
const dist = (a: number[]) => ({ n: a.length, min: r1(Math.min(...a)), p50: r1(pct(a, 50)), p95: r1(pct(a, 95)), p99: r1(pct(a, 99)), max: r1(Math.max(...a)) });

async function insert(): Promise<string> {
  const w = window as unknown as W;
  if (!w.__weightDb) return 'Open the app with ?e2e in the address (https://elrawy7.github.io/weight-app/?e2e).';
  if ((await w.__weightDb.sessions.count()) > 0) return 'Refused: this tab already holds workouts. Use a new PRIVATE tab (never the installed app).';
  const lib = await w.__weightDb.exercises.toCollection().primaryKeys();
  const data = generateSynthetic({ libraryExerciseIds: lib, years: 10, workouts: 2000, setsTarget: 100_000 });
  // "Synthetic Day A" is planned on every weekday, so Today always has a workout to start (checklist item 38)
  for (const sc of data.schedules as { pattern: Record<string, string | null> }[]) for (const d of Object.keys(sc.pattern)) sc.pattern[d] = (data.templates[0] as { id: string }).id;
  const db = w.__weightDb;
  await db.transaction('rw', db.tables, async () => { for (const [k, rows] of Object.entries(data)) await db.table(k).bulkAdd(rows as unknown[]); });
  return `Inserted ${data.sessions.length} synthetic workouts / ${data.sets.length} sets. Reload the tab, wait ~10 s, then run weightDeviceCheck.measure().`;
}

async function measure() {
  const w = window as unknown as W;
  if (!w.__weightDb || !w.__weightPerfApi) return 'Open the app with ?e2e in the address.';
  const db = w.__weightDb, api = w.__weightPerfApi;
  const ids = [...new Set((await db.templateExercises.where('templateId').equals('syn-tpl-000000').toArray()).map((x) => x.exerciseId))];
  if (!ids.length) return 'No synthetic data – run weightDeviceCheck.insert() first.';
  const before = { id: '__device__', localDate: '2099-12-31', startedAt: null };
  const cold: number[] = [], warm: number[] = [];
  for (const id of ids) { const s = performance.now(); await api.previousPerformance(db, id, before); cold.push(performance.now() - s); }
  for (let r = 0; r < 13; r++) for (const id of ids) { const s = performance.now(); await api.previousPerformance(db, id, before); warm.push(performance.now() - s); }
  const counts: Record<string, number> = {};
  for (const n of ['sessions', 'sessionExercises', 'sets', 'exercises']) counts[n] = await (db as unknown as Record<string, { count: () => Promise<number> }>)[n].count();
  const raw = (a: number[]) => a.map((x) => Math.round(x * 100) / 100);
  const out = {
    protocol: 'NFR-PERF-04 device protocol v2 (P31-06)', runId: crypto.randomUUID(), measuredAt: new Date().toISOString(), context: 'Safari private tab, ?e2e, synthetic data',
    page: location.href, build: { scripts: [...document.scripts].map((x) => x.src).filter(Boolean), styles: [...document.querySelectorAll('link[rel=stylesheet]')].map((x) => (x as HTMLLinkElement).href) },
    userAgent: navigator.userAgent, dataset: counts, exercisesMeasured: ids.length,
    cold: dist(cold), warm: dist(warm), rawMs: { cold: raw(cold), warm: raw(warm) },
    target: 'NFR-PERF-04: every lookup < 20 ms (strict, raw maximum)', met: Math.max(...warm, ...cold) < 20,
  };
  console.log(JSON.stringify(out, null, 2));
  return out;
}

(window as unknown as { weightDeviceCheck: unknown }).weightDeviceCheck = { insert, measure };
