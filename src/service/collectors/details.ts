// What only shows while somebody looks at the panel: programs, disk speeds and
// the processor's temperature.
import { readdir, realpath } from 'node:fs/promises';
import os from 'node:os';

import { unavailable, type DiskSpeed, type Platform, type ProgramStats, type Unavailable } from '../../shared/stats.ts';
import { readText, run } from './exec.ts';
import { cpuTemperature, type HwmonSensor } from './parse-hwmon.ts';
import { diskSpeeds, parseDiskstats, type IoSample } from './parse-io.ts';
import { linuxDevices } from './parse-disks.ts';
import { busiestPrograms, parseProcStat, parsePs, processLoads, type ProcessSample } from './parse-programs.ts';
import { parseAfterburner, parseHelperIo, parseHelperPrograms } from './parse-windows.ts';
import { readDf } from './disks.ts';
import { createBaseline, unhurried } from './pace.ts';
import { AFTERBURNER_INTERVAL_MS, type Helper } from './windows.ts';

export type Sensors = { speeds: Map<string, DiskSpeed>; cpuTemperature: number | null };

export type DetailsCollector = {
  sensors: () => Promise<Sensors>;
  /** `limitCores`: what a container may use, so that its programs add up to 100. */
  programs: (limitCores: number | null) => Promise<ProgramStats | Unavailable>;
  /** Drops the baselines; the next readings start over. */
  reset: () => void;
};

const readHwmon = async (): Promise<HwmonSensor[]> => {
  const base = '/sys/class/hwmon';
  const chips = await readdir(base).catch(() => [] as string[]);
  const sensors = await Promise.all(chips.map(async (entry) => {
    const chip = await readText(`${base}/${entry}/name`);
    if (!chip) return [];
    const inputs = (await readdir(`${base}/${entry}`).catch(() => [] as string[])).filter((name) => /^temp\d+_input$/.test(name));
    return Promise.all(inputs.map(async (input) => ({
      chip,
      label: await readText(`${base}/${entry}/${input.replace('_input', '_label')}`),
      value: await readText(`${base}/${entry}/${input}`),
    })));
  }));
  return sensors.flat();
};

/** Kernel name of each mounted disk: `/dev/mapper/root` is `dm-0` in the counters. */
const readLinuxDevices = async (): Promise<Map<string, string>> => {
  const df = await readDf();
  const devices = new Map<string, string>();
  if (!('ok' in df)) return devices;
  for (const [mount, filesystem] of linuxDevices(df.stdout)) {
    const real = await realpath(filesystem).catch(() => filesystem);
    devices.set(mount, real.slice(real.lastIndexOf('/') + 1));
  }
  return devices;
};

const readLinuxProcesses = async (): Promise<ProcessSample> => {
  const processes: ProcessSample['processes'] = new Map();
  const pids = (await readdir('/proc').catch(() => [] as string[])).filter((name) => /^\d+$/.test(name));
  await Promise.all(pids.map(async (pid) => {
    // One that ended since the listing simply is not there any more.
    const stat = await readText(`/proc/${pid}/stat`);
    const parsed = stat === null ? null : parseProcStat(stat);
    if (parsed) processes.set(Number(pid), parsed);
  }));
  return { at: performance.now(), processes };
};

export const createDetailsCollector = (platform: Platform, helper: Helper | null): DetailsCollector => {
  const io = createBaseline<IoSample>();
  const clock = () => performance.now();
  const afterburnerText = unhurried(async () => helper?.ask('afterburner') ?? null, AFTERBURNER_INTERVAL_MS, clock);
  // Temperatures move slowly, and a machine can have dozens of sensor files.
  const hwmon = unhurried(readHwmon, AFTERBURNER_INTERVAL_MS, clock);
  let previousProcesses: ProcessSample | null = null;
  let devices: Promise<Map<string, string>> | null = null;

  const speedsSince = (sample: IoSample | null): Map<string, DiskSpeed> =>
    sample ? diskSpeeds(io.compare(sample, clock()), sample) : new Map();

  const programsSince = (sample: ProcessSample, limitCores: number | null): ProgramStats => {
    const loads = processLoads(previousProcesses, sample, limitCores ?? os.cpus().length);
    previousProcesses = sample;
    return busiestPrograms(loads);
  };

  return {
    sensors: async () => {
      if (platform === 'win32' && helper) {
        const [counters, afterburner] = await Promise.all([helper.ask('io'), afterburnerText()]);
        return {
          speeds: speedsSince(counters === null ? null : parseHelperIo(counters)),
          cpuTemperature: parseAfterburner(afterburner ?? '', Date.now()).cpu,
        };
      }
      if (platform === 'linux') {
        devices ??= readLinuxDevices();
        const [names, counters, sensors] = await Promise.all([devices, readText('/proc/diskstats'), hwmon()]);
        const byDevice = speedsSince(counters === null ? null : parseDiskstats(counters, performance.now()));
        const speeds = new Map<string, DiskSpeed>();
        for (const [mount, device] of names) {
          const speed = byDevice.get(device);
          if (speed) speeds.set(mount, speed);
        }
        return { speeds, cpuTemperature: cpuTemperature(sensors) };
      }
      return { speeds: new Map(), cpuTemperature: null };
    },

    programs: async (limitCores) => {
      if (platform === 'win32' && helper) {
        const text = await helper.ask('programs');
        const sample = text === null ? null : parseHelperPrograms(text);
        if (!sample) return helper.missing() ? unavailable('tool-missing', 'powershell') : unavailable('failed');
        return programsSince(sample, limitCores);
      }
      if (platform === 'linux') {
        const sample = await readLinuxProcesses();
        return sample.processes.size > 0 ? programsSince(sample, limitCores) : unavailable('failed');
      }
      if (platform === 'darwin') {
        const result = await run(['/bin/ps', 'ps'], ['-Aceo', 'pcpu=,rss=,comm=']);
        if (!result.ok) return unavailable(result.missing ? 'tool-missing' : 'failed', 'ps');
        const loads = parsePs(result.stdout, os.cpus().length);
        return loads.length > 0 ? busiestPrograms(loads) : unavailable('failed');
      }
      return unavailable('unsupported');
    },

    reset: () => {
      io.reset();
      previousProcesses = null;
      devices = null;
    },
  };
};
