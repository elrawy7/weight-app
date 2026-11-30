/**
 * Backup & restore (BAK-01, BAK-02, BR-BAK-01…05).
 * ZIP layout: manifest.json · data.json · photos/<id>.<ext> · csv/{sessions,sets,body}.csv
 */
import type JSZipT from 'jszip';
import { DATA_CHANNEL_NAME } from '../../db/flavour';
import { z } from 'zod';
import type { WeightDB } from '../../db/schema';
import { CURRENT_SCHEMA_VERSION, DATA_STORES, SCHEMA_V1 } from '../../db/schema';
import { maintenance } from '../progress/recordsOps';
import { finalizePendingSnapshot, newSnapshotId, PENDING_SNAPSHOT_KEY } from '../../db/open';
export { PENDING_SNAPSHOT_KEY };
import { dataRevision } from '../../db/revision';
import { sha256Hex, canonicalJson } from '../../domain/hash';
import { nowIso } from '../../domain/dates';
import { uuidv7 } from '../../domain/uuid';

/** JSZip is loaded on demand so it is not part of the initial bundle (NFR-PERF-05). */
const loadZip = async () => (await import('jszip')).default;

export const BACKUP_FORMAT = 'weight-backup';
export const BACKUP_FORMAT_VERSION = 1;
export class BackupError extends Error {}
/**
 * P31-01: the data on this device changed after the backup was checked (or while the restore was preparing its recovery
 * copy) – for example a workout saved in another tab. Nothing was replaced; check the backup again.
 */
export class StaleRestoreError extends BackupError {
  constructor(readonly stage: 'before-snapshot' | 'before-replace') {
    super('Your data changed while the restore was being prepared (for example a workout saved in another tab). Nothing was replaced. Check the backup again and confirm.');
  }
}

const ManifestZ = z.object({
  format: z.literal(BACKUP_FORMAT), formatVersion: z.number().int(), schemaVersion: z.number().int(), appVersion: z.string(), createdAt: z.string(),
  counts: z.record(z.string(), z.number()), files: z.record(z.string(), z.string().length(64)), dataSha256: z.string().length(64),
  /** R-03: which canonical form `dataSha256` was computed from (absent in backups made before Phase 3.1 final). */
  canonicalVersion: z.number().int().optional(),
});
export type Manifest = z.infer<typeof ManifestZ>;

const csvCell = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const csv = (header: string[], rows: unknown[][]) => [header.join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n') + '\n';

/**
 * Stores that a backup of a given schema version may lack, because an explicitly supported migration adds them.
 * R-03: every other store must be present. (The store list has not changed since Phase 1, so none for v1.)
 */
export const OPTIONAL_STORES: Record<number, string[]> = { 1: [] };

/** Every store of the open database, read inside the CURRENT transaction (the caller provides it). */
async function readAllInTx(db: WeightDB): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const t of db.tables) out[t.name] = await t.toArray();
  return out;
}
/** P31-01: every store in ONE read-only transaction, with its revision. */
async function readConsistent(db: WeightDB): Promise<{ rows: Record<string, unknown[]>; revision: string }> {
  const rows = await db.transaction('r', db.tables, () => readAllInTx(db));
  return { rows, revision: dataRevision(rows) };
}

/**
 * P31-01: revision INCLUDING the actual bytes of every Blob (photos), so an image replaced by a different one of the same
 * size and type is detected. Computed outside any transaction (hashing is asynchronous); the synchronous dataRevision
 * guards the replacement transaction itself, and the recovery copy is taken inside that transaction.
 */
export async function contentRevision(stores: Record<string, unknown[]>): Promise<string> {
  const parts = [dataRevision(stores)];
  for (const name of Object.keys(stores).sort()) {
    for (const r of stores[name] ?? []) {
      if (!r || typeof r !== 'object') continue;
      for (const k of Object.keys(r).sort()) {
        const v = (r as Record<string, unknown>)[k];
        if (typeof Blob !== 'undefined' && v instanceof Blob) parts.push(`${name}.${k}:${await sha256Hex(new Uint8Array(await v.arrayBuffer()))}`);
      }
    }
  }
  return parts.join('|');
}

/** Test seam (P31-01 INV-S4): runs right after the replacement transaction commits, before the copy is moved. */
export const __testHooks: { afterReplace?: () => void } = {};

/** R-03: all stores are read in ONE read-only transaction – a consistent snapshot, even with another tab writing. */
async function collect(db: WeightDB) {
  const { rows: all, revision } = await readConsistent(db);
  // a pending recovery copy (P31-01) is never part of a backup or of the "same data" comparison
  all.kv = ((all.kv ?? []) as { key: string }[]).filter((k) => k.key !== PENDING_SNAPSHOT_KEY);
  const snapshot = Object.fromEntries(DATA_STORES.map((n) => [n, (all[n] ?? []) as Record<string, unknown>[]]));
  const data: Record<string, unknown[]> = {};
  const photos: { path: string; blob: Blob }[] = [];
  for (const name of DATA_STORES) {
    const rows = snapshot[name];
    if (name === 'progressPhotos') {
      data[name] = rows.map((r: Record<string, unknown>) => {
        const { blob, thumbBlob, ...rest } = r as { blob?: Blob; thumbBlob?: Blob } & Record<string, unknown>;
        const ext = blob?.type === 'image/png' ? 'png' : 'jpg';
        if (blob) photos.push({ path: `photos/${rest.id}.${ext}`, blob });
        if (thumbBlob) photos.push({ path: `photos/${rest.id}.thumb.jpg`, blob: thumbBlob });
        return { ...rest, blobPath: blob ? `photos/${rest.id}.${ext}` : null, thumbPath: thumbBlob ? `photos/${rest.id}.thumb.jpg` : null, blobType: blob?.type ?? null };
      });
    } else if (name === 'backups') {
      data[name] = rows; // history of backups is kept
    } else data[name] = rows;
  }
  return { data, photos, revision, rows: all };
}

export interface BackupResult { blob: Blob; fileName: string; manifest: Manifest }

export async function createBackup(db: WeightDB, appVersion: string, now = new Date()): Promise<BackupResult> {
  const { data, photos } = await collect(db);
  const JSZip = await loadZip();
  const zip = new JSZip();
  const dataJson = JSON.stringify({ format: BACKUP_FORMAT, schemaVersion: CURRENT_SCHEMA_VERSION, stores: data });
  const files: Record<string, string> = { 'data.json': await sha256Hex(dataJson) };
  zip.file('data.json', dataJson);
  for (const p of photos) {
    const bytes = new Uint8Array(await p.blob.arrayBuffer());
    files[p.path] = await sha256Hex(bytes);
    zip.file(p.path, bytes);
  }
  // convenience CSVs (not used for restore)
  const ex = new Map((data.exercises as { id: string; name: string }[]).map((e) => [e.id, e.name]));
  const sessions = data.sessions as { id: string; localDate: string; templateId?: string; status: string; durationMin?: number | null; source: string }[];
  const ses = data.sessionExercises as { id: string; sessionId: string; exerciseId: string }[];
  const seMap = new Map(ses.map((s) => [s.id, s]));
  const sesDate = new Map(sessions.map((s) => [s.id, s.localDate]));
  const csvFiles: Record<string, string> = {
    'csv/sessions.csv': csv(['id', 'date', 'template', 'status', 'duration_min', 'source'], sessions.map((s) => [s.id, s.localDate, s.templateId ?? '', s.status, s.durationMin ?? '', s.source])),
    'csv/sets.csv': csv(['date', 'exercise', 'set', 'type', 'weight_kg', 'reps', 'rpe', 'completed'], (data.sets as { sessionExerciseId: string; orderIndex: number; setType: string; weightKg: number | null; reps: number | null; rpe: number | null; completed: number }[])
      .map((x) => { const se = seMap.get(x.sessionExerciseId); return [se ? sesDate.get(se.sessionId) ?? '' : '', se ? ex.get(se.exerciseId) ?? se.exerciseId : '', x.orderIndex, x.setType, x.weightKg ?? '', x.reps ?? '', x.rpe ?? '', x.completed ? 1 : 0]; })
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))),
    'csv/body.csv': csv(['date', 'weight_kg', 'waist_cm', 'source'], (data.bodyMeasurements as { date: string; weightKg?: number | null; waistCm?: number | null; source: string }[]).map((b) => [b.date, b.weightKg ?? '', b.waistCm ?? '', b.source])),
  };
  for (const [p, c] of Object.entries(csvFiles)) { zip.file(p, c); files[p] = await sha256Hex(c); }
  const counts = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length]));
  const manifest: Manifest = {
    format: BACKUP_FORMAT, formatVersion: BACKUP_FORMAT_VERSION, schemaVersion: CURRENT_SCHEMA_VERSION, appVersion, createdAt: now.toISOString(), counts, files,
    dataSha256: await fingerprint(data), canonicalVersion: CANONICAL_VERSION,
  };
  zip.file('manifest.json', JSON.stringify(manifest, null, 1));
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', mimeType: 'application/zip' });
  const stamp = now.toISOString().slice(0, 16).replace('T', '-').replace(':', '');
  const fileName = `weight-backup-${stamp}.zip`;
  return { blob, fileName, manifest };
}

/**
 * Runtime keys left out of the content fingerprint, per canonical version: 1 = Phase 1–3 backups, 2 = Phase 3.1
 * (f95ac25), 3 = now. R-03: a restore recomputes the fingerprint with the version the backup was made with.
 */
const RUNTIME_KV: Record<number, string[]> = {
  1: ['lastRestoreHash'],
  2: ['lastRestoreHash', 'restTimer', 'recordsVersion', 'recordsDirty'],
  3: ['lastRestoreHash', 'restTimer', 'recordsVersion', 'recordsDirty', 'recordsSeq'],
};
export const CANONICAL_VERSION = 3;

/**
 * R-03: the fingerprint is computed from the JSON form of the data (exactly what data.json holds), so a restore can
 * recompute it. Version 1/2 fingerprints were computed from the in-memory rows, where keys holding `undefined` (which
 * JSON drops) were included – those cannot be recomputed from the file.
 */
export const fingerprint = (stores: Record<string, unknown[]>, version = CANONICAL_VERSION) =>
  sha256Hex(canonicalJson(stripVolatile(JSON.parse(JSON.stringify(stores)) as Record<string, unknown[]>, version)));

/** Content fingerprint that ignores bookkeeping stores, so "same data" is detected across backups (BAK-02 AC3). */
function stripVolatile(data: Record<string, unknown[]>, version = CANONICAL_VERSION) {
  const { backups: _b, kv, settings, ...rest } = data;
  // runtime state (rest timer, records bookkeeping) is not part of "the same data"
  const skip = RUNTIME_KV[version] ?? RUNTIME_KV[CANONICAL_VERSION];
  const kvStable = (kv as { key: string }[] | undefined)?.filter((k) => !skip.includes(k.key)) ?? [];
  const settingsStable = (settings as Record<string, unknown>[] | undefined)?.map(({ lastBackupAt: _l, persistCheckedAt: _p, persistGranted: _g, updatedAt: _u, ...s }) => s) ?? [];
  return { ...rest, kv: kvStable, settings: settingsStable };
}

/** Record a finished backup (after the user shared/saved it). */
export async function recordBackup(db: WeightDB, r: BackupResult): Promise<void> {
  const t = nowIso();
  await db.transaction('rw', [db.backups, db.settings], async () => {
    await db.backups.add({ id: uuidv7(), createdAt: t, appVersion: r.manifest.appVersion, schemaVersion: r.manifest.schemaVersion, counts: r.manifest.counts, sha256: r.manifest.dataSha256, includesPhotos: Object.keys(r.manifest.files).some((f) => f.startsWith('photos/')), kind: 'manual', fileName: r.fileName });
    await db.settings.update('app', { lastBackupAt: t, updatedAt: t });
  });
}

export interface RestorePreview {
  manifest: Manifest; counts: Record<string, number>; identicalToCurrent: boolean; data: Record<string, unknown[]>; photos: Map<string, Blob>;
  /** R-03: false only for a backup made before canonical version 3 whose fingerprint cannot be recomputed. */
  fingerprintVerified: boolean;
  /** P31-01: revision of this device's data when the backup was checked; the restore is bound to it. */
  baseRevision: string;
  /** P31-01: the same, including the bytes of every photo (detects a same-size, same-type image replacement). */
  baseContentRevision: string;
}

/**
 * E: limits checked before anything is unpacked (a phone has limited memory; a ZIP can claim to unpack to gigabytes).
 * Mutable only so tests can lower them.
 */
export const LIMITS = { fileBytes: 512 * 2 ** 20, entryBytes: 256 * 2 ** 20, totalBytes: 1536 * 2 ** 20, entries: 20_000, rows: 2_000_000 };
const mb = (n: number) => `${Math.round(n / 2 ** 20)} MB`;
/** Unpacked size an entry declares in the ZIP directory (read without unpacking). */
const entrySize = (f: JSZipT.JSZipObject): number => (f as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;

/** Validate everything before touching the database (BAK-02 AC1, Phase 3.1 E). */
export async function inspectBackup(db: WeightDB, file: Blob): Promise<RestorePreview> {
  if (!file.size) throw new BackupError('The file is empty – not a Weight backup.');
  if (file.size > LIMITS.fileBytes) throw new BackupError(`This backup is too large (${mb(file.size)}; the limit is ${mb(LIMITS.fileBytes)}).`);
  let zip: JSZipT;
  const JSZip = await loadZip();
  try { zip = await JSZip.loadAsync(await file.arrayBuffer()); } catch { throw new BackupError('This is not a ZIP file, or it is damaged.'); }
  const entries = Object.values(zip.files).filter((f) => !f.dir);
  if (entries.length > LIMITS.entries) throw new BackupError(`This backup has too many files (${entries.length}).`);
  let total = 0;
  for (const f of entries) {
    const n = entrySize(f);
    total += n;
    if (n > LIMITS.entryBytes) throw new BackupError(`${f.name} is too large to restore on this device (${mb(n)}).`);
  }
  if (total > LIMITS.totalBytes) throw new BackupError(`This backup is too large to restore on this device (${mb(total)} unpacked).`);
  const mf = zip.file('manifest.json');
  if (!mf) throw new BackupError('manifest.json is missing – not a Weight backup.');
  let manifest: Manifest;
  try { manifest = ManifestZ.parse(JSON.parse(await mf.async('string'))); } catch { throw new BackupError('manifest.json is not valid.'); }
  if (manifest.formatVersion > BACKUP_FORMAT_VERSION) throw new BackupError('This backup was made by a newer version of Weight. Update the app first.');
  if (manifest.formatVersion < 1) throw new BackupError(`Backup format v${manifest.formatVersion} is not supported.`);
  if (manifest.schemaVersion > CURRENT_SCHEMA_VERSION) throw new BackupError(`Backup schema v${manifest.schemaVersion} is newer than this app (v${CURRENT_SCHEMA_VERSION}).`);
  if (manifest.schemaVersion < 1) throw new BackupError(`Backup schema v${manifest.schemaVersion} is not supported by this app.`);
  if (!manifest.files['data.json'] || !zip.file('data.json')) throw new BackupError('data.json is missing – the backup is incomplete. Nothing was changed.');
  const photos = new Map<string, Blob>();
  for (const [path, hash] of Object.entries(manifest.files)) {
    const f = zip.file(path);
    if (!f) throw new BackupError(`File listed in the manifest is missing: ${path}`);
    const bytes = await f.async('uint8array');
    const h = path.endsWith('.json') || path.endsWith('.csv') ? await sha256Hex(new TextDecoder().decode(bytes)) : await sha256Hex(bytes);
    if (h !== hash) throw new BackupError(`Checksum mismatch in ${path} – the backup is damaged. Nothing was changed.`);
    if (path.startsWith('photos/')) photos.set(path, new Blob([bytes], { type: path.endsWith('.png') ? 'image/png' : 'image/jpeg' }));
  }
  let parsed: { format: string; schemaVersion?: number; stores: Record<string, unknown[]> };
  try { parsed = JSON.parse(await zip.file('data.json')!.async('string')); } catch { throw new BackupError('data.json is not valid JSON – the backup is damaged. Nothing was changed.'); }
  if (!parsed || parsed.format !== BACKUP_FORMAT || typeof parsed.stores !== 'object' || parsed.stores === null || Array.isArray(parsed.stores)) throw new BackupError('data.json is not a Weight backup.');
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== manifest.schemaVersion) throw new BackupError('The schema version in data.json does not match the manifest – the backup is damaged.');
  for (const s of Object.keys(parsed.stores)) if (!DATA_STORES.includes(s)) throw new BackupError(`Unknown store in backup: ${s}`);
  // R-03: every required store present (an absent store would otherwise be restored as EMPTY)
  const optional = OPTIONAL_STORES[manifest.schemaVersion] ?? [];
  for (const s of DATA_STORES) if (!(s in parsed.stores) && !optional.includes(s)) throw new BackupError(`The store "${s}" is missing from data.json – the backup is incomplete. Nothing was changed.`);
  for (const s of DATA_STORES) if (!Array.isArray(parsed.stores[s] ?? [])) throw new BackupError(`Store ${s} is not a list.`);
  // R-03: record counts in the manifest match the data
  for (const s of new Set([...DATA_STORES, ...Object.keys(manifest.counts)])) {
    const n = (parsed.stores[s] ?? []).length;
    if ((manifest.counts[s] ?? 0) !== n) throw new BackupError(`Record count for "${s}" does not match the manifest (${manifest.counts[s] ?? 0} listed, ${n} found) – the backup is inconsistent. Nothing was changed.`);
  }
  // R-03: the canonical data fingerprint is recomputed and must match the manifest. Backups made before canonical
  // version 3 are checked against the old forms too; if none reproduces it they are accepted on their file checksums
  // (verified above) and the preview says the fingerprint could not be verified.
  let fingerprintVerified = false;
  let fpVersion = manifest.canonicalVersion ?? 2;
  if (manifest.canonicalVersion !== undefined) {
    if (!RUNTIME_KV[manifest.canonicalVersion] || (await fingerprint(parsed.stores, manifest.canonicalVersion)) !== manifest.dataSha256) throw new BackupError('The data does not match the fingerprint in the manifest – the backup was changed or is damaged. Nothing was changed.');
    fingerprintVerified = true;
  } else {
    for (const v of [2, 1]) if ((await fingerprint(parsed.stores, v)) === manifest.dataSha256) { fingerprintVerified = true; fpVersion = v; break; }
  }
  validateRows(parsed.stores);
  checkIntegrity(parsed.stores);
  // R-03: every photo a record refers to is in the archive (listed and checksum-verified above)
  for (const r of (parsed.stores.progressPhotos ?? []) as { id: string; blobPath?: unknown; thumbPath?: unknown }[]) {
    for (const ref of [r.blobPath, r.thumbPath]) {
      if (ref == null) continue;
      if (typeof ref !== 'string' || !photos.has(ref)) throw new BackupError(`Photo ${r.id} refers to ${String(ref)}, which is not in the backup – the backup is incomplete. Nothing was changed.`);
    }
    if (r.blobPath == null) throw new BackupError(`Photo ${r.id} has no image in the backup – the backup is incomplete. Nothing was changed.`);
  }
  const current = await collect(db);
  // identical-data check: new fingerprints from the JSON form; legacy ones the way they were made (in-memory rows)
  const identical = manifest.canonicalVersion !== undefined
    ? (await fingerprint(current.data, fpVersion)) === manifest.dataSha256
    : (await sha256Hex(canonicalJson(stripVolatile(current.data, 1)))) === manifest.dataSha256 || (await sha256Hex(canonicalJson(stripVolatile(current.data, 2)))) === manifest.dataSha256;
  return { manifest, counts: Object.fromEntries(DATA_STORES.map((s) => [s, (parsed.stores[s] ?? []).length])), identicalToCurrent: identical, data: parsed.stores, photos, fingerprintVerified, baseRevision: current.revision, baseContentRevision: await contentRevision(withoutPending(current.rows)) };
}

type Rule = (v: unknown) => boolean;
const str: Rule = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;
const optStr: Rule = (v) => v == null || typeof v === 'string';
const num = (lo: number, hi: number, int = false): Rule => (v) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi && (!int || Number.isInteger(v));
const opt = (r: Rule): Rule => (v) => v == null || r(v);
const oneOf = (...xs: unknown[]): Rule => (v) => xs.includes(v);
const isoDate: Rule = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
/** Field rules for the values calculations depend on (E: a backup cannot bring in NaN, text, or impossible values). */
const FIELD_RULES: Record<string, Record<string, Rule>> = {
  sets: { sessionExerciseId: str, orderIndex: num(-1e6, 1e6), setType: oneOf('warmup', 'working', 'drop', 'failure'), weightKg: opt(num(0, 1000)), reps: opt(num(0, 200, true)), rpe: opt(num(1, 10)), completed: oneOf(0, 1), durationSec: opt(num(0, 36000)), distanceM: opt(num(0, 1_000_000)) },
  sessions: { status: oneOf('active', 'paused', 'completed', 'discarded'), localDate: isoDate, durationMin: opt(num(0, 1440)), programId: optStr, templateId: optStr, kneePain: opt(num(0, 10)), energy: opt(num(0, 10)) },
  sessionExercises: { sessionId: str, exerciseId: str, orderIndex: num(-1e6, 1e6), status: oneOf('pending', 'in_progress', 'completed', 'skipped', 'replaced', 'not_recorded'), painScore: opt(num(0, 10)) },
  exercises: { name: str, loadMode: oneOf('total', 'per_hand', 'stack', 'bodyweight', 'assist', 'band', 'none') },
  templates: { programId: str }, templateExercises: { templateId: str, exerciseId: str }, schedules: { programId: str },
  bodyMeasurements: { date: isoDate, weightKg: opt(num(10, 700)), waistCm: opt(num(10, 400)) },
  personalRecords: { exerciseId: str, value: num(-1e9, 1e9) },
};
/** Primary key of each store, from the schema ("id", "key", or a compound "[a+b]"). */
const pkOf = (store: string): string[] => { const k = (SCHEMA_V1[store] ?? 'id').split(',')[0].trim().replace(/^&/, ''); return k.startsWith('[') ? k.slice(1, -1).split('+') : [k]; };

/** E: every row is a record with a valid, unique primary key and sane values; the total is bounded. */
export function validateRows(st: Record<string, unknown[]>): void {
  let total = 0;
  for (const store of DATA_STORES) {
    const rows = st[store] ?? [];
    total += rows.length;
    if (total > LIMITS.rows) throw new BackupError(`This backup has too many records (more than ${LIMITS.rows.toLocaleString('en')}).`);
    const keys = pkOf(store);
    const seen = new Set<string>();
    rows.forEach((row, i) => {
      const where = `${store} #${i + 1}`;
      if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new BackupError(`Backup has invalid data: ${where} is not a record.`);
      const r = row as Record<string, unknown>;
      for (const k of keys) if (!str(r[k])) throw new BackupError(`Backup has invalid data: ${where} has no valid ${k}.`);
      const pk = keys.map((k) => r[k]).join('\u0000');
      if (seen.has(pk)) throw new BackupError(`Backup has invalid data: duplicate id ${keys.map((k) => String(r[k])).join('+')} in ${store}.`);
      seen.add(pk);
      for (const [f, rule] of Object.entries(FIELD_RULES[store] ?? {})) if (!rule(r[f])) throw new BackupError(`Backup has invalid data: ${where} has an invalid ${f} (${JSON.stringify(r[f])?.slice(0, 40)}).`);
    });
  }
}

/** Referential integrity (BR-BAK-02; E: every link between records). */
export function checkIntegrity(st: Record<string, unknown[]>): void {
  const ids = (s: string) => new Set(((st[s] ?? []) as { id: string }[]).map((r) => r.id));
  const ex = ids('exercises'), ses = ids('sessions'), se = ids('sessionExercises'), tp = ids('templates'), pr = ids('programs'), mg = ids('muscleGroups');
  const bad = (msg: string) => { throw new BackupError(`Backup is inconsistent: ${msg}`); };
  for (const r of (st.exerciseMuscles ?? []) as { exerciseId: string; muscleGroupId: string }[]) { if (!ex.has(r.exerciseId)) bad(`muscle link references unknown exercise ${r.exerciseId}`); if (mg.size && !mg.has(r.muscleGroupId)) bad(`muscle link references unknown muscle ${r.muscleGroupId}`); }
  for (const r of (st.exerciseVideos ?? []) as { id: string; exerciseId: string }[]) if (!ex.has(r.exerciseId)) bad(`video ${r.id} references unknown exercise ${r.exerciseId}`);
  for (const r of (st.exerciseAlternatives ?? []) as { exerciseId: string; alternativeId: string }[]) if (!ex.has(r.exerciseId) || !ex.has(r.alternativeId)) bad(`alternative ${r.exerciseId} → ${r.alternativeId} references an unknown exercise`);
  for (const r of (st.schedules ?? []) as { id: string; programId: string }[]) if (!pr.has(r.programId)) bad(`schedule ${r.id} has no program`);
  for (const r of (st.legacyPerformance ?? []) as { id: string; exerciseId: string }[]) if (!ex.has(r.exerciseId)) bad(`legacy entry ${r.id} references unknown exercise ${r.exerciseId}`);
  for (const r of (st.sets ?? []) as { id: string; sessionExerciseId: string }[]) if (!se.has(r.sessionExerciseId)) bad(`set ${r.id} has no exercise entry`);
  for (const r of (st.sessionExercises ?? []) as { id: string; sessionId: string; exerciseId: string }[]) { if (!ses.has(r.sessionId)) bad(`entry ${r.id} has no session`); if (!ex.has(r.exerciseId)) bad(`entry ${r.id} references unknown exercise ${r.exerciseId}`); }
  for (const r of (st.templateExercises ?? []) as { id: string; templateId: string; exerciseId: string }[]) { if (!tp.has(r.templateId)) bad(`row ${r.id} has no template`); if (!ex.has(r.exerciseId)) bad(`row ${r.id} references unknown exercise ${r.exerciseId}`); }
  for (const r of (st.templates ?? []) as { id: string; programId: string }[]) if (!pr.has(r.programId)) bad(`template ${r.id} has no program`);
}

/**
 * Atomic restore (BAK-02 AC2), safe against concurrent writers (P31-01):
 *  1. read every store in one read-only transaction; its revision – including the bytes of every photo – must equal the
 *     one the user confirmed (else refuse; nothing is written anywhere);
 *  2. in ONE read-write transaction over every store: re-read and refuse if anything changed since step 1; otherwise
 *     keep the exact rows being replaced as the recovery copy (kv, same transaction), clear all stores, write the backup;
 *  3. move the recovery copy to the snapshot database, then keep the three newest snapshots.
 * A refused or failed restore therefore never adds, replaces or evicts a snapshot. If the app stops after step 2, the
 * next start-up completes step 3 (maintenance). If the content is identical to what is on the device, nothing is
 * written (AC3).
 */
export async function restoreBackup(db: WeightDB, pv: RestorePreview): Promise<{ status: 'restored' | 'identical'; records: number; snapshotId: string | null }> {
  if (pv.identicalToCurrent) return { status: 'identical', records: 0, snapshotId: null };
  // 1. still the data the user confirmed – including the bytes of every photo
  const before = await readConsistent(db);
  if (before.revision !== pv.baseRevision || (await contentRevision(withoutPending(before.rows))) !== pv.baseContentRevision) throw new StaleRestoreError('before-snapshot');
  const snapshotId = newSnapshotId();
  let records = 0;
  // 2. ONE read-write transaction: re-check, keep the exact rows being replaced as the recovery copy, replace.
  //    Nothing can commit in between (IndexedDB serialises it against every other connection), so the copy is exactly
  //    what is replaced – including a photo swapped for one of the same size and type after step 1.
  await db.transaction('rw', db.tables, async () => {
    const replaced = await readAllInTx(db);
    if (dataRevision(replaced) !== before.revision) throw new StaleRestoreError('before-replace');
    for (const t of db.tables) await t.clear();
    for (const s of DATA_STORES) {
      let rows = (pv.data[s] ?? []) as Record<string, unknown>[];
      if (s === 'progressPhotos') {
        rows = rows.map(({ blobPath, thumbPath, blobType: _bt, ...r }) => ({ ...r, blob: pv.photos.get(blobPath as string), ...(thumbPath ? { thumbBlob: pv.photos.get(thumbPath as string) } : {}) }));
      }
      if (rows.length) await db.table(s).bulkAdd(rows);
      records += rows.length;
    }
    await db.kv.put({ key: 'lastRestoreHash', value: pv.manifest.dataSha256 });
    await db.kv.put({ key: PENDING_SNAPSHOT_KEY, value: { id: snapshotId, createdAt: nowIso(), fromVersion: db.verno, toVersion: CURRENT_SCHEMA_VERSION, reason: 'before restore', data: withoutPending(replaced) } });
  });
  // a refused or failed restore never reaches this point: no snapshot was written, none was removed
  __testHooks.afterReplace?.();
  // 3. move the copy to the snapshot database, then apply retention (if the app stops first, start-up does this)
  await finalizePendingSnapshot(db);
  // P31-01: other open tabs still show (and could write from) the replaced data – they reload
  announceDataReplaced();
  // E / A-03: the same repair as at start-up (stale rest timer, unfinished records recompute)
  await maintenance(db, { rebuildIfMissing: false }); // a full rebuild, if needed, happens at the next start
  return { status: 'restored', records, snapshotId };
}

/** Rows without a pending recovery copy (it is bookkeeping, never data). */
function withoutPending(rows: Record<string, unknown[]>): Record<string, unknown[]> {
  return { ...rows, kv: ((rows.kv ?? []) as { key: string }[]).filter((k) => k.key !== PENDING_SNAPSHOT_KEY) };
}

/** P31-01: tells other open tabs of this app that all data was replaced by a restore. */
export const DATA_CHANNEL = DATA_CHANNEL_NAME;
/** Identifies this tab, so the tab that restored does not reload itself. */
export const TAB_ID = Math.random().toString(36).slice(2);
export function announceDataReplaced(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const ch = new BroadcastChannel(DATA_CHANNEL);
  ch.postMessage({ type: 'restored', from: TAB_ID });
  ch.close();
}

/** iOS share sheet when available (BAK-01 AC1), download otherwise. */
export async function deliverFile(blob: Blob, fileName: string): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const file = new File([blob], fileName, { type: blob.type || 'application/octet-stream' });
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (nav.canShare?.({ files: [file] }) && nav.share) {
    try { await nav.share({ files: [file], title: fileName }); return 'shared'; }
    catch (e) { if ((e as Error).name === 'AbortError') return 'cancelled'; }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = fileName; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return 'downloaded';
}

export function daysSince(iso: string | null, now = new Date()): number | null {
  if (!iso) return null;
  return Math.floor((now.getTime() - new Date(iso).getTime()) / 86400000);
}
/** DASH-06 / BAK-03: warn when there is data and no backup for ≥ N days (or never). */
export function backupState(lastBackupAt: string | null, reminderDays: number, hasData: boolean, now = new Date()): 'ok' | 'due' | 'never' {
  if (!hasData) return 'ok';
  const d = daysSince(lastBackupAt, now);
  if (d === null) return 'never';
  return d >= reminderDays ? 'due' : 'ok';
}
