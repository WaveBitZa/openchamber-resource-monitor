import os from 'node:os';

import { COSTLY_INTERVAL_MS, unavailable, type CpuStats, type MemoryStats, type Platform, type Unavailable } from '../../shared/stats.ts';
import { readText, run } from './exec.ts';
import { createBaseline, unhurried } from './pace.ts';
import { parseCgroupMemory, parseMeminfo, parseSwapUsage, parseVmStat } from './parse-memory.ts';
import {
  cpuUsage,
  limitedCpuUsage,
  parseCfsQuota,
  parseCpuMax,
  parseCpuStatUsage,
  type CoreTimes,
} from './parse-cpu.ts';

const CGROUP = '/sys/fs/cgroup';
/** Swap barely moves; asking `sysctl` every tick would cost a process start for nothing. */
export const SWAP_INTERVAL_MS = 10_000;

const coreTimes = (): CoreTimes[] => os.cpus().map((cpu) => cpu.times);

/** Container CPU limit in cores and the cgroup's usage counter (µs); v2 first, then v1. */
const readCgroupCpu = async (): Promise<{ limitCores: number | null; usageUsec: number | null }> => {
  const v2Limit = await readText(`${CGROUP}/cpu.max`);
  if (v2Limit !== null) {
    return { limitCores: parseCpuMax(v2Limit), usageUsec: parseCpuStatUsage(await readText(`${CGROUP}/cpu.stat`)) };
  }
  for (const dir of ['cpu,cpuacct', 'cpu']) {
    const quota = await readText(`${CGROUP}/${dir}/cpu.cfs_quota_us`);
    if (quota === null) continue;
    const limitCores = parseCfsQuota(quota, await readText(`${CGROUP}/${dir}/cpu.cfs_period_us`));
    const usageNs = Number((await readText(`${CGROUP}/${dir}/cpuacct.usage`) ?? await readText(`${CGROUP}/cpuacct/cpuacct.usage`) ?? '').trim());
    return { limitCores, usageUsec: Number.isFinite(usageNs) && usageNs > 0 ? usageNs / 1000 : null };
  }
  return { limitCores: null, usageUsec: null };
};

const readCgroupMemory = async (): Promise<{ used: number; total: number } | null> => {
  const v2 = parseCgroupMemory({
    limit: await readText(`${CGROUP}/memory.max`),
    usage: await readText(`${CGROUP}/memory.current`),
    stat: await readText(`${CGROUP}/memory.stat`),
  });
  if (v2) return v2;
  return parseCgroupMemory({
    limit: await readText(`${CGROUP}/memory/memory.limit_in_bytes`),
    usage: await readText(`${CGROUP}/memory/memory.usage_in_bytes`),
    stat: await readText(`${CGROUP}/memory/memory.stat`),
  });
};

export type CpuMemCollector = {
  /** Takes the baseline the first CPU reading is measured against. */
  prime: () => Promise<void>;
  cpu: () => Promise<CpuStats | Unavailable>;
  memory: () => Promise<MemoryStats | Unavailable>;
};

export const createCpuMemCollector = (platform: Platform, container: boolean, now: () => number): CpuMemCollector => {
  const times = createBaseline<CoreTimes[]>();
  const cgroup = createBaseline<{ usageUsec: number; at: number }>();
  let swap: { value: { used: number; total: number } | null; at: number } | null = null;

  const readSwap = async (): Promise<{ used: number; total: number } | null> => {
    const at = now();
    if (swap && at - swap.at < SWAP_INTERVAL_MS) return swap.value;
    const result = await run(['/usr/sbin/sysctl', 'sysctl'], ['vm.swapusage']);
    swap = { value: result.ok ? parseSwapUsage(result.stdout) : null, at };
    return swap.value;
  };

  const vmStat = unhurried(() => run(['/usr/bin/vm_stat', 'vm_stat'], []), COSTLY_INTERVAL_MS, now);

  /** Usage now and the one to compare it with. */
  const cgroupUsage = (usageUsec: number | null) => {
    const at = now();
    if (usageUsec === null) {
      cgroup.reset();
      return null;
    }
    const before = cgroup.compare({ usageUsec, at }, at);
    return before && { before, usageUsec, at };
  };

  return {
    prime: async () => {
      times.reset();
      cgroup.reset();
      times.compare(coreTimes(), now());
      if (container) cgroupUsage((await readCgroupCpu()).usageUsec);
    },

    cpu: async () => {
      const cores = os.cpus();
      const current = cores.map((core) => core.times);
      const host = cpuUsage(times.compare(current, now()) ?? [], current);
      const load = platform === 'win32' ? null : os.loadavg();
      const base = {
        cores: cores.length,
        model: cores[0]?.model.trim() || null,
        // Comes with the details (`details.ts`).
        temperature: null,
        load: load ? [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0] as [number, number, number] : null,
      };

      if (container) {
        const { limitCores, usageUsec } = await readCgroupCpu();
        const usage = cgroupUsage(usageUsec);
        if (limitCores !== null) {
          const total = usage
            ? limitedCpuUsage(usage.before.usageUsec, usage.usageUsec, usage.at - usage.before.at, limitCores)
            : null;
          if (total === null) return unavailable('failed');
          // Per-core bars would show the host's cores, not the container's share.
          return { status: 'ok', total, perCore: [], limitCores, ...base };
        }
      }

      if (!host) return unavailable('failed');
      return { status: 'ok', total: host.total, perCore: host.perCore, limitCores: null, ...base };
    },

    memory: async () => {
      if (container) {
        const limited = await readCgroupMemory();
        if (limited) return { status: 'ok', used: limited.used, total: limited.total, swapUsed: null, swapTotal: null };
      }
      if (platform === 'linux') {
        const info = parseMeminfo(await readText('/proc/meminfo') ?? '');
        if (!info) return unavailable('failed');
        return {
          status: 'ok',
          used: info.total - info.available,
          total: info.total,
          swapUsed: info.swapTotal > 0 ? info.swapTotal - info.swapFree : null,
          swapTotal: info.swapTotal > 0 ? info.swapTotal : null,
        };
      }
      if (platform === 'darwin') {
        const [vm, swapUsage] = await Promise.all([vmStat(), readSwap()]);
        if (!vm.ok) return unavailable(vm.missing ? 'tool-missing' : 'failed', 'vm_stat');
        const used = parseVmStat(vm.stdout);
        if (used === null) return unavailable('failed');
        return {
          status: 'ok',
          used,
          total: os.totalmem(),
          swapUsed: swapUsage && swapUsage.total > 0 ? swapUsage.used : null,
          swapTotal: swapUsage && swapUsage.total > 0 ? swapUsage.total : null,
        };
      }
      // Windows (and anything else): Node's own numbers are correct there.
      const total = os.totalmem();
      return { status: 'ok', used: total - os.freemem(), total, swapUsed: null, swapTotal: null };
    },
  };
};
