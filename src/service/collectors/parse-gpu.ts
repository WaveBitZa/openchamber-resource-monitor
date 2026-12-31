// Pure GPU parsers. A value a source does not report stays `null`.

import type { GpuDevice } from '../../shared/stats.ts';
import { microWatts, milliDegrees } from './parse-hwmon.ts';

const MIB = 1024 * 1024;
const NO_SENSORS = { temperature: null, power: null, powerLimit: null };

const percent = (value: number | null): number | null =>
  value === null || !Number.isFinite(value) ? null : Math.min(100, Math.max(0, value));

const numberOrNull = (text: string | undefined): number | null => {
  if (text === undefined) return null;
  const value = Number(text.trim());
  return text.trim() !== '' && Number.isFinite(value) ? value : null;
};

/**
 * macOS `ioreg -r -d 1 -w 0 -c IOAccelerator`. One `+-o` block per GPU.
 * Apple Silicon shares memory with the CPU, so there is no total; "In use
 * system memory" is what the GPU holds right now.
 */
export const parseIoreg = (text: string): GpuDevice[] => {
  const devices: GpuDevice[] = [];
  for (const block of text.split(/^\+-o /m).slice(1)) {
    const stats = /"PerformanceStatistics" = \{([^}]*)\}/.exec(block)?.[1];
    if (stats === undefined) continue;
    const read = (key: string): number | null => {
      const match = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\%]/g, '\\$&')}"=(\\d+)`).exec(stats);
      return match?.[1] ? Number(match[1]) : null;
    };
    const model = /"model" = (?:"([^"]+)"|<"([^"]+)">)/.exec(block);
    const className = /^(\S+)/.exec(block)?.[1] ?? 'GPU';
    devices.push({
      name: model?.[1] ?? model?.[2] ?? className,
      utilization: percent(read('Device Utilization %') ?? read('GPU Activity(%)')),
      memUsed: read('In use system memory') ?? read('vramUsedBytes'),
      memTotal: null,
      ...NO_SENSORS,
    });
  }
  return devices;
};

export const NVIDIA_QUERY = 'name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit';

/** `nvidia-smi --query-gpu=<NVIDIA_QUERY> --format=csv,noheader,nounits` (MiB, °C, W). */
export const parseNvidiaSmi = (text: string): GpuDevice[] => {
  const devices: GpuDevice[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(',').map((part) => part.trim());
    // The name may itself contain commas; the six numbers are always last.
    if (parts.length < 7) continue;
    const powerLimit = numberOrNull(parts.pop());
    const power = numberOrNull(parts.pop());
    const temperature = numberOrNull(parts.pop());
    const total = numberOrNull(parts.pop());
    const used = numberOrNull(parts.pop());
    const utilization = numberOrNull(parts.pop());
    devices.push({
      name: parts.join(', ') || 'NVIDIA GPU',
      utilization: percent(utilization),
      memUsed: used === null ? null : used * MIB,
      memTotal: total === null ? null : total * MIB,
      temperature,
      power,
      powerLimit,
    });
  }
  return devices;
};

export type AmdCard = {
  card: string;
  vendor: string | null;
  busy: string | null;
  vramUsed: string | null;
  vramTotal: string | null;
  temperature: string | null;
  power: string | null;
};

/** AMD GPUs from `/sys/class/drm/cardN/device/*`; vendor `0x1002` is AMD. */
export const parseAmdCards = (cards: AmdCard[]): GpuDevice[] =>
  cards
    .filter((card) => card.vendor?.trim() === '0x1002' && card.busy !== null)
    .map((card) => ({
      name: `AMD GPU (${card.card})`,
      utilization: percent(numberOrNull(card.busy ?? undefined)),
      memUsed: numberOrNull(card.vramUsed ?? undefined),
      memTotal: numberOrNull(card.vramTotal ?? undefined),
      temperature: milliDegrees(card.temperature),
      power: microWatts(card.power),
      powerLimit: null,
    }));
