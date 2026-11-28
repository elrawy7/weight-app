/**
 * R-06 – performance acceptance run with a large SYNTHETIC history: 10 years · 2,000 workouts · 100,000 sets ·
 * 200 custom exercises (NFR-PERF-04's data size), in a real browser IndexedDB (Chromium, iPhone viewport).
 * Opt-in: PERF=1. Writes evidence/<run>/perf/browser.json (never overwritten, R-07; a retry writes browser-retry1.json).
 *
 * Latencies are measured IN THE PAGE: from the tap's pointerdown timestamp to the first frame after the screen shows
 * the result (MutationObserver + requestAnimationFrame), so Playwright's polling does not add to them. The first ✓
 * is tapped IMMEDIATELY after the first exercise appears – no idle time (R-06).
 *
 * Gates are the documented requirements, unchanged (docs/04 NFR, docs/05 BR, docs/12 backlog):
 *   NFR-PERF-01 start-up to an interactive dashboard ≤ 2.0 s (normal, and when records must be rebuilt)
 *   WO-01 AC1 first exercise ≤ 1 s after Start · BR-SES-02 / NFR-REL-01 set ✓ ≤ 300 ms (first, median AND max)
 *   NFR-PERF-03 input response (Event Timing duration of the ✓ taps) < 100 ms
 * NFR-PERF-04 (previous performance < 20 ms) is accepted on the physical iPhone; here it is reported, and CI gates
 * regressions (NFR-PERF-04-CI: warm p50/p95/p99/max, cold p95/max – thresholds and evidence in the review package).
 * Everything else is reported without a gate (no documented threshold).
 */
import { writeFileSync } from 'node:fs';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { fresh } from './helpers';
import { evidenceDir } from './evidence';
import { generateSynthetic } from '../tests/perf/synthetic';

test.skip(!process.env.PERF, 'Performance run – set PERF=1');
test.setTimeout(900_000);

type Cond = { sel: string; idx?: number; attr?: string; val?: string; text?: string };
type W = Record<string, unknown> & { __tap: { t0: number | null; dom: number | null; paint: number | null }; __lt: [number, number][] };
/** Long tasks (main thread busy ≥ 50 ms), so a slow tap can be explained in the report. */
const recordLongTasks = () => { const w = window as unknown as W; w.__lt = []; try { new PerformanceObserver((l) => { for (const e of l.getEntries()) w.__lt.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true }); } catch { /* not supported */ } };

/** Tap and measure pointerdown → DOM shows `cond` → next frame, in the page's clock. */
async function tapTimed(page: Page, target: Locator, cond: Cond, timeout = 60_000): Promise<{ domMs: number; frameMs: number; longTasks: string }> {
  await page.evaluate((c) => {
    const w = window as unknown as W;
    w.__tap = { t0: null, dom: null, paint: null };
    const met = () => {
      const el = document.querySelectorAll(c.sel)[c.idx ?? 0];
      if (!el) return false;
      if (c.attr) return el.getAttribute(c.attr) === c.val;
      if (c.text) return (el.textContent ?? '').includes(c.text);
      return true;
    };
    const obs = new MutationObserver(() => {
      if (w.__tap.t0 == null || w.__tap.dom != null || !met()) return;
      w.__tap.dom = performance.now();
      obs.disconnect();
      requestAnimationFrame(() => setTimeout(() => { w.__tap.paint = performance.now(); }, 0));
    });
    obs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    document.addEventListener('pointerdown', (e) => { if (w.__tap.t0 == null) w.__tap.t0 = e.timeStamp; }, { capture: true, once: true });
  }, cond);
  await target.click();
  await page.waitForFunction(() => (window as unknown as W).__tap.paint != null, null, { timeout });
  return page.evaluate(() => {
    const w = window as unknown as W; const t = w.__tap;
    const lt = (w.__lt ?? []).filter(([s, d]) => s + d >= t.t0! && s <= t.paint!).map(([s, d]) => `${Math.round(d)} ms at +${Math.round(s - t.t0!)}`).join('; ');
    return { domMs: Math.round(t.dom! - t.t0!), frameMs: Math.round(t.paint! - t.t0!), longTasks: lt };
  });
}

/** Reload and wait for the dashboard; returns ms from navigation start (page clock) to Today and to the dashboard. */
async function startup(page: Page) {
  await page.reload();
  await expect(page.getByTestId('start-workout')).toBeVisible({ timeout: 120_000 });
  const today = await page.evaluate(() => Math.round(performance.now()));
  await expect(page.getByTestId('dash-week')).toBeVisible({ timeout: 120_000 });
  const dashboard = await page.evaluate(() => Math.round(performance.now()));
  return { today, dashboard };
}

const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };

test('large synthetic history (10 years, 100k sets): start-up, workout, history, progress, backup', async ({ page }) => {
  await page.addInitScript(recordLongTasks);
  // real clock: page.clock would fake performance.now / requestAnimationFrame and distort every latency below
  await fresh(page);
  const lib = await page.evaluate(() => (window as unknown as { __weightDb: { exercises: { toCollection: () => { primaryKeys: () => Promise<string[]> } } } }).__weightDb.exercises.toCollection().primaryKeys());
  // PERF_YEARS (default 10 = NFR-PERF-04's size) only for the dataset-size comparison in the review evidence
  const years = Number(process.env.PERF_YEARS ?? 10);
  const data = generateSynthetic({ libraryExerciseIds: lib, years, workouts: 200 * years, setsTarget: 10_000 * years });
  // "Synthetic Day A" is planned on every weekday, so today (whatever the real date) has a workout to start
  for (const sc of data.schedules as { pattern: Record<string, string | null> }[]) for (const d of Object.keys(sc.pattern)) sc.pattern[d] = (data.templates[0] as { id: string }).id;
  const r: Record<string, unknown> = { workouts: data.sessions.length, sets: data.sets.length, customExercises: data.exercises.length, years, engine: 'Chromium (Playwright), iPhone 393×852 viewport, no CPU throttling', firstTickIdleMs: 0 };
  const t0 = Date.now();
  await page.evaluate(async (d) => {
    const db = (window as unknown as { __weightDb: { transaction: (m: string, t: unknown[], f: () => Promise<void>) => Promise<void>; table: (n: string) => { bulkAdd: (r: unknown[]) => Promise<unknown> }; tables: unknown[] } }).__weightDb;
    await db.transaction('rw', db.tables, async () => {
      for (const [k, rows] of Object.entries(d)) await db.table(k).bulkAdd(rows as unknown[]);
      await (db.table('kv') as unknown as { delete: (k: string) => Promise<void> }).delete('recordsVersion'); // like data from an import/update: records are rebuilt at the next start
    });
  }, data);
  r.insertMs = Date.now() - t0;

  // ── start-up that requires a records rebuild (the one-time rebuild after an update or import) ──
  const rb = await startup(page);
  r.startupRebuild_toTodayMs = rb.today;
  r.startupRebuild_toDashboardMs = rb.dashboard;
  // records are rebuilt in the background after the first screen; time from navigation start until they are stored
  r.startupRebuild_recordsReadyMs = await page.evaluate(async () => { await (window as unknown as { __weightRecordsReady: Promise<void> }).__weightRecordsReady; return Math.round(performance.now()); });
  r.startupRebuild_recordsKind = await page.evaluate(() => (window as unknown as { __weightRecords?: string }).__weightRecords);
  r.personalRecords = await page.evaluate(() => (window as unknown as { __weightDb: { personalRecords: { count: () => Promise<number> } } }).__weightDb.personalRecords.count());

  // ── normal start-up (3 runs) ──
  const normal = [await startup(page), await startup(page), await startup(page)];
  r.startupNormal_toTodayMs = normal.map((x) => x.today).join(', ');
  r.startupNormal_toDashboardMs = normal.map((x) => x.dashboard).join(', ');
  r.startupNormal_toDashboardMedianMs = median(normal.map((x) => x.dashboard));
  r.startupNormal_recordsKind = await page.evaluate(async () => { await (window as unknown as { __weightRecordsReady: Promise<void> }).__weightRecordsReady; return (window as unknown as { __weightRecords?: string }).__weightRecords; });

  // ── NFR-PERF-04: previous-performance lookup (the real function, timed in the page) on a quiet screen (Settings).
  // COLD = the first lookup of each exercise after a fresh page load (4 loads × 8 exercises); WARM = 13 further rounds
  // over the same 8 exercises (104 lookups). Every sample is kept; min / median / p95 / p99 / max are reported. ──
  type Lookup = { cold: number[]; warm: number[]; roundTrip: number; roundTripInTx: number; historyForMs: number; exercises: number; entriesPerExercise: number[] };
  const measureLookups = (warmRounds: number) => page.evaluate(async (rounds): Promise<Lookup> => {
    const now = () => performance.now();
    const w = window as unknown as { __weightDb: { templateExercises: { where: (k: string) => { equals: (v: string) => { toArray: () => Promise<{ exerciseId: string }[]> } } }; sessionExercises: { where: (k: string) => { equals: (v: string) => { count: () => Promise<number> } } } }; __weightPerfApi: { previousPerformance: (db: unknown, id: string, b: unknown) => Promise<unknown>; historyFor: (db: unknown, ids: string[], b: unknown) => Promise<unknown> } };
    const ids = [...new Set((await w.__weightDb.templateExercises.where('templateId').equals('syn-tpl-000000').toArray()).map((x) => x.exerciseId))];
    const before = { id: '__perf__', localDate: '2099-12-31', startedAt: null }; // after the whole history
    const cold: number[] = [], warm: number[] = [];
    for (const id of ids) { const s = now(); await w.__weightPerfApi.previousPerformance(w.__weightDb, id, before); cold.push(now() - s); }
    for (let round = 0; round < rounds; round++) for (const id of ids) { const s = now(); await w.__weightPerfApi.previousPerformance(w.__weightDb, id, before); warm.push(now() - s); }
    const entriesPerExercise: number[] = [];
    for (const id of ids) entriesPerExercise.push(await w.__weightDb.sessionExercises.where('exerciseId').equals(id).count());
    // environment context: one small IndexedDB read, 20 times one after another (explains runner differences)
    const rt: number[] = [];
    for (let i = 0; i < 20; i++) { const s = now(); await (w.__weightDb as unknown as { kv: { get: (k: string) => Promise<unknown> } }).kv.get('recordsVersion'); rt.push(now() - s); }
    const rtTx: number[] = [];
    {
      const d = w.__weightDb as unknown as { kv: { get: (k: string) => Promise<unknown> }; transaction: (m: string, t: unknown, f: () => Promise<void>) => Promise<void> };
      await d.transaction('r', (w.__weightDb as unknown as { kv: unknown }).kv, async () => { for (let i = 0; i < 20; i++) { const s = now(); await d.kv.get('recordsVersion'); rtTx.push(now() - s); } });
    }
    const h0 = now(); if (rounds) await w.__weightPerfApi.historyFor(w.__weightDb, ids, before);
    const r1 = (x: number) => Math.round(x * 10) / 10;
    return { roundTrip: rt.sort((x, y) => x - y)[10], roundTripInTx: rtTx.sort((x, y) => x - y)[10], cold: cold.map(r1), warm: warm.map(r1), historyForMs: Math.round(now() - h0), exercises: ids.length, entriesPerExercise };
  }, warmRounds);
  const quietPage = async () => {
    await page.goto('./?e2e#/settings');
    await page.reload(); // a fresh page load: cold caches, unoptimised code
    await expect(page.getByTestId('set-e1rm')).toBeVisible({ timeout: 60_000 });
    await page.evaluate(async () => { await (window as unknown as { __weightRecordsReady: Promise<void> }).__weightRecordsReady; });
    await page.waitForTimeout(3000); // let start-up work and the database settle (steady state)
  };
  const coldAll: number[] = [];
  let lookup: Lookup | null = null;
  for (let load = 0; load < 4; load++) {
    await quietPage();
    const m = await measureLookups(load === 3 ? 13 : 0);
    coldAll.push(...m.cold);
    if (load === 3) lookup = m;
  }
  const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]; };
  const dist = (a: number[]) => ({ n: a.length, min: Math.min(...a), p50: pct(a, 50), p95: pct(a, 95), p99: pct(a, 99), max: Math.max(...a) });
  r.previousPerformance_cold = { ...dist(coldAll), samples: coldAll.join(', ') };
  r.previousPerformance_warm = { ...dist(lookup!.warm), samples: lookup!.warm.join(', ') };
  r.previousPerformance_dataset = { workouts: data.sessions.length, sets: data.sets.length, exercisesLookedUp: lookup!.exercises, entriesPerExercise: lookup!.entriesPerExercise.join(', ') };
  r.previousPerformance_medianMs = pct(lookup!.warm, 50);
  r.previousPerformance_maxMs = Math.max(...lookup!.warm);
  r.idbRoundTripMedianMs = Math.round(lookup!.roundTrip * 10) / 10; // one small read in its own transaction – environment context
  r.idbRoundTripInTransactionMedianMs = Math.round(lookup!.roundTripInTx * 10) / 10; // the same read inside one open transaction
  r.historyAllExercisesMs = lookup!.historyForMs; // recents + bests for every exercise of the workout (no threshold documented)

  // ── workout start + IMMEDIATE first ✓, repeated (each start is discarded again) – the first tap is the critical case ──
  const startEach: number[] = [], firstEach: number[] = [], firstLong: string[] = [];
  for (let trial = 0; trial < 4; trial++) {
    await page.goto('./?e2e#/');
    await expect(page.getByTestId('start-workout')).toBeVisible({ timeout: 60_000 });
    startEach.push((await tapTimed(page, page.getByTestId('start-workout'), { sel: '[data-testid="wo-exercise"]' })).frameMs);
    const f = await tapTimed(page, page.getByTestId('set-row').nth(0).getByTestId('set-check'), { sel: '[data-testid="set-row"]', idx: 0, attr: 'data-done', val: '1' });
    firstEach.push(f.frameMs); firstLong.push(f.longTasks || '-');
    await page.getByTestId('wo-discard').click();
    await page.getByTestId('confirm-sheet-confirm').click();
    await expect(page.getByTestId('start-workout')).toBeVisible({ timeout: 60_000 });
  }

  // ── workout: start → first exercise, previous performance and recommendation; first ✓ immediately ──
  await page.goto('./?e2e#/');
  await expect(page.getByTestId('start-workout')).toBeVisible({ timeout: 60_000 });
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown> & { __ms: Record<string, number>; __events: { name: string; duration: number; processing: number }[] };
    w.__ms = {}; w.__events = [];
    document.addEventListener('pointerdown', (e) => { w.__ms.start ??= e.timeStamp; }, { capture: true, once: true });
    const obs = new MutationObserver(() => {
      if (w.__ms.start == null) return;
      const now = performance.now();
      if (w.__ms.last == null && [...document.querySelectorAll('[data-testid="wo-last"]')].some((e) => (e.textContent ?? '').includes('Last time'))) w.__ms.last = now;
      if (w.__ms.suggestion == null && document.querySelector('[data-testid="wo-suggestion"]')) w.__ms.suggestion = now;
      if (w.__ms.last != null && w.__ms.suggestion != null) obs.disconnect();
    });
    obs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    // NFR-PERF-03: Event Timing (what INP is computed from) for every tap from here on
    new PerformanceObserver((l) => { for (const e of l.getEntries() as PerformanceEventTiming[]) w.__events.push({ name: e.name, duration: e.duration, processing: e.processingEnd - e.processingStart }); })
      .observe({ type: 'event', buffered: false, durationThreshold: 16 } as PerformanceObserverInit);
  });
  const start = await tapTimed(page, page.getByTestId('start-workout'), { sel: '[data-testid="wo-exercise"]' });
  startEach.push(start.frameMs);
  r.startToFirstExercise_eachMs = startEach.join(', ');
  r.startToFirstExerciseMs = Math.max(...startEach); // worst of 5 starts
  // the first ✓ right away – history may still be loading (worst case, no idle period)
  const ticks: number[] = [];
  const ticksDom: number[] = [];
  const first = await tapTimed(page, page.getByTestId('set-row').nth(0).getByTestId('set-check'), { sel: '[data-testid="set-row"]', idx: 0, attr: 'data-done', val: '1' });
  ticks.push(first.frameMs); ticksDom.push(first.domMs);
  firstEach.push(first.frameMs); firstLong.push(first.longTasks || '-');
  await page.waitForFunction(() => { const m = (window as unknown as { __ms: Record<string, number> }).__ms; return m.last != null && m.suggestion != null; }, null, { timeout: 60_000 });
  const ms = await page.evaluate(() => (window as unknown as { __ms: Record<string, number> }).__ms);
  r.startToPreviousPerformanceMs = Math.round(ms.last - ms.start);
  r.startToRecommendationMs = Math.round(ms.suggestion - ms.start);
  for (let i = 1; i < 10; i++) {
    await page.waitForTimeout(300);
    const t = await tapTimed(page, page.getByTestId('set-row').nth(i).getByTestId('set-check'), { sel: '[data-testid="set-row"]', idx: i, attr: 'data-done', val: '1' });
    ticks.push(t.frameMs); ticksDom.push(t.domMs);
  }
  r.setComplete_eachMs = ticks.join(', ');
  r.setComplete_firstEachMs = firstEach.join(', '); // immediate first ✓ after each of the 5 starts
  r.setComplete_firstLongTasks = firstLong.join(' | ');
  r.setComplete_firstMs = Math.max(...firstEach); // worst of 5
  r.setComplete_medianMs = median(ticks);
  r.setComplete_maxMs = Math.max(...ticks, ...firstEach);
  r.setComplete_toDomEachMs = ticksDom.join(', ');
  const events = await page.evaluate(() => (window as unknown as { __events: { name: string; duration: number; processing: number }[] }).__events);
  const taps = events.filter((e) => ['pointerdown', 'pointerup', 'click'].includes(e.name));
  r.inputEvent_maxDurationMs = taps.length ? Math.max(...taps.map((e) => e.duration)) : 0; // ≥ 16 ms entries only (8 ms granularity)
  r.inputEvent_over100Ms = taps.filter((e) => e.duration >= 100).length;
  r.inputEvent_count = taps.length;
  const fin0 = Date.now();
  await page.getByTestId('wo-finish-top').click(); await page.getByTestId('finish-save').click(); await expect(page.getByTestId('done-card')).toBeVisible({ timeout: 60_000 });
  r.finishMs = Date.now() - fin0;

  // ── report only: history, progress, records ──
  const wall = async (fn: () => Promise<unknown>) => { const s = Date.now(); await fn(); return Date.now() - s; };
  r.historyFirstItemMs = await wall(async () => { await page.goto('./?e2e#/history'); await expect(page.getByTestId('history-session').first()).toBeVisible({ timeout: 60_000 }); });
  r.sessionDetailMs = await wall(async () => { await page.getByTestId('history-session').first().click(); await expect(page.getByTestId('detail-exercise').first()).toBeVisible({ timeout: 60_000 }); });
  r.progressListMs = await wall(async () => { await page.goto('./?e2e#/progress'); await expect(page.getByTestId('progress-exercise').first()).toBeVisible({ timeout: 60_000 }); });
  r.exerciseProgressMs = await wall(async () => { await page.goto('./?e2e#/progress/exercise/syn-ex-000000'); await expect(page.locator('svg').first()).toBeVisible({ timeout: 60_000 }); });
  r.recordsPageMs = await wall(async () => { await page.goto('./?e2e#/progress/records'); await expect(page.getByTestId('record-card').first()).toBeVisible({ timeout: 60_000 }); });

  // ── report only: backup of the whole history and its validation ──
  const dir = evidenceDir('perf');
  await page.goto('./?e2e#/backup');
  const dl = page.waitForEvent('download', { timeout: 300_000 });
  const b0 = Date.now();
  await page.getByTestId('backup-now').click();
  const file = await dl;
  r.backupMs = Date.now() - b0;
  const zipPath = `${dir}/synthetic-backup.zip`;
  await file.saveAs(zipPath);
  const { statSync } = await import('node:fs');
  r.backupBytes = statSync(zipPath).size;
  const chooser = page.waitForEvent('filechooser');
  const i0 = Date.now();
  await page.getByTestId('restore-pick').click();
  await (await chooser).setFiles(zipPath);
  await expect(page.getByTestId('restore-preview').or(page.getByTestId('backup-msg'))).toBeVisible({ timeout: 300_000 });
  r.restoreInspectMs = Date.now() - i0;
  r.restoreInspectResult = (await page.getByTestId('restore-preview').count()) ? 'preview shown' : (await page.getByTestId('backup-msg').textContent()) ?? '';

  // ── gates: the documented requirements (NFR-PERF-04 via its documented CI regression thresholds) ──
  const gates: { id: string; metric: string; value: number; limit: number; op: '<=' | '<' }[] = [
    { id: 'NFR-PERF-01', metric: 'startupNormal_toDashboardMedianMs', value: Number(r.startupNormal_toDashboardMedianMs), limit: 2000, op: '<=' },
    { id: 'NFR-PERF-01', metric: 'startupRebuild_toDashboardMs', value: Number(r.startupRebuild_toDashboardMs), limit: 2000, op: '<=' },
    { id: 'WO-01 AC1', metric: 'startToFirstExerciseMs', value: Number(r.startToFirstExerciseMs), limit: 1000, op: '<=' },
    { id: 'BR-SES-02', metric: 'setComplete_firstMs', value: Number(r.setComplete_firstMs), limit: 300, op: '<=' },
    { id: 'BR-SES-02', metric: 'setComplete_medianMs', value: Number(r.setComplete_medianMs), limit: 300, op: '<=' },
    { id: 'BR-SES-02', metric: 'setComplete_maxMs', value: Number(r.setComplete_maxMs), limit: 300, op: '<=' },
    { id: 'NFR-PERF-03', metric: 'inputEvent_maxDurationMs', value: Number(r.inputEvent_maxDurationMs), limit: 100, op: '<' },
    // NFR-PERF-04 (< 20 ms) is accepted on the physical iPhone (owner decision, 28 Nov 2026); CI gates regressions with
    // thresholds set from measured evidence – documented in the Phase 3.1 review package (12-nfr-perf-04-verification-method)
    ...([['p50', 35], ['p95', 50], ['p99', 80], ['max', 150]] as const).map(([k, lim]) => ({ id: 'NFR-PERF-04-CI', metric: `previousPerformance_warm.${k}`, value: (r.previousPerformance_warm as Record<string, number>)[k], limit: lim, op: '<=' as const })),
    ...([['p95', 50], ['max', 150]] as const).map(([k, lim]) => ({ id: 'NFR-PERF-04-CI', metric: `previousPerformance_cold.${k}`, value: (r.previousPerformance_cold as Record<string, number>)[k], limit: lim, op: '<=' as const })),
  ];
  // the documented target, evaluated and reported in every environment (pending verification on the iPhone)
  const w4 = r.previousPerformance_warm as Record<string, number>, c4 = r.previousPerformance_cold as Record<string, number>;
  r.previousPerformance_target20 = { requirement: 'NFR-PERF-04 < 20 ms – pending physical-device verification', warmMax: w4.max, coldMax: c4.max, metInThisEnvironment: w4.max < 20 && c4.max < 20 };
  r.gates = gates.map((g) => ({ ...g, pass: g.op === '<' ? g.value < g.limit : g.value <= g.limit }));
  // every attempt is kept (a CI retry writes browser-retry1.json next to the first one – R-07)
  r.attempt = test.info().retry;
  writeFileSync(`${dir}/${test.info().retry ? `browser-retry${test.info().retry}` : 'browser'}.json`, JSON.stringify(r, null, 2));
  console.log(JSON.stringify(r, null, 2));
  const failed = (r.gates as { pass: boolean }[]).filter((g) => !g.pass);
  expect(failed, `performance requirements not met: ${JSON.stringify(failed)}`).toEqual([]);
});
