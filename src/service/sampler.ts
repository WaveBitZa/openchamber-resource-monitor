import {
  busiestGpu,
  DETAILS_STOP_MS,
  DISK_INTERVAL_MS,
  FAILURES_BEFORE_UNAVAILABLE,
  historyShape,
  IDLE_STOP_MS,
  memoryPercent,
  programsInterval,
  RETRY_UNAVAILABLE_MS,
  SAMPLE_INTERVAL_MS,
  unavailable,
  type CpuStats,
  type Disk,
  type DiskSpeed,
  type DiskStats,
  type GpuStats,
  type MemoryStats,
  type Platform,
  type ProgramStats,
  type Stats,
  type Unavailable,
} from '../shared/stats.ts';
import type { CpuMemCollector } from './collectors/cpu-mem.ts';
import type { DetailsCollector } from './collectors/details.ts';
import type { GpuCollector } from './collectors/gpu.ts';
import { evaluateWarnings, highSince } from './warnings.ts';

/** Delay between the CPU baseline and the first reading, so the first answer has real numbers. */
export const PRIME_MS = 500;
/** Between two readings, however long the first one took. */
const SHORTEST_PAUSE_MS = 10;

export type SamplerDeps = {
  now: () => number;
  wait: (ms: number) => Promise<void>;
  /** Runs `fn` after `ms`; returns a cancel function. */
  schedule: (fn: () => void, ms: number) => () => void;
  platform: Platform;
  container: boolean;
  cpuMem: CpuMemCollector;
  gpu: GpuCollector;
  disks: () => Promise<Disk[] | Unavailable>;
  details: DetailsCollector;
  /** Ends long-lived helpers; the next question starts them again. */
  stopHelpers: () => void;
};

type Source<T> = { value: T | Unavailable; lastGood: T | null; failures: number; retryAt: number };

const freshSource = <T>(): Source<T> => ({ value: unavailable('failed'), lastGood: null, failures: 0, retryAt: 0 });

/**
 * One reading folded into a source. A transient failure keeps the last good
 * value; the third in a row reports the source unavailable. Anything
 * unavailable is asked again only after `RETRY_UNAVAILABLE_MS`.
 */
export const settle = <T extends { status: 'ok' }>(source: Source<T>, result: T | Unavailable, now: number): void => {
  if (result.status === 'ok') {
    source.value = result;
    source.lastGood = result;
    source.failures = 0;
    source.retryAt = 0;
    return;
  }
  if (result.reason === 'failed') {
    source.failures += 1;
    if (source.failures < FAILURES_BEFORE_UNAVAILABLE) {
      source.value = source.lastGood ?? result;
      return;
    }
  }
  source.value = result;
  source.lastGood = null;
  source.retryAt = now + RETRY_UNAVAILABLE_MS;
};

/** A collector that throws counts as one failed reading, never as a dead sampler. */
const safely = async <T>(read: () => Promise<T | Unavailable>): Promise<T | Unavailable> => {
  try {
    return await read();
  } catch {
    return unavailable('failed');
  }
};

const due = (source: Source<{ status: 'ok' }>, now: number): boolean => source.retryAt <= now;

export type Sampler = {
  /**
   * Current snapshot. The first call starts sampling and waits for its first
   * reading. `details` keeps programs, disk speeds and the processor's
   * temperature measured as well, for as long as somebody asks for them.
   * `intervalMs` is the pace from now on.
   */
  stats: (details?: boolean, intervalMs?: number) => Promise<Stats>;
  stop: () => void;
  running: () => boolean;
};

export const createSampler = (deps: SamplerDeps): Sampler => {
  let generation = 0;
  let active = false;
  let lastRequest = 0;
  let interval = SAMPLE_INTERVAL_MS;
  let cancelTimer: (() => void) | null = null;
  let first: Promise<void> | null = null;
  let snapshot: Stats | null = null;
  let cpu = freshSource<CpuStats>();
  let memory = freshSource<MemoryStats>();
  let gpu = freshSource<GpuStats>();
  let disks = freshSource<DiskStats>();
  let disksDueAt = 0;
  let cpuHistory: (number | null)[] = [];
  let memoryHistory: (number | null)[] = [];
  let gpuHistory: (number | null)[] = [];
  let diskHistory: (number | null)[] = [];
  let pointDueAt = 0;
  let cpuHighSince: number | null = null;
  let gpuHighSince: number | null = null;
  let detailsUntil = 0;
  let programs = freshSource<ProgramStats>();
  let programsRead = false;
  let programsDueAt = 0;
  let programsBusy = false;
  let speeds = new Map<string, DiskSpeed>();
  let temperature: number | null = null;
  let sensorsBusy = false;

  const clearDetails = () => {
    programs = freshSource();
    programsRead = false;
    programsDueAt = 0;
    speeds = new Map();
    temperature = null;
    deps.details.reset();
  };

  const reset = () => {
    cpu = freshSource();
    memory = freshSource();
    gpu = freshSource();
    disks = freshSource();
    disksDueAt = 0;
    cpuHistory = [];
    memoryHistory = [];
    gpuHistory = [];
    diskHistory = [];
    pointDueAt = 0;
    cpuHighSince = null;
    gpuHighSince = null;
    detailsUntil = 0;
    clearDetails();
    snapshot = null;
  };

  const stop = () => {
    generation += 1;
    active = false;
    first = null;
    cancelTimer?.();
    cancelTimer = null;
    deps.gpu.stop();
    deps.stopHelpers();
    reset();
  };

  /**
   * Details run beside the tick and never hold it up: the first list of
   * processes takes Windows a few seconds, and the rest should show meanwhile.
   */
  const readDetails = (current: number, now: number) => {
    if (now >= detailsUntil) {
      if (programsRead || speeds.size > 0 || temperature !== null) clearDetails();
      return;
    }
    if (!sensorsBusy) {
      sensorsBusy = true;
      void deps.details.sensors().then((reading) => {
        if (current !== generation) return;
        speeds = reading.speeds;
        temperature = reading.cpuTemperature;
      }, () => undefined).finally(() => { sensorsBusy = false; });
    }
    if (!programsBusy && now >= programsDueAt && due(programs, now)) {
      programsBusy = true;
      // A load needs two readings; the second follows on the next tick.
      programsDueAt = programsRead ? now + programsInterval(interval) : now;
      void safely(() => deps.details.programs(cpu.value.status === 'ok' ? cpu.value.limitCores : null)).then((result) => {
        if (current !== generation) return;
        settle(programs, result, deps.now());
        programsRead = true;
      }).finally(() => { programsBusy = false; });
    }
  };

  const tick = async (current: number) => {
    const now = deps.now();
    readDetails(current, now);
    const readDisks = due(disks, now) && now >= disksDueAt;
    const [cpuResult, memoryResult, gpuResult, diskResult] = await Promise.all([
      due(cpu, now) ? safely(deps.cpuMem.cpu) : null,
      due(memory, now) ? safely(deps.cpuMem.memory) : null,
      due(gpu, now) ? safely(() => deps.gpu.read(interval)) : null,
      readDisks ? safely(deps.disks) : null,
    ]);
    if (current !== generation) return;
    const settledAt = deps.now();
    if (cpuResult) settle(cpu, cpuResult, settledAt);
    if (memoryResult) settle(memory, memoryResult, settledAt);
    if (gpuResult) settle(gpu, gpuResult, settledAt);
    if (diskResult) {
      settle(disks, Array.isArray(diskResult) ? { status: 'ok', items: diskResult, sampledAt: settledAt } : diskResult, settledAt);
      disksDueAt = settledAt + DISK_INTERVAL_MS;
    }

    const cpuNow = cpu.value.status === 'ok' ? cpu.value.total : null;
    const gpuNow = busiestGpu(gpu.value);
    cpuHighSince = highSince(cpuHighSince, cpuNow, settledAt);
    gpuHighSince = highSince(gpuHighSince, gpuNow, settledAt);
    if (settledAt >= pointDueAt) {
      const { every, length } = historyShape(interval);
      // On the beat, so that a timer that comes a little late doesn't thin the chart out.
      pointDueAt = Math.max(pointDueAt + every, settledAt + every / 2);
      const add = (history: (number | null)[], value: number | null) => [...history, value].slice(-length);
      cpuHistory = add(cpuHistory, cpuNow);
      memoryHistory = add(memoryHistory, memoryPercent(memory.value));
      gpuHistory = add(gpuHistory, gpuNow);
      diskHistory = add(diskHistory, speeds.size > 0
        ? [...speeds.values()].reduce((sum, speed) => sum + speed.read + speed.write, 0)
        : null);
    }
    snapshot = {
      sampledAt: settledAt,
      environment: { platform: deps.platform, container: deps.container },
      cpu: cpu.value.status === 'ok' ? { ...cpu.value, temperature } : cpu.value,
      memory: memory.value,
      gpus: gpu.value,
      disks: disks.value,
      diskSpeeds: Object.fromEntries(speeds),
      programs: programsRead ? programs.value : null,
      history: { cpu: cpuHistory, memory: memoryHistory, gpu: gpuHistory, disk: diskHistory },
      warnings: evaluateWarnings({
        cpu: cpu.value,
        memory: memory.value,
        cpuHighSince,
        gpuHighSince,
        now: settledAt,
      }),
    };
  };

  /** `beatAt`: when this reading is due. Counting from beat to beat evens out timers that fire late, as they do on Windows. */
  const loop = (current: number, beatAt = deps.now() + interval) => {
    cancelTimer = deps.schedule(() => {
      cancelTimer = null;
      if (current !== generation) return;
      // Nobody asked for a while: stop measuring and drop the history.
      if (deps.now() - lastRequest >= IDLE_STOP_MS) {
        stop();
        return;
      }
      void tick(current).finally(() => {
        // A slow reading always leaves a breather, and is never caught up on.
        if (current === generation) loop(current, Math.max(beatAt + interval, deps.now() + SHORTEST_PAUSE_MS));
      });
    }, beatAt - deps.now());
  };

  const changePace = (ms: number) => {
    if (ms === interval) return;
    interval = ms;
    // The charts start over: old points stand for another length of time.
    cpuHistory = [];
    memoryHistory = [];
    gpuHistory = [];
    diskHistory = [];
    pointDueAt = 0;
    if (!cancelTimer) return;
    cancelTimer();
    loop(generation);
  };

  const start = (): Promise<void> => {
    active = true;
    const current = generation;
    return (async () => {
      await deps.cpuMem.prime().catch(() => undefined);
      await deps.wait(PRIME_MS);
      if (current !== generation) return;
      await tick(current);
      if (current === generation) loop(current);
    })();
  };

  return {
    stats: async (details = false, intervalMs = SAMPLE_INTERVAL_MS) => {
      lastRequest = deps.now();
      changePace(intervalMs);
      if (details) detailsUntil = lastRequest + Math.max(DETAILS_STOP_MS, 3 * interval);
      if (!active) first = start();
      if (first) await first;
      if (!snapshot) throw new Error('Sampling stopped before the first reading.');
      return snapshot;
    },
    stop,
    running: () => active,
  };
};
