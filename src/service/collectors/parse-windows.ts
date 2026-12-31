// Pure parsers for the answers of the Windows helper (`windows.ts`): rows
// separated by `|`, fields by `,`. Counters are raw and only mean something as
// the difference between two answers.

import type { Disk, GpuDevice } from '../../shared/stats.ts';
import type { ProcessSample } from './parse-programs.ts';
import type { IoSample } from './parse-io.ts';

const rows = (text: string): string[] => text.split('|').filter((row) => row !== '');

const numeric = (text: string | undefined): number | null => {
  if (text === undefined || text.trim() === '') return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
};

/** Takes the `time,<n>` row out of an answer. */
const timed = (text: string): { time: number; rows: string[] } | null => {
  const all = rows(text);
  const time = numeric(all.find((row) => row.startsWith('time,'))?.slice('time,'.length));
  return time === null || time <= 0 ? null : { time, rows: all.filter((row) => !row.startsWith('time,')) };
};

/** `C:,total,free,label`; the label comes last because it may hold a comma. */
export const parseHelperDisks = (text: string): Disk[] | null => {
  const disks: Disk[] = [];
  for (const row of rows(text)) {
    const match = /^([A-Z]:),(\d+),(\d+),(.*)$/i.exec(row);
    if (!match?.[1]) continue;
    const total = Number(match[2]);
    if (total <= 0) continue;
    disks.push({ mount: match[1].toUpperCase(), label: match[4]?.trim() || null, used: total - Number(match[3]), total });
  }
  return disks.length > 0 ? disks.sort((left, right) => left.mount.localeCompare(right.mount)) : null;
};

/** `c:,<bytes read>,<bytes written>` since the PC started; time in 100 ns. */
export const parseHelperIo = (text: string): IoSample | null => {
  const answer = timed(text);
  if (!answer) return null;
  const disks = new Map<string, { read: number; write: number }>();
  for (const row of answer.rows) {
    const [mount, read, write] = row.split(',');
    const bytesRead = numeric(read);
    const bytesWritten = numeric(write);
    if (mount && bytesRead !== null && bytesWritten !== null) disks.set(mount.toUpperCase(), { read: bytesRead, write: bytesWritten });
  }
  return { at: answer.time / 10_000, disks };
};

/** `pid,<processor time in 100 ns>,<private working set>,name#n`. */
export const parseHelperPrograms = (text: string): ProcessSample | null => {
  const answer = timed(text);
  if (!answer) return null;
  const processes: ProcessSample['processes'] = new Map();
  for (const row of answer.rows) {
    const match = /^(\d+),(\d+),(\d+),(.+)$/.exec(row);
    if (!match?.[4]) continue;
    const pid = Number(match[1]);
    // Pid 0 is `Idle` and the `_Total` row.
    if (pid === 0) continue;
    processes.set(pid, {
      name: match[4].replace(/#\d+$/, ''),
      cpuMs: Number(match[2]) / 10_000,
      memory: Number(match[3]),
    });
  }
  return processes.size > 0 ? { at: answer.time / 10_000, processes } : null;
};

const LUID = /luid_(0x[0-9a-f]+_0x[0-9a-f]+)/i;

export type GpuSample = { time: number; engines: Map<string, number>; memory: Map<string, number> };

export const parseHelperGpu = (text: string): GpuSample | null => {
  const answer = timed(text);
  if (!answer) return null;
  const engines = new Map<string, number>();
  const memory = new Map<string, number>();
  for (const row of answer.rows) {
    const parts = row.split(',');
    const value = numeric(parts.pop());
    const name = parts.pop();
    if (!name || value === null) continue;
    (parts[0] === 'memory' ? memory : engines).set(name.toLowerCase(), value);
  }
  return { time: answer.time, engines, memory };
};

/**
 * Load per adapter between two answers. Engines are per process; Task Manager's
 * figure is their sum per adapter, capped at 100. Only adapters with a 3D
 * engine count as GPUs. Windows does not report the memory total reliably.
 */
export const windowsGpus = (before: GpuSample | null, after: GpuSample): GpuDevice[] => {
  const elapsed = before ? after.time - before.time : 0;
  const adapters = new Map<string, { busy: number; memUsed: number | null }>();
  for (const [name, busy] of after.engines) {
    const luid = LUID.exec(name)?.[1];
    if (!luid) continue;
    const entry = adapters.get(luid) ?? { busy: 0, memUsed: null };
    // An engine that is new since the last answer has no baseline yet.
    const earlier = before?.engines.get(name);
    if (earlier !== undefined) entry.busy += Math.max(0, busy - earlier);
    adapters.set(luid, entry);
  }
  for (const [name, used] of after.memory) {
    const entry = adapters.get(LUID.exec(name)?.[1] ?? '');
    if (entry) entry.memUsed = (entry.memUsed ?? 0) + used;
  }
  const sorted = [...adapters.entries()].sort(([left], [right]) => left.localeCompare(right));
  return sorted.map(([, entry], index) => ({
    name: sorted.length === 1 ? 'GPU' : `GPU ${index + 1}`,
    utilization: elapsed > 0 ? Math.min(100, (entry.busy / elapsed) * 100) : null,
    memUsed: entry.memUsed,
    memTotal: null,
    temperature: null,
    power: null,
    powerLimit: null,
  }));
};

export type AfterburnerReading = { cpu: number | null; gpus: { temperature: number | null; power: number | null }[] };

const NOTHING: AfterburnerReading = { cpu: null, gpus: [] };
/** Afterburner refreshes every second or so; an older block belongs to one that hangs. */
const AFTERBURNER_STALE_S = 60;
const SOURCE_GPU_TEMPERATURE = 0x00;
const SOURCE_GPU_POWER = 0x61;
const SOURCE_CPU_TEMPERATURE = 0x80;
/** The row of the whole processor; the others are single cores. */
const WHOLE_CPU = 0xffff_ffff;

const degrees = (value: number): number | null => (value > 0 && value < 150 ? value : null);

/**
 * `source,index,value` rows of MSI Afterburner's shared memory. It fills in
 * huge numbers for sensors that do not answer; those stay `null`.
 */
export const parseAfterburner = (text: string, nowMs: number): AfterburnerReading => {
  const answer = timed(text);
  if (!answer || Math.abs(nowMs / 1000 - answer.time) > AFTERBURNER_STALE_S) return NOTHING;
  let whole: number | null = null;
  let hottest: number | null = null;
  const gpus: AfterburnerReading['gpus'] = [];
  for (const row of answer.rows) {
    const [source, index, value] = row.split(',').map(numeric);
    if (source === null || source === undefined || index === null || index === undefined || value === null || value === undefined) continue;
    if (source === SOURCE_CPU_TEMPERATURE) {
      const temperature = degrees(value);
      if (index === WHOLE_CPU) whole = temperature;
      else if (temperature !== null) hottest = Math.max(hottest ?? 0, temperature);
      continue;
    }
    if (index > 15) continue;
    const gpu = (gpus[index] ??= { temperature: null, power: null });
    if (source === SOURCE_GPU_TEMPERATURE) gpu.temperature = degrees(value);
    if (source === SOURCE_GPU_POWER) gpu.power = value > 0 && value < 2_000 ? value : null;
  }
  return { cpu: whole ?? hottest, gpus: Array.from(gpus, (gpu) => gpu ?? { temperature: null, power: null }) };
};

/**
 * Afterburner numbers its cards differently from Windows, so its readings are
 * only used when there is no doubt: one card there, one card in use here.
 */
export const withAfterburner = (devices: GpuDevice[], reading: AfterburnerReading): GpuDevice[] => {
  const [card] = reading.gpus;
  const candidates = devices.length === 1 ? devices : devices.filter((device) => (device.memUsed ?? 0) > 0);
  if (!card || reading.gpus.length !== 1 || candidates.length !== 1) return devices;
  return devices.map((device) => device !== candidates[0] ? device : {
    ...device,
    temperature: device.temperature ?? card.temperature,
    power: device.power ?? card.power,
  });
};
