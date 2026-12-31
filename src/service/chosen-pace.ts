// One service measures for every window and device that has OpenChamber open,
// and a window that was open already does not hear of a changed setting. So the
// service reads the setting itself, and no window can hold the others back.
import { INTERVAL_SETTING, intervalFrom } from '../shared/stats.ts';

const CHECK_MS = 2_000;
const TIMEOUT_MS = 500;

/** The saved pace, or `null` where OpenChamber cannot tell (before about 2.7.3). */
export const readSavedPace = async (env: NodeJS.ProcessEnv): Promise<number | null> => {
  const base = env.OPENCHAMBER_HOST_CALLBACK_URL;
  if (!base) return null;
  try {
    const response = await fetch(`${base.replace(/\/+$/, '')}/service/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENCHAMBER_SERVICE_TOKEN ?? ''}` },
      body: JSON.stringify({ method: 'settings.read', input: {} }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    let value = body;
    for (const key of ['result', 'settings', INTERVAL_SETTING]) {
      if (typeof value !== 'object' || value === null) return null;
      value = Reflect.get(value, key);
    }
    return typeof value === 'string' ? intervalFrom(value) : null;
  } catch {
    return null;
  }
};

/** Answers the pace to measure at, given what this window asked for. */
export const createChosenPace = (readSaved: () => Promise<number | null>, now: () => number): ((asked: number) => Promise<number>) => {
  /** Every pace asked for lately, and when. */
  const asking = new Map<number, number>();
  let saved: number | null = null;
  let checkedAt = -Infinity;
  let checking: Promise<void> | null = null;

  return async (asked) => {
    const at = now();
    // A pace nobody asked for before means that the user just changed it.
    const isNew = !asking.has(asked);
    asking.set(asked, at);
    for (const [pace, last] of asking) if (at - last > 2 * pace + 1_000) asking.delete(pace);
    if (isNew || at - checkedAt >= CHECK_MS) {
      checkedAt = at;
      checking ??= readSaved().then((value) => { saved = value ?? saved; }).finally(() => { checking = null; });
    }
    if (checking) await checking;
    return saved ?? Math.min(...asking.keys());
  };
};
