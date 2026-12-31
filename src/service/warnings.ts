import {
  levelForPercent,
  WARN_PERCENT,
  type CpuStats,
  type MemoryStats,
  type Unavailable,
  type Warning,
} from '../shared/stats.ts';

/** CPU or GPU must stay at or above `WARN_PERCENT` for this long. */
export const SUSTAINED_MS = 60_000;

/** Since when a load is high; `null` while it is not, or not known. */
export const highSince = (since: number | null, value: number | null, now: number): number | null =>
  value !== null && value >= WARN_PERCENT ? since ?? now : null;

const sustained = (since: number | null, now: number): boolean => since !== null && now - since >= SUSTAINED_MS;

export const evaluateWarnings = (input: {
  cpu: CpuStats | Unavailable;
  memory: MemoryStats | Unavailable;
  cpuHighSince: number | null;
  gpuHighSince: number | null;
  now: number;
}): Warning[] => {
  const warnings: Warning[] = [];
  if (input.cpu.status === 'ok' && sustained(input.cpuHighSince, input.now)) {
    warnings.push({ kind: 'cpu', level: 'warn' });
  }
  if (input.memory.status === 'ok' && input.memory.total > 0) {
    const level = levelForPercent((input.memory.used / input.memory.total) * 100);
    if (level) warnings.push({ kind: 'memory', level });
  }
  if (sustained(input.gpuHighSince, input.now)) {
    warnings.push({ kind: 'gpu', level: 'warn' });
  }
  return warnings;
};
