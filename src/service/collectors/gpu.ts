import { readdir } from 'node:fs/promises';

import { unavailable, type GpuDevice, type GpuStats, type Platform, type Unavailable } from '../../shared/stats.ts';
import { readText, run } from './exec.ts';
import { NVIDIA_QUERY, parseAmdCards, parseIoreg, parseNvidiaSmi, type AmdCard } from './parse-gpu.ts';
import { parseAfterburner, parseHelperGpu, windowsGpus, withAfterburner, type GpuSample } from './parse-windows.ts';
import { NVIDIA_SMI_WIN32, nvidiaEnv, type Helper } from './windows.ts';

const NVIDIA_ARGS = [`--query-gpu=${NVIDIA_QUERY}`, '--format=csv,noheader,nounits'];

export type GpuCollector = {
  read: () => Promise<GpuStats | Unavailable>;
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
    return {
      read: async () => {
        const result = await run(['/usr/sbin/ioreg', 'ioreg'], ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator']);
        if (!result.ok) return unavailable(result.missing ? 'tool-missing' : 'failed', 'ioreg');
        return found(parseIoreg(result.stdout));
      },
      stop: () => undefined,
    };
  }

  if (platform === 'linux') {
    return {
      read: async () => {
        const nvidia = await readNvidia(['nvidia-smi', '/usr/bin/nvidia-smi']);
        if ('devices' in nvidia && nvidia.devices.length > 0) return { status: 'ok', devices: nvidia.devices };
        const amd = parseAmdCards(await readAmdCards());
        if (amd.length > 0) return { status: 'ok', devices: amd };
        // nvidia-smi exists but failed (driver mismatch, no device): say so rather than "no GPU".
        if ('missing' in nvidia && !nvidia.missing) return unavailable('failed', 'nvidia-smi');
        return unavailable('no-device');
      },
      stop: () => undefined,
    };
  }

  if (platform === 'win32' && helper) {
    let previous: GpuSample | null = null;
    let useNvidia = true;
    let nvidiaWorks = false;
    return {
      read: async () => {
        if (useNvidia) {
          const nvidia = await readNvidia(NVIDIA_SMI_WIN32, nvidiaEnv());
          if ('devices' in nvidia && nvidia.devices.length > 0) {
            nvidiaWorks = true;
            return { status: 'ok', devices: nvidia.devices };
          }
          // One slow or failed answer from a working driver is no reason to switch sources.
          if (nvidiaWorks) return unavailable('failed', 'nvidia-smi');
          // Without an NVIDIA driver, stop asking until the sampler restarts.
          if ('missing' in nvidia && nvidia.missing) useNvidia = false;
        }
        const [counters, afterburner] = await Promise.all([helper.ask('gpu'), helper.ask('afterburner')]);
        const sample = counters === null ? null : parseHelperGpu(counters);
        if (!sample) return helper.missing() ? unavailable('tool-missing', 'powershell') : unavailable('failed');
        const devices = windowsGpus(previous, sample);
        previous = sample;
        return found(withAfterburner(devices, parseAfterburner(afterburner ?? '', Date.now())));
      },
      stop: () => {
        useNvidia = true;
        nvidiaWorks = false;
        previous = null;
      },
    };
  }

  return { read: async () => unavailable('unsupported'), stop: () => undefined };
};
