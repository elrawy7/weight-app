import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MantineProvider } from '@mantine/core';
import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import './app/styles.css';
import { theme } from './app/theme';
import { App } from './app/App';
import { RecoveryScreen } from './app/Recovery';
import { openDatabase } from './db/open';
import { ensureSeed } from './db/seed';
import { requestPersistence } from './features/settings/storage';
import { initServiceWorker } from './pwa/update';
import { maintainRecords, maintenance } from './features/progress/recordsOps';
import { DATA_CHANNEL, TAB_ID } from './features/backup/backup';
import { previousPerformance } from './features/workout/workoutOps';
import { historyFor } from './features/workout/suggestionCtx';
import { mountPreviewMarker } from './db/flavour';

const root = createRoot(document.getElementById('root')!);

async function boot() {
  mountPreviewMarker();
  initServiceWorker();
  // P31-02: if another tab changes the database version while this one runs, this tab stops and explains
  const r = await openDatabase(undefined, undefined, undefined, { onVersionChange: (err) => root.render(<MantineProvider theme={theme} defaultColorScheme="dark"><RecoveryScreen error={err} /></MantineProvider>) });
  if (!r.ok) {
    root.render(<MantineProvider theme={theme} defaultColorScheme="dark"><RecoveryScreen error={r.error} /></MantineProvider>);
    return;
  }
  try {
    await ensureSeed(r.db);
    // purge discarded > 30 days, stale timer, frozen names – before the first screen; records afterwards (below)
    await maintenance(r.db, { records: false });
  } catch (e) {
    root.render(<MantineProvider theme={theme} defaultColorScheme="dark"><RecoveryScreen error={e as Error} /></MantineProvider>);
    return;
  }
  void requestPersistence(r.db); // PWA-04 AC1 – result stored in settings
  const e2e = import.meta.env.DEV || new URLSearchParams(location.search).has('e2e');
  (window as unknown as { __weightDb?: unknown }).__weightDb = e2e ? r.db : undefined;
  // R-06: test hooks for the performance run (the real lookups, timed in the page)
  (window as unknown as { __weightPerfApi?: unknown }).__weightPerfApi = e2e ? { previousPerformance, historyFor } : undefined;
  // P31-01: another tab restored a backup – this tab's screens show replaced data, so it reloads (nothing is lost:
  // everything is in the database)
  if (typeof BroadcastChannel !== 'undefined') new BroadcastChannel(DATA_CHANNEL).onmessage = (m) => { const d = m.data as { type?: string; from?: string }; if (d?.type === 'restored' && d.from !== TAB_ID) location.reload(); };
  root.render(<StrictMode><App db={r.db} /></StrictMode>);
  // R-05 / R-06: a records (re)build – e.g. the one-time rebuild after an update – must not delay start-up. Screens
  // update live when it commits; until then the dirty marker / version keep it pending (it resumes on next start).
  const rec = maintainRecords(r.db).then((x) => { (window as unknown as { __weightRecords?: string }).__weightRecords = x; });
  (window as unknown as { __weightRecordsReady?: Promise<void> }).__weightRecordsReady = rec;
  void rec.catch((e) => console.error('Records maintenance failed; it is retried on the next start.', e));
}

boot().catch((e) => root.render(<MantineProvider theme={theme} defaultColorScheme="dark"><RecoveryScreen error={e as Error} /></MantineProvider>));
