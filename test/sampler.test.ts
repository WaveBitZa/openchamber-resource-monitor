import { describe, expect, test } from 'bun:test';

import { createSampler, settle, type SamplerDeps } from '../src/service/sampler.ts';
import { evaluateWarnings, highSince, SUSTAINED_MS } from '../src/service/warnings.ts';
import {
  DETAILS_STOP_MS,
  historyShape,
  IDLE_STOP_MS,
  intervalFrom,
  RETRY_UNAVAILABLE_MS,
  SAMPLE_INTERVAL_MS,
  unavailable,
  type CpuStats,
  type Disk,
  type GpuStats,
  type MemoryStats,
  type Unavailable,
} from '../src/shared/stats.ts';

const cpuOk = (total: number): CpuStats => ({
  status: 'ok', total, perCore: [total], load: [1, 1, 1], cores: 1, limitCores: null, model: null, temperature: null,
});
const memoryOk = (used: number, total = 100): MemoryStats => ({ status: 'ok', used, total, swapUsed: null, swapTotal: null });
const gpuOk = (utilization: number | null): GpuStats => ({
  status: 'ok', devices: [{ name: 'GPU', utilization, memUsed: null, memTotal: null, temperature: null, power: null, powerLimit: null }],
});
const HISTORY_LENGTH = historyShape(SAMPLE_INTERVAL_MS).length;
const flush = async () => {
  for (let index = 0; index < 10; index++) await Promise.resolve();
};

/** Manual clock and timers; `advance` fires due timers in order. */
const harness = () => {
  let clock = 1_000_000;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 0;
  const calls = { cpu: 0, memory: 0, gpu: 0, disks: 0, gpuStop: 0, prime: 0, sensors: 0, programs: 0, helperStop: 0 };
  const values = {
    cpu: (): CpuStats | Unavailable => cpuOk(10),
    memory: (): MemoryStats | Unavailable => memoryOk(50),
    gpu: (): GpuStats | Unavailable => gpuOk(20),
    disks: (): Disk[] | Unavailable => [{ mount: '/', label: null, used: 10, total: 100 }],
  };
  const deps: SamplerDeps = {
    now: () => clock,
    wait: async () => undefined,
    schedule: (fn, ms) => {
      const id = nextId++;
      timers.push({ at: clock + ms, fn, id });
      return () => {
        timers = timers.filter((timer) => timer.id !== id);
      };
    },
    platform: 'linux',
    container: false,
    cpuMem: {
      prime: async () => { calls.prime += 1; },
      cpu: async () => { calls.cpu += 1; return values.cpu(); },
      memory: async () => { calls.memory += 1; return values.memory(); },
    },
    gpu: {
      read: async () => { calls.gpu += 1; return values.gpu(); },
      stop: () => { calls.gpuStop += 1; },
    },
    disks: async () => { calls.disks += 1; return values.disks(); },
    details: {
      sensors: async () => {
        calls.sensors += 1;
        return { speeds: new Map([['/', { read: 30, write: 12 }]]), cpuTemperature: 55 };
      },
      programs: async () => {
        calls.programs += 1;
        return { status: 'ok', byCpu: [], byMemory: [{ name: 'node', count: 1, cpu: null, memory: 5 }] };
      },
      reset: () => undefined,
    },
    stopHelpers: () => { calls.helperStop += 1; },
  };
  const advance = async (ms: number) => {
    const target = clock + ms;
    for (;;) {
      const due = timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((timer) => timer !== due);
      clock = due.at;
      due.fn();
      await flush();
    }
    clock = target;
  };
  return { deps, calls, values, advance, pending: () => timers.length };
};

describe('sampler', () => {
  test('first request primes, measures once and answers', async () => {
    const h = harness();
    const sampler = createSampler(h.deps);
    const stats = await sampler.stats();
    expect(h.calls.prime).toBe(1);
    expect(stats.cpu).toEqual(cpuOk(10));
    expect(stats.disks.status).toBe('ok');
    expect(stats.history.cpu).toEqual([10]);
    expect(sampler.running()).toBe(true);
  });

  test('ticks every interval, disks every 30 s, history capped', async () => {
    const h = harness();
    const sampler = createSampler(h.deps);
    await sampler.stats();
    for (let index = 0; index < HISTORY_LENGTH + 5; index++) {
      await h.advance(SAMPLE_INTERVAL_MS);
      if (index % 5 === 0) await sampler.stats(); // keep it from idling
    }
    const stats = await sampler.stats();
    expect(h.calls.cpu).toBe(HISTORY_LENGTH + 6);
    expect(stats.history.cpu.length).toBe(HISTORY_LENGTH);
    // 65 ticks × 2 s = 130 s → first read plus one every 30 s.
    expect(h.calls.disks).toBe(5);
  });

  test('a faster pace measures as often, and its chart still covers half a minute', async () => {
    const h = harness();
    const sampler = createSampler(h.deps);
    await sampler.stats(false, 50);
    const before = h.calls.cpu;
    for (let second = 0; second < 40; second++) {
      await h.advance(1_000);
      await sampler.stats(false, 50);
    }
    expect(h.calls.cpu - before).toBe(800);
    expect((await sampler.stats(false, 50)).history.cpu.length).toBe(150);

    // Back to calm: the charts start over, the measuring goes on.
    await sampler.stats(false, 2_000);
    const calm = h.calls.cpu;
    await h.advance(20_000);
    expect(h.calls.cpu - calm).toBe(10);
    expect((await sampler.stats(false, 2_000)).history.cpu.length).toBe(10);
  });

  test('details survive the slowest pace', async () => {
    const h = harness();
    const sampler = createSampler(h.deps);
    for (let index = 0; index < 4; index++) {
      await sampler.stats(true, 10_000);
      await h.advance(10_000);
    }
    expect((await sampler.stats(true, 10_000)).programs?.status).toBe('ok');
  });

  test('the pace from the setting is kept within bounds', () => {
    expect([null, '', 'fast', '50', '1', '500', '99999'].map(intervalFrom)).toEqual([2000, 2000, 2000, 50, 50, 500, 10_000]);
    expect(historyShape(2_000)).toEqual({ every: 2_000, length: 60 });
    expect(historyShape(50)).toEqual({ every: 200, length: 150 });
    expect(historyShape(500)).toEqual({ every: 500, length: 60 });
  });

  test('stops after 30 s without a request and drops the history', async () => {
    const h = harness();
    const sampler = createSampler(h.deps);
    await sampler.stats();
    await h.advance(IDLE_STOP_MS + SAMPLE_INTERVAL_MS);
    expect(sampler.running()).toBe(false);
    expect(h.calls.gpuStop).toBe(1);
    expect(h.calls.helperStop).toBe(1);
    expect(h.pending()).toBe(0);
    const again = await sampler.stats();
    expect(h.calls.prime).toBe(2);
    expect(again.history.cpu).toEqual([10]);
  });

  test('keeps the last good value through two failures, reports the third', async () => {
    const h = harness();
    const sampler = createSampler(h.deps);
    await sampler.stats();
    h.values.memory = () => unavailable('failed');
    await h.advance(SAMPLE_INTERVAL_MS);
    await h.advance(SAMPLE_INTERVAL_MS);
    expect((await sampler.stats()).memory).toEqual(memoryOk(50));
    await h.advance(SAMPLE_INTERVAL_MS);
    expect((await sampler.stats()).memory).toEqual(unavailable('failed'));
  });

  test('an unavailable source is asked again only after a minute', async () => {
    const h = harness();
    h.values.gpu = () => unavailable('tool-missing', 'nvidia-smi');
    const sampler = createSampler(h.deps);
    const first = await sampler.stats();
    expect(first.gpus).toEqual(unavailable('tool-missing', 'nvidia-smi'));
    expect(first.history.gpu).toEqual([null]);
    for (let elapsed = 0; elapsed < RETRY_UNAVAILABLE_MS - SAMPLE_INTERVAL_MS; elapsed += SAMPLE_INTERVAL_MS) {
      await h.advance(SAMPLE_INTERVAL_MS);
      await sampler.stats();
    }
    expect(h.calls.gpu).toBe(1);
    h.values.gpu = () => gpuOk(5);
    await h.advance(SAMPLE_INTERVAL_MS);
    expect(h.calls.gpu).toBe(2);
    expect((await sampler.stats()).gpus).toEqual(gpuOk(5));
  });

  test('details are only measured while somebody asks for them', async () => {
    const h = harness();
    const sampler = createSampler(h.deps);
    const plain = await sampler.stats();
    await h.advance(SAMPLE_INTERVAL_MS * 3);
    expect(h.calls.programs + h.calls.sensors).toBe(0);
    expect(plain.programs).toBeNull();
    expect(plain.diskSpeeds).toEqual({});

    await sampler.stats(true);
    await h.advance(SAMPLE_INTERVAL_MS);
    await h.advance(SAMPLE_INTERVAL_MS);
    const detailed = await sampler.stats(true);
    expect(detailed.programs?.status).toBe('ok');
    expect(detailed.diskSpeeds).toEqual({ '/': { read: 30, write: 12 } });
    expect(detailed.cpu.status === 'ok' && detailed.cpu.temperature).toBe(55);
    expect(detailed.history.disk.at(-1)).toBe(42);

    // Only the small section keeps asking now: details end, the rest goes on.
    await h.advance(DETAILS_STOP_MS);
    const before = { ...h.calls };
    await sampler.stats();
    await h.advance(SAMPLE_INTERVAL_MS * 4);
    const after = await sampler.stats();
    expect(h.calls.programs).toBe(before.programs);
    expect(h.calls.sensors).toBe(before.sensors);
    expect(h.calls.cpu).toBeGreaterThan(before.cpu);
    expect(after.programs).toBeNull();
    expect(after.diskSpeeds).toEqual({});
  });

  test('programs are listed every other tick, a hanging list holds nothing up', async () => {
    const h = harness();
    const sampler = createSampler(h.deps);
    await sampler.stats(true);
    for (let index = 0; index < 8; index++) {
      await h.advance(SAMPLE_INTERVAL_MS);
      await sampler.stats(true);
    }
    expect(h.calls.programs).toBeLessThanOrEqual(6);
    h.deps.details.programs = () => new Promise(() => undefined);
    const cpuBefore = h.calls.cpu;
    await h.advance(SAMPLE_INTERVAL_MS * 2);
    await sampler.stats(true);
    await h.advance(SAMPLE_INTERVAL_MS * 2);
    expect(h.calls.cpu).toBe(cpuBefore + 4);
  });

  test('a throwing collector counts as a failure, not a dead sampler', async () => {
    const h = harness();
    h.values.cpu = () => { throw new Error('boom'); };
    const sampler = createSampler(h.deps);
    const stats = await sampler.stats();
    expect(stats.cpu).toEqual(unavailable('failed'));
    expect(stats.memory.status).toBe('ok');
  });

  test('settle keeps lastGood only for transient failures', () => {
    const source = { value: unavailable('failed'), lastGood: null, failures: 0, retryAt: 0 } as {
      value: MemoryStats | Unavailable; lastGood: MemoryStats | null; failures: number; retryAt: number;
    };
    settle(source, memoryOk(1), 0);
    settle(source, unavailable('no-device'), 5);
    expect(source.value).toEqual(unavailable('no-device'));
    expect(source.retryAt).toBe(5 + RETRY_UNAVAILABLE_MS);
  });
});

describe('warnings', () => {
  test('CPU needs a full minute at or above 90 %', () => {
    const start = highSince(null, 95, 1_000);
    expect(start).toBe(1_000);
    expect(highSince(start, 90, 5_000)).toBe(1_000);
    expect(highSince(start, 89, 5_000)).toBeNull();
    expect(highSince(start, null, 5_000)).toBeNull();
    const after = (ms: number) => evaluateWarnings({ cpu: cpuOk(95), memory: memoryOk(1), cpuHighSince: 1_000, gpuHighSince: null, now: 1_000 + ms });
    expect(after(SUSTAINED_MS - 1)).toEqual([]);
    expect(after(SUSTAINED_MS)).toEqual([{ kind: 'cpu', level: 'warn' }]);
  });

  test('memory warns at 90 %, critical at 95 %', () => {
    const warnings = evaluateWarnings({
      cpu: cpuOk(100),
      memory: memoryOk(91),
      cpuHighSince: 0,
      gpuHighSince: 1,
      now: SUSTAINED_MS,
    });
    expect(warnings).toEqual([
      { kind: 'cpu', level: 'warn' },
      { kind: 'memory', level: 'warn' },
    ]);
    expect(evaluateWarnings({ cpu: cpuOk(1), memory: memoryOk(96), cpuHighSince: null, gpuHighSince: null, now: 0 }))
      .toEqual([{ kind: 'memory', level: 'critical' }]);
  });
});
