/** Runs async tasks strictly one after another, in submission order. */
export class Serial {
  constructor() { this.tail = Promise.resolve(); this.pending = 0; }
  run(fn) {
    this.pending += 1;
    const next = this.tail.then(fn, fn).finally(() => { this.pending -= 1; });
    // Never let one failure poison the chain.
    this.tail = next.catch(() => {});
    return next;
  }
  idle() { return this.tail; }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function newId(prefix = '') {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 10);
  return prefix ? `${prefix}_${t}${r}` : `${t}${r}`;
}
