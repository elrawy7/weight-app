# Test fixtures

`phase3-baseline-backup.zip` – a backup written by the **Phase 3 code (commit 5af66bf)** for the R-05 upgrade test.
Synthetic data only (no personal data): 10 Nov – bench 2 × 60 kg × 10, lat pulldown 2 × 40 kg × 10; 17 Nov – bench
80 kg × 0 (a failed attempt), lat pulldown 45 kg × 10 then replaced by a seated cable row; 24 Nov – bench 80 kg × 3.
Records were built by the Phase 3 rules (`recordsVersion` 1): they contain "3 reps at 80 kg (previous 0)" from the
failed attempt and nothing for the replaced pulldown.
Generated with a one-off Vitest script run in a checkout of 5af66bf (kept in the review package, `evidence/`).
