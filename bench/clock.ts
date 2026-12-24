/**
 * TEST ONLY. The benchmark stands in for waiting by moving its fake chain's
 * clock on. A payer started after that lives in the same later time, so its
 * own clock is moved on by as much: what it signs is then valid on that
 * chain. Never against a real chain, where it would sign the wrong times.
 *
 * `BENCH_CLOCK_AHEAD_S` is how far, in seconds. It is refused unless the
 * chain the payer reads (`RPC_URL`) is the fake one on this machine.
 */
export function moveClockAhead(): void {
  const aheadMs = Number(process.env.BENCH_CLOCK_AHEAD_S ?? 0) * 1000;
  if (aheadMs === 0) return;
  if (!Number.isFinite(aheadMs) || aheadMs < 0) throw new Error('BENCH_CLOCK_AHEAD_S must be a number of seconds, zero or more');
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(process.env.RPC_URL ?? '')) throw new Error("the payer's clock is moved only against the benchmark's fake chain on this machine");
  const Real = Date;
  globalThis.Date = new Proxy(Real, {
    construct: (target, given) => (given.length === 0 ? new target(target.now() + aheadMs) : Reflect.construct(target, given)),
    get: (target, name, receiver) => (name === 'now' ? () => target.now() + aheadMs : Reflect.get(target, name, receiver)),
  });
}

/**
 * TEST ONLY. The same, for a process that lives through the waits: a seller,
 * which is running when the fake chain's clock is moved on and goes on
 * running after. Everything in the process reads the moved clock, what it
 * writes down as much as what it compares, as on a machine where that time
 * had passed. Returns the way to move it on again: by how far the chain's
 * clock is ahead now, in seconds. It is never moved back.
 *
 * Refused unless `rpcUrl`, the chain the process reads, is the fake one on
 * this machine.
 */
export function clockThatMoves(rpcUrl: string, aheadSeconds = 0): (aheadSeconds: number) => void {
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(rpcUrl)) throw new Error("a seller's clock is moved only against the benchmark's fake chain on this machine");
  let aheadMs = 0;
  const move = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds * 1000 < aheadMs) throw new Error('the clock is moved on by a number of seconds, and never back');
    aheadMs = seconds * 1000;
  };
  move(aheadSeconds);
  const Real = Date;
  globalThis.Date = new Proxy(Real, {
    construct: (target, given) => (given.length === 0 ? new target(target.now() + aheadMs) : Reflect.construct(target, given)),
    get: (target, name, receiver) => (name === 'now' ? () => target.now() + aheadMs : Reflect.get(target, name, receiver)),
  });
  return move;
}
