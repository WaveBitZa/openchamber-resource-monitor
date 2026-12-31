// Keeps fast updates cheap and steady: what is dear is asked less often, and
// what is counted is averaged over long enough to mean something.
import { AVERAGE_MS } from '../../shared/stats.ts';

/**
 * Asks at most every `everyMs`. In between, and while a new answer is on its
 * way, the previous one counts, so a slow source never holds up a fast tick.
 * At a pace where the previous answer would be old, the new one is awaited.
 * The margins keep a timer that fires a little early or late from skipping a turn.
 */
export const unhurried = <T>(read: () => Promise<T>, everyMs: number, now: () => number): (() => Promise<T>) => {
  let last: { value: T; at: number } | null = null;
  let busy: Promise<T> | null = null;
  return () => {
    const age = last ? now() - last.at : Infinity;
    if (last && age < 0.9 * everyMs) return Promise.resolve(last.value);
    const at = now();
    busy ??= read().then((value) => {
      last = { value, at };
      return value;
    }).finally(() => { busy = null; });
    if (!last || age >= 1.5 * everyMs) return busy;
    busy.catch(() => undefined);
    return Promise.resolve(last.value);
  };
};

/**
 * The reading to compare the newest one with: the latest that is at least
 * `AVERAGE_MS` old, or the oldest there is. At a slow pace that is simply the
 * previous one.
 */
export const createBaseline = <T>(averageMs = AVERAGE_MS): { compare: (value: T, at: number) => T | null; reset: () => void } => {
  let kept: { value: T; at: number }[] = [];
  return {
    compare: (value, at) => {
      while (kept[1] && at - kept[1].at >= averageMs) kept.shift();
      const before = kept[0]?.value ?? null;
      kept.push({ value, at });
      return before;
    },
    reset: () => { kept = []; },
  };
};
