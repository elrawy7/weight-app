/**
 * R-06: a tap comes first. While a user action is being saved – and for a short moment after, while the screen
 * re-reads what changed – long background reads (years of history, records rebuild) pause between their short
 * steps. Chromium serves one database's requests in order, so without this a ✓ waits behind history reads.
 */
let active = 0;
let waiters: (() => void)[] = [];

/** Mark `p` (a save the user is waiting for) as foreground work; background reads yield until `settleMs` after it. */
export function foreground<T>(p: Promise<T>, settleMs = 200): Promise<T> {
  active++;
  const end = () => {
    setTimeout(() => {
      active--;
      if (!active) { const w = waiters; waiters = []; for (const f of w) f(); }
    }, settleMs);
  };
  p.then(end, end);
  return p;
}

/** Awaited by background readers between their steps: resolves at once, or when no foreground work is pending. */
export function backgroundTurn(): Promise<void> {
  return active ? new Promise<void>((r) => waiters.push(r)) : Promise.resolve();
}
