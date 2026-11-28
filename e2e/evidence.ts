/**
 * R-07: every Playwright run keeps its evidence in its own folder, evidence/<run>/…, which no later run touches
 * (Playwright empties its outputDir at every start – earlier reports were lost that way). <run> comes from
 * EVIDENCE_RUN (set once per run in playwright.config.ts: time stamp + suite, or a fixed name in CI).
 */
import { mkdirSync } from 'node:fs';

export const evidenceRoot = () => `${process.env.EVIDENCE_ROOT ?? 'evidence'}/${process.env.EVIDENCE_RUN ?? 'adhoc'}`;
export function evidenceDir(kind: string): string {
  const d = `${evidenceRoot()}/${kind}`;
  mkdirSync(d, { recursive: true });
  return d;
}
