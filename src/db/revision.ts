/**
 * P31-01: a data revision – a fingerprint of everything in the database, computed SYNCHRONOUSLY so it can be checked
 * inside an IndexedDB transaction (awaiting crypto.subtle there would let the transaction commit early).
 *
 * Not a security hash: it detects accidental change between two reads of the same database (another tab, a background
 * write). Two independent 53-bit lanes (cyrb53) over the JSON of every row, in primary-key order, plus row and
 * character counts. Blobs (photos) are represented by size and type.
 */
const blobAware = (_k: string, v: unknown) => (typeof Blob !== 'undefined' && v instanceof Blob ? { __blob: [v.size, v.type] } : v);

class Lane {
  private h1: number;
  private h2: number;
  constructor(seed: number) { this.h1 = 0xdeadbeef ^ seed; this.h2 = 0x41c6ce57 ^ seed; }
  push(s: string) {
    let { h1, h2 } = this;
    for (let i = 0; i < s.length; i++) {
      const ch = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    this.h1 = h1; this.h2 = h2;
  }
  digest(): string {
    let { h1, h2 } = this;
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
  }
}

/** Revision of a set of stores (rows as read from IndexedDB, in primary-key order). Store order is normalised. */
export function dataRevision(stores: Record<string, unknown[]>): string {
  const a = new Lane(0), b = new Lane(0x9e3779b9);
  let rows = 0, chars = 0;
  for (const name of Object.keys(stores).sort()) {
    const head = `\u0001${name}\u0002`;
    a.push(head); b.push(head);
    for (const r of stores[name] ?? []) {
      const s = JSON.stringify(r, blobAware) ?? 'null';
      a.push(s); b.push(s); a.push('\u0003'); b.push('\u0003');
      rows++; chars += s.length;
    }
  }
  return `r1-${a.digest()}${b.digest()}-${rows}-${chars}`;
}
