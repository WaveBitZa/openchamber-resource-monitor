import { readdir } from 'node:fs/promises';

import { COSTLY_INTERVAL_MS, SAMPLE_INTERVAL_MS, unavailable, type GpuDevice, type GpuStats, type Platform, type Unavailable } from '../../shared/stats.ts';
import { readText, run, stream } from './exec.ts';
import { createBaseline, unhurried } from './pace.ts';
import { NVIDIA_QUERY, parseAmdCards, parseIoreg, parseNvidiaSmi, type AmdCard } from './parse-gpu.ts';
import { parseAfterburner, parseHelperGpu, windowsGpus, withAfterburner, type GpuSample } from './parse-windows.ts';
import { AFTERBURNER_INTERVAL_MS, NVIDIA_SMI_WIN32, nvidiaEnv, type Helper } from './windows.ts';

const NVIDIA_ARGS = [`--query-gpu=${NVIDIA_QUERY}`, '--format=csv,noheader,nounits'];

export type GpuCollector = {
  /** `intervalMs`: the pace, which decides the cheapest way to ask. */
  read: (intervalMs?: number) => Promise<GpuStats | Unavailable>;
  /** Forgets what was learnt about this machine; the next `read` looks again. */
  stop: () => void;
};

const found = (devices: GpuDevice[]): GpuStats | Unavailable =>
  devices.length > 0 ? { status: 'ok', devices } : unavailable('no-device');

type NvidiaResult = { devices: GpuDevice[] } | { missing: boolean };

const readNvidia = async (commands: string[], env?: NodeJS.ProcessEnv): Promise<NvidiaResult> => {
  const result = await run(commands, NVIDIA_ARGS, undefined, env);
  if (!result.ok) return { missing: result.missing };
  return { devices: parseNvidiaSmi(result.stdout) };
};

/** Past this pace starting nvidia-smi for every reading costs more than letting it run. */
const STREAM_BELOW_MS = 1_000;
/** The driver itself has nothing newer more often than this. */
const FASTEST_STREAM_MS = 100;
const STALE_MS = 3_000;
/** A driver whose nvidia-smi does not keep printing is not started over and over. */
const RESTART_MS = 30_000;

export type NvidiaReader = { read: (intervalMs: number) => Promise<NvidiaResult>; stop: () => void };

/** One nvidia-smi per reading at a calm pace, one that keeps printing at a fast one. */
const createNvidiaReader = (commands: string[], env?: NodeJS.ProcessEnv): NvidiaReader => {
  const now = () => performance.now();
  const once = unhurried(() => readNvidia(commands, env), COSTLY_INTERVAL_MS, now);
  let running: { every: number; startedAt: number; feed: ReturnType<typeof stream> } | null = null;
  const latest = new Map<string, { devices: GpuDevice[]; at: number }>();

  const stop = () => {
    running?.feed.stop();
    running = null;
    latest.clear();
  };

  return {
    read: async (intervalMs) => {
      if (intervalMs >= STREAM_BELOW_MS) {
        stop();
        return once();
      }
      const every = Math.max(FASTEST_STREAM_MS, intervalMs);
      if (running && running.every !== every) stop();
      const fresh = [...latest].filter(([, card]) => now() - card.at < STALE_MS).sort(([left], [right]) => Number(left) - Number(right));
      if (fresh.length > 0) return { devices: fresh.flatMap(([, card]) => card.devices) };
      // Not printing yet, or no longer: a single reading says whether there is a card at all.
      const single = await once();
      if ('devices' in single && single.devices.length > 0 && (!running || (running.feed.ended() && now() - running.startedAt >= RESTART_MS))) {
        const args = [`--query-gpu=index,${NVIDIA_QUERY}`, '--format=csv,noheader,nounits', '-lms', String(every)];
        running = {
          every,
          startedAt: now(),
          feed: stream(commands, args, (line) => {
            const comma = line.indexOf(',');
            const devices = parseNvidiaSmi(line.slice(comma + 1));
            if (comma > 0 && devices.length > 0) latest.set(line.slice(0, comma).trim(), { devices, at: now() });
          }, env),
        };
      }
      return single;
    },
    stop,
  };
};

const readAmdCards = async (): Promise<AmdCard[]> => {
  const entries = await readdir('/sys/class/drm').catch(() => [] as string[]);
  const cards = entries.filter((name) => /^card\d+$/.test(name));
  return Promise.all(cards.map(async (card) => {
    const base = `/sys/class/drm/${card}/device`;
    const [monitor] = await readdir(`${base}/hwmon`).catch(() => [] as string[]);
    const sensors = monitor ? `${base}/hwmon/${monitor}` : null;
    const [vendor, busy, vramUsed, vramTotal, temperature, power] = await Promise.all([
      readText(`${base}/vendor`),
      readText(`${base}/gpu_busy_percent`),
      readText(`${base}/mem_info_vram_used`),
      readText(`${base}/mem_info_vram_total`),
      sensors ? readText(`${sensors}/temp1_input`) : null,
      sensors ? readText(`${sensors}/power1_average`) : null,
    ]);
    return { card, vendor, busy, vramUsed, vramTotal, temperature, power };
  }));
};

export const createGpuCollector = (platform: Platform, helper: Helper | null): GpuCollector => {
  if (platform === 'darwin') {
    const ioreg = unhurried(
      () => run(['/usr/sbin/ioreg', 'ioreg'], ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator']),
      COSTLY_INTERVAL_MS,
      () => performance.now(),
    );
    return {
      read: async () => {
        const result = await ioreg();
        if (!result.ok) return unavailable(result.missing ? 'tool-missing' : 'failed', 'ioreg');
        return found(parseIoreg(result.stdout));
      },
      stop: () => undefined,
    };
  }

  if (platform === 'linux') {
    const reader = createNvidiaReader(['nvidia-smi', '/usr/bin/nvidia-smi']);
    return {
      read: async (intervalMs = SAMPLE_INTERVAL_MS) => {
        const nvidia = await reader.read(intervalMs);
        if ('devices' in nvidia && nvidia.devices.length > 0) return { status: 'ok', devices: nvidia.devices };
        const amd = parseAmdCards(await readAmdCards());
        if (amd.length > 0) return { status: 'ok', devices: amd };
        // nvidia-smi exists but failed (driver mismatch, no device): say so rather than "no GPU".
        if ('missing' in nvidia && !nvidia.missing) return unavailable('failed', 'nvidia-smi');
        return unavailable('no-device');
      },
      stop: reader.stop,
    };
  }

  if (platform === 'win32' && helper) {
    const reader = createNvidiaReader(NVIDIA_SMI_WIN32, nvidiaEnv());
    const baseline = createBaseline<GpuSample>();
    const afterburnerText = unhurried(() => helper.ask('afterburner'), AFTERBURNER_INTERVAL_MS, () => performance.now());
    let useNvidia = true;
    let nvidiaWorks = false;
    return {
      read: async (intervalMs = SAMPLE_INTERVAL_MS) => {
        if (useNvidia) {
          const nvidia = await reader.read(intervalMs);
          if ('devices' in nvidia && nvidia.devices.length > 0) {
            nvidiaWorks = true;
            return { status: 'ok', devices: nvidia.devices };
          }
          // One slow or failed answer from a working driver is no reason to switch sources.
          if (nvidiaWorks) return unavailable('failed', 'nvidia-smi');
          // Without an NVIDIA driver, stop asking until the sampler restarts.
          if ('missing' in nvidia && nvidia.missing) useNvidia = false;
        }
        const [counters, afterburner] = await Promise.all([helper.ask('gpu'), afterburnerText()]);
        const sample = counters === null ? null : parseHelperGpu(counters);
        if (!sample) return helper.missing() ? unavailable('tool-missing', 'powershell') : unavailable('failed');
        const devices = windowsGpus(baseline.compare(sample, performance.now()), sample);
        return found(withAfterburner(devices, parseAfterburner(afterburner ?? '', Date.now())));
      },
      stop: () => {
        useNvidia = true;
        nvidiaWorks = false;
        reader.stop();
        baseline.reset();
      },
    };
  }

  return { read: async () => unavailable('unsupported'), stop: () => undefined };
};
