/* Build flavour (P-0 / PREVIEW-SETUP v2 §3). A production build (PREVIEW unset) gets exactly the production names.
   A preview build gets names that can never touch production storage, even on the same origin. */
declare const __PREVIEW__: boolean;

export const PREVIEW: boolean = typeof __PREVIEW__ !== 'undefined' && __PREVIEW__ === true;

export const DB_NAME = PREVIEW ? 'weight-preview' : 'weight';
export const SNAPSHOT_DB_NAME = PREVIEW ? 'weight-preview-snapshots' : 'weight-snapshots';
export const DATA_CHANNEL_NAME = PREVIEW ? 'weight-preview-data' : 'weight-data';

/** A fixed, non-interactive PREVIEW frame and label (preview builds only). Pointer events pass through. */
export function mountPreviewMarker(): void {
  if (!PREVIEW || typeof document === 'undefined') return;
  const frame = document.createElement('div');
  frame.setAttribute('data-testid', 'preview-marker');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;inset:0;border:3px solid #F57C00;pointer-events:none;z-index:2147483647;';
  const label = document.createElement('div');
  label.textContent = 'PREVIEW · synthetic data';
  label.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:env(safe-area-inset-top,0px);background:#F57C00;color:#fff;font:700 11px/16px system-ui,sans-serif;letter-spacing:.06em;padding:1px 10px;border-radius:0 0 8px 8px;pointer-events:none;z-index:2147483647;';
  document.body.append(frame, label);
  document.title = 'Weight Preview';
}
