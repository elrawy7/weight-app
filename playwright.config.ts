import { defineConfig, devices } from '@playwright/test';
import { existsSync } from 'node:fs';

const localChrome = '/usr/bin/google-chrome';
const useLocalChrome = !process.env.CI && existsSync(localChrome);
const chromium = useLocalChrome ? { launchOptions: { executablePath: localChrome } } : {};
// R-07: one folder per run – a later run (functional, perf, a11y, measure…) never overwrites an earlier one's evidence
const suite = process.env.SUITE ?? (process.env.PERF ? 'perf' : 'functional');
process.env.EVIDENCE_RUN ??= `${new Date().toISOString().replace(/[:.]/g, '-')}-${suite}`;
const runDir = `${process.env.EVIDENCE_ROOT ?? 'evidence'}/${process.env.EVIDENCE_RUN}`;
const iphone = { viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: devices['iPhone 15'].userAgent };

export default defineConfig({
  testDir: 'e2e',
  // R-07: the functional suite leaves accessibility, layout measurement and performance to their own runs/reports
  testIgnore: suite === 'functional' ? ['**/a11y.spec.ts', '**/measure.spec.ts', '**/perf.spec.ts'] : [],
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  outputDir: `${runDir}/test-results`,
  reporter: [['list'], ['html', { open: 'never', outputFolder: `${runDir}/playwright-report` }], ['json', { outputFile: `${runDir}/results.json` }]],
  // PRV-1 (owner-authorized 30 Nov): never record commit author details (names, e-mail) in public CI test reports
  captureGitInfo: { commit: false, diff: false },
  use: { baseURL: 'http://localhost:4180/weight-app/', trace: 'retain-on-failure', serviceWorkers: 'allow', timezoneId: 'Etc/GMT-3', locale: 'en-GB' },
  webServer: { command: 'node scripts/serve.mjs', url: 'http://localhost:4180/weight-app/', reuseExistingServer: true, timeout: 20_000 },
  projects: [
    { name: 'chromium-iphone', use: { ...devices['Desktop Chrome'], ...iphone, ...chromium } },
    { name: 'chromium-desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 }, ...chromium }, grep: /@desktop/ },
    // WebKit = Safari engine. Runs in CI (GitHub Actions); the build sandbox cannot download it.
    ...(process.env.CI || process.env.WEBKIT ? [{ name: 'webkit-iphone', use: { ...devices['iPhone 15'] } }] : []),
  ],
});
