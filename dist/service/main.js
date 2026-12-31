// src/service/main.ts
import http from "node:http";

// src/service/collectors/cpu-mem.ts
import os from "node:os";

// src/shared/stats.ts
var SAMPLE_INTERVAL_MS = 2000;
var FASTEST_INTERVAL_MS = 50;
var SLOWEST_INTERVAL_MS = 1e4;
var INTERVAL_SETTING = "update-interval";
var intervalFrom = (value) => {
  const ms = Number(value);
  if (!value || !Number.isFinite(ms))
    return SAMPLE_INTERVAL_MS;
  return Math.min(SLOWEST_INTERVAL_MS, Math.max(FASTEST_INTERVAL_MS, Math.round(ms)));
};
var historyShape = (intervalMs) => {
  const window = Math.max(60 * intervalMs, 30000);
  const length = Math.min(150, Math.ceil(window / intervalMs));
  return { every: window / length, length };
};
var AVERAGE_MS = 250;
var COSTLY_INTERVAL_MS = 500;
var IDLE_STOP_MS = 30000;
var DISK_INTERVAL_MS = 30000;
var programsInterval = (intervalMs) => Math.max(1000, intervalMs);
var PROGRAMS_SHOWN = 5;
var DETAILS_STOP_MS = 6000;
var RETRY_UNAVAILABLE_MS = 60000;
var FAILURES_BEFORE_UNAVAILABLE = 3;
var unavailable = (reason, tool = null) => ({
  status: "unavailable",
  reason,
  tool
});
var busiestGpu = (gpus) => {
  if (gpus.status !== "ok")
    return null;
  let busiest = null;
  for (const device of gpus.devices) {
    if (device.utilization !== null && (busiest === null || device.utilization > busiest))
      busiest = device.utilization;
  }
  return busiest;
};
var memoryPercent = (memory) => memory.status === "ok" && memory.total > 0 ? memory.used / memory.total * 100 : null;

// src/service/collectors/exec.ts
import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
var EXEC_TIMEOUT_MS = 3000;
var run = async (commands, args, timeout = EXEC_TIMEOUT_MS, env = process.env) => {
  for (const command of commands) {
    const result = await new Promise((resolve) => {
      execFile(command, args, { timeout, env, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
        if (!error) {
          resolve({ ok: true, stdout });
          return;
        }
        resolve({ ok: false, missing: "code" in error && error.code === "ENOENT" });
      });
    });
    if (result.ok || !result.missing)
      return result;
  }
  return { ok: false, missing: true };
};
var readText = async (path) => {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
};
var stream = (commands, args, onLine, env) => {
  let child = null;
  let ended = false;
  const start = ([command, ...rest]) => {
    if (!command) {
      ended = true;
      return;
    }
    const proc = spawn(command, args, { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    child = proc;
    proc.once("error", () => {
      if (!ended)
        start(rest);
    });
    proc.once("exit", () => {
      ended = true;
    });
    if (proc.stdout)
      createInterface({ input: proc.stdout }).on("line", onLine);
  };
  start(commands);
  return {
    stop: () => {
      ended = true;
      child?.kill();
    },
    ended: () => ended
  };
};

// src/service/collectors/pace.ts
var unhurried = (read, everyMs, now) => {
  let last = null;
  let busy = null;
  return () => {
    const age = last ? now() - last.at : Infinity;
    if (last && age < 0.9 * everyMs)
      return Promise.resolve(last.value);
    const at = now();
    busy ??= read().then((value) => {
      last = { value, at };
      return value;
    }).finally(() => {
      busy = null;
    });
    if (!last || age >= 1.5 * everyMs)
      return busy;
    busy.catch(() => {
      return;
    });
    return Promise.resolve(last.value);
  };
};
var createBaseline = (averageMs = AVERAGE_MS) => {
  let kept = [];
  return {
    compare: (value, at) => {
      while (kept[1] && at - kept[1].at >= averageMs)
        kept.shift();
      const before = kept[0]?.value ?? null;
      kept.push({ value, at });
      return before;
    },
    reset: () => {
      kept = [];
    }
  };
};

// src/service/collectors/parse-memory.ts
var KIB = 1024;
var MIB = 1024 * 1024;
var field = (text, pattern) => {
  const match = pattern.exec(text);
  if (!match?.[1])
    return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
};
var parseVmStat = (text) => {
  const pageSize = field(text, /page size of (\d+) bytes/);
  const anonymous = field(text, /^Anonymous pages:\s+(\d+)\./m);
  const purgeable = field(text, /^Pages purgeable:\s+(\d+)\./m);
  const wired = field(text, /^Pages wired down:\s+(\d+)\./m);
  const compressed = field(text, /^Pages occupied by compressor:\s+(\d+)\./m);
  if (pageSize === null || anonymous === null || wired === null || compressed === null)
    return null;
  const app = Math.max(0, anonymous - (purgeable ?? 0));
  return (app + wired + compressed) * pageSize;
};
var SWAP_UNITS = { K: KIB, M: MIB, G: MIB * 1024 };
var parseSwapUsage = (text) => {
  const read = (name) => {
    const match = new RegExp(`${name} = ([\\d.]+)([KMG])`).exec(text);
    if (!match?.[1] || !match[2])
      return null;
    const unit = SWAP_UNITS[match[2]];
    const value = Number(match[1]);
    return unit && Number.isFinite(value) ? Math.round(value * unit) : null;
  };
  const total = read("total");
  const used = read("used");
  return total === null || used === null ? null : { used, total };
};
var parseMeminfo = (text) => {
  const read = (name) => field(text, new RegExp(`^${name}:\\s+(\\d+) kB`, "m"));
  const total = read("MemTotal");
  const available = read("MemAvailable");
  if (total === null || available === null)
    return null;
  return {
    total: total * KIB,
    available: available * KIB,
    swapTotal: (read("SwapTotal") ?? 0) * KIB,
    swapFree: (read("SwapFree") ?? 0) * KIB
  };
};
var parseCgroupMemory = (input) => {
  const limitText = input.limit?.trim();
  const usageText = input.usage?.trim();
  if (!limitText || !usageText || limitText === "max")
    return null;
  const limit = Number(limitText);
  const usage = Number(usageText);
  if (!Number.isFinite(limit) || !Number.isFinite(usage) || limit <= 0 || limit >= 2 ** 60)
    return null;
  const inactive = input.stat ? field(input.stat, /^(?:total_)?inactive_file (\d+)$/m) ?? 0 : 0;
  return { used: Math.max(0, usage - inactive), total: limit };
};

// src/service/collectors/parse-cpu.ts
var clampPercent = (value) => Math.min(100, Math.max(0, value));
var cpuUsage = (previous, next) => {
  if (previous.length === 0 || previous.length !== next.length)
    return null;
  let busyAll = 0;
  let totalAll = 0;
  const perCore = [];
  for (let index = 0;index < next.length; index++) {
    const before = previous[index];
    const after = next[index];
    if (!before || !after)
      return null;
    const busy = after.user - before.user + (after.nice - before.nice) + (after.sys - before.sys) + (after.irq - before.irq);
    const total = busy + (after.idle - before.idle);
    busyAll += busy;
    totalAll += total;
    perCore.push(total > 0 ? clampPercent(busy / total * 100) : 0);
  }
  if (totalAll <= 0)
    return null;
  return { total: clampPercent(busyAll / totalAll * 100), perCore };
};
var parseCpuMax = (text) => {
  const [quota, period] = (text ?? "").trim().split(/\s+/);
  if (!quota || !period || quota === "max")
    return null;
  const cores = Number(quota) / Number(period);
  return Number.isFinite(cores) && cores > 0 ? cores : null;
};
var parseCfsQuota = (quota, period) => {
  const quotaValue = Number((quota ?? "").trim());
  const periodValue = Number((period ?? "").trim());
  if (!Number.isFinite(quotaValue) || !Number.isFinite(periodValue) || quotaValue <= 0 || periodValue <= 0)
    return null;
  return quotaValue / periodValue;
};
var parseCpuStatUsage = (text) => {
  const match = /^usage_usec (\d+)$/m.exec(text ?? "");
  return match?.[1] ? Number(match[1]) : null;
};
var limitedCpuUsage = (previousUsec, nextUsec, elapsedMs, limitCores) => {
  if (elapsedMs <= 0 || limitCores <= 0 || nextUsec < previousUsec)
    return null;
  const usedMs = (nextUsec - previousUsec) / 1000;
  return clampPercent(usedMs / (elapsedMs * limitCores) * 100);
};

// src/service/collectors/cpu-mem.ts
var CGROUP = "/sys/fs/cgroup";
var SWAP_INTERVAL_MS = 1e4;
var coreTimes = () => os.cpus().map((cpu) => cpu.times);
var readCgroupCpu = async () => {
  const v2Limit = await readText(`${CGROUP}/cpu.max`);
  if (v2Limit !== null) {
    return { limitCores: parseCpuMax(v2Limit), usageUsec: parseCpuStatUsage(await readText(`${CGROUP}/cpu.stat`)) };
  }
  for (const dir of ["cpu,cpuacct", "cpu"]) {
    const quota = await readText(`${CGROUP}/${dir}/cpu.cfs_quota_us`);
    if (quota === null)
      continue;
    const limitCores = parseCfsQuota(quota, await readText(`${CGROUP}/${dir}/cpu.cfs_period_us`));
    const usageNs = Number((await readText(`${CGROUP}/${dir}/cpuacct.usage`) ?? await readText(`${CGROUP}/cpuacct/cpuacct.usage`) ?? "").trim());
    return { limitCores, usageUsec: Number.isFinite(usageNs) && usageNs > 0 ? usageNs / 1000 : null };
  }
  return { limitCores: null, usageUsec: null };
};
var readCgroupMemory = async () => {
  const v2 = parseCgroupMemory({
    limit: await readText(`${CGROUP}/memory.max`),
    usage: await readText(`${CGROUP}/memory.current`),
    stat: await readText(`${CGROUP}/memory.stat`)
  });
  if (v2)
    return v2;
  return parseCgroupMemory({
    limit: await readText(`${CGROUP}/memory/memory.limit_in_bytes`),
    usage: await readText(`${CGROUP}/memory/memory.usage_in_bytes`),
    stat: await readText(`${CGROUP}/memory/memory.stat`)
  });
};
var createCpuMemCollector = (platform, container, now) => {
  const times = createBaseline();
  const cgroup = createBaseline();
  let swap = null;
  const readSwap = async () => {
    const at = now();
    if (swap && at - swap.at < SWAP_INTERVAL_MS)
      return swap.value;
    const result = await run(["/usr/sbin/sysctl", "sysctl"], ["vm.swapusage"]);
    swap = { value: result.ok ? parseSwapUsage(result.stdout) : null, at };
    return swap.value;
  };
  const vmStat = unhurried(() => run(["/usr/bin/vm_stat", "vm_stat"], []), COSTLY_INTERVAL_MS, now);
  const cgroupUsage = (usageUsec) => {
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
      if (container)
        cgroupUsage((await readCgroupCpu()).usageUsec);
    },
    cpu: async () => {
      const cores = os.cpus();
      const current = cores.map((core) => core.times);
      const host = cpuUsage(times.compare(current, now()) ?? [], current);
      const load = platform === "win32" ? null : os.loadavg();
      const base = {
        cores: cores.length,
        model: cores[0]?.model.trim() || null,
        temperature: null,
        load: load ? [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0] : null
      };
      if (container) {
        const { limitCores, usageUsec } = await readCgroupCpu();
        const usage = cgroupUsage(usageUsec);
        if (limitCores !== null) {
          const total = usage ? limitedCpuUsage(usage.before.usageUsec, usage.usageUsec, usage.at - usage.before.at, limitCores) : null;
          if (total === null)
            return unavailable("failed");
          return { status: "ok", total, perCore: [], limitCores, ...base };
        }
      }
      if (!host)
        return unavailable("failed");
      return { status: "ok", total: host.total, perCore: host.perCore, limitCores: null, ...base };
    },
    memory: async () => {
      if (container) {
        const limited = await readCgroupMemory();
        if (limited)
          return { status: "ok", used: limited.used, total: limited.total, swapUsed: null, swapTotal: null };
      }
      if (platform === "linux") {
        const info = parseMeminfo(await readText("/proc/meminfo") ?? "");
        if (!info)
          return unavailable("failed");
        return {
          status: "ok",
          used: info.total - info.available,
          total: info.total,
          swapUsed: info.swapTotal > 0 ? info.swapTotal - info.swapFree : null,
          swapTotal: info.swapTotal > 0 ? info.swapTotal : null
        };
      }
      if (platform === "darwin") {
        const [vm, swapUsage] = await Promise.all([vmStat(), readSwap()]);
        if (!vm.ok)
          return unavailable(vm.missing ? "tool-missing" : "failed", "vm_stat");
        const used = parseVmStat(vm.stdout);
        if (used === null)
          return unavailable("failed");
        return {
          status: "ok",
          used,
          total: os.totalmem(),
          swapUsed: swapUsage && swapUsage.total > 0 ? swapUsage.used : null,
          swapTotal: swapUsage && swapUsage.total > 0 ? swapUsage.total : null
        };
      }
      const total = os.totalmem();
      return { status: "ok", used: total - os.freemem(), total, swapUsed: null, swapTotal: null };
    }
  };
};

// src/service/collectors/parse-disks.ts
var KIB2 = 1024;
var parseDf = (text) => {
  const rows = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    const match = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec(line.trim());
    if (!match?.[1] || !match[5])
      continue;
    rows.push({
      filesystem: match[1],
      size: Number(match[2]) * KIB2,
      used: Number(match[3]) * KIB2,
      available: Number(match[4]) * KIB2,
      mount: match[5]
    });
  }
  return rows;
};
var DARWIN_HIDDEN = /^\/(System\/Volumes\/(?!Data$)|Volumes\/Recovery$|private\/var\/vm$|Library\/Developer\/CoreSimulator\/)/;
var darwinDisks = (rows) => {
  const containers = new Map;
  for (const row of rows) {
    if (!row.filesystem.startsWith("/dev/") || DARWIN_HIDDEN.test(row.mount) || row.size <= 0)
      continue;
    const key = `${row.size}:${row.available}`;
    const entry = containers.get(key) ?? { mounts: [], size: row.size, available: row.available };
    entry.mounts.push(row.mount);
    containers.set(key, entry);
  }
  return [...containers.values()].map((entry) => {
    const mount = entry.mounts.includes("/") ? "/" : entry.mounts.sort((a, b) => a.length - b.length)[0] ?? "/";
    const label = mount.startsWith("/Volumes/") ? mount.slice("/Volumes/".length) || null : null;
    return { mount, label, used: entry.size - entry.available, total: entry.size };
  }).sort(byMount);
};
var LINUX_HIDDEN_MOUNT = /^\/(proc|sys|dev|run|snap)(\/|$)|^\/etc\//;
var linuxDisks = (rows, container) => linuxRows(rows, container).map((row) => ({ mount: row.mount, label: null, used: row.used, total: row.used + row.available })).sort(byMount);
var linuxDevices = (df) => new Map(linuxRows(parseDf(df), false).map((row) => [row.mount, row.filesystem]));
var linuxRows = (rows, container) => {
  const byDevice = new Map;
  for (const row of rows) {
    const real = row.filesystem.startsWith("/dev/") && !row.filesystem.startsWith("/dev/loop");
    const containerRoot = container && row.mount === "/";
    if (!(real || containerRoot) || LINUX_HIDDEN_MOUNT.test(row.mount) || row.size <= 0)
      continue;
    const existing = byDevice.get(row.filesystem);
    if (!existing || row.mount.length < existing.mount.length)
      byDevice.set(row.filesystem, row);
  }
  const byFigures = new Map;
  for (const row of byDevice.values()) {
    const key = `${row.size}:${row.used}:${row.available}`;
    const existing = byFigures.get(key);
    if (!existing || row.mount === "/" || existing.mount !== "/" && row.mount.length < existing.mount.length) {
      byFigures.set(key, row);
    }
  }
  return [...byFigures.values()];
};
var parseWindowsDisks = (text) => {
  let parsed;
  try {
    parsed = JSON.parse(text.trim() || "null");
  } catch {
    return null;
  }
  const rows = Array.isArray(parsed) ? parsed : parsed === null ? [] : [parsed];
  const disks = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null)
      continue;
    const mount = Reflect.get(row, "DeviceID");
    const label = Reflect.get(row, "VolumeName");
    const size = Number(Reflect.get(row, "Size"));
    const free = Number(Reflect.get(row, "FreeSpace"));
    if (typeof mount !== "string" || !Number.isFinite(size) || !Number.isFinite(free) || size <= 0)
      continue;
    disks.push({ mount, label: typeof label === "string" && label.trim() ? label.trim() : null, used: size - free, total: size });
  }
  return disks.sort(byMount);
};
function byMount(left, right) {
  if (left.mount === "/")
    return -1;
  if (right.mount === "/")
    return 1;
  return left.mount.localeCompare(right.mount);
}

// src/service/collectors/parse-windows.ts
var rows = (text) => text.split("|").filter((row) => row !== "");
var numeric = (text) => {
  if (text === undefined || text.trim() === "")
    return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
};
var timed = (text) => {
  const all = rows(text);
  const time = numeric(all.find((row) => row.startsWith("time,"))?.slice("time,".length));
  return time === null || time <= 0 ? null : { time, rows: all.filter((row) => !row.startsWith("time,")) };
};
var parseHelperDisks = (text) => {
  const disks = [];
  for (const row of rows(text)) {
    const match = /^([A-Z]:),(\d+),(\d+),(.*)$/i.exec(row);
    if (!match?.[1])
      continue;
    const total = Number(match[2]);
    if (total <= 0)
      continue;
    disks.push({ mount: match[1].toUpperCase(), label: match[4]?.trim() || null, used: total - Number(match[3]), total });
  }
  return disks.length > 0 ? disks.sort((left, right) => left.mount.localeCompare(right.mount)) : null;
};
var parseHelperIo = (text) => {
  const answer = timed(text);
  if (!answer)
    return null;
  const disks = new Map;
  for (const row of answer.rows) {
    const [mount, read, write] = row.split(",");
    const bytesRead = numeric(read);
    const bytesWritten = numeric(write);
    if (mount && bytesRead !== null && bytesWritten !== null)
      disks.set(mount.toUpperCase(), { read: bytesRead, write: bytesWritten });
  }
  return { at: answer.time / 1e4, disks };
};
var parseHelperPrograms = (text) => {
  const answer = timed(text);
  if (!answer)
    return null;
  const processes = new Map;
  for (const row of answer.rows) {
    const match = /^(\d+),(\d+),(\d+),(.+)$/.exec(row);
    if (!match?.[4])
      continue;
    const pid = Number(match[1]);
    if (pid === 0)
      continue;
    processes.set(pid, {
      name: match[4].replace(/#\d+$/, ""),
      cpuMs: Number(match[2]) / 1e4,
      memory: Number(match[3])
    });
  }
  return processes.size > 0 ? { at: answer.time / 1e4, processes } : null;
};
var LUID = /luid_(0x[0-9a-f]+_0x[0-9a-f]+)/i;
var parseHelperGpu = (text) => {
  const answer = timed(text);
  if (!answer)
    return null;
  const engines = new Map;
  const memory = new Map;
  for (const row of answer.rows) {
    const parts = row.split(",");
    const value = numeric(parts.pop());
    const name = parts.pop();
    if (!name || value === null)
      continue;
    (parts[0] === "memory" ? memory : engines).set(name.toLowerCase(), value);
  }
  return { time: answer.time, engines, memory };
};
var windowsGpus = (before, after) => {
  const elapsed = before ? after.time - before.time : 0;
  const adapters = new Map;
  for (const [name, busy] of after.engines) {
    const luid = LUID.exec(name)?.[1];
    if (!luid)
      continue;
    const entry = adapters.get(luid) ?? { busy: 0, memUsed: null };
    const earlier = before?.engines.get(name);
    if (earlier !== undefined)
      entry.busy += Math.max(0, busy - earlier);
    adapters.set(luid, entry);
  }
  for (const [name, used] of after.memory) {
    const entry = adapters.get(LUID.exec(name)?.[1] ?? "");
    if (entry)
      entry.memUsed = (entry.memUsed ?? 0) + used;
  }
  const sorted = [...adapters.entries()].sort(([left], [right]) => left.localeCompare(right));
  return sorted.map(([, entry], index) => ({
    name: sorted.length === 1 ? "GPU" : `GPU ${index + 1}`,
    utilization: elapsed > 0 ? Math.min(100, entry.busy / elapsed * 100) : null,
    memUsed: entry.memUsed,
    memTotal: null,
    temperature: null,
    power: null,
    powerLimit: null
  }));
};
var NOTHING = { cpu: null, gpus: [] };
var AFTERBURNER_STALE_S = 60;
var SOURCE_GPU_TEMPERATURE = 0;
var SOURCE_GPU_POWER = 97;
var SOURCE_CPU_TEMPERATURE = 128;
var WHOLE_CPU = 4294967295;
var degrees = (value) => value > 0 && value < 150 ? value : null;
var parseAfterburner = (text, nowMs) => {
  const answer = timed(text);
  if (!answer || Math.abs(nowMs / 1000 - answer.time) > AFTERBURNER_STALE_S)
    return NOTHING;
  let whole = null;
  let hottest = null;
  const gpus = [];
  for (const row of answer.rows) {
    const [source, index, value] = row.split(",").map(numeric);
    if (source === null || source === undefined || index === null || index === undefined || value === null || value === undefined)
      continue;
    if (source === SOURCE_CPU_TEMPERATURE) {
      const temperature = degrees(value);
      if (index === WHOLE_CPU)
        whole = temperature;
      else if (temperature !== null)
        hottest = Math.max(hottest ?? 0, temperature);
      continue;
    }
    if (index > 15)
      continue;
    const gpu = gpus[index] ??= { temperature: null, power: null };
    if (source === SOURCE_GPU_TEMPERATURE)
      gpu.temperature = degrees(value);
    if (source === SOURCE_GPU_POWER)
      gpu.power = value > 0 && value < 2000 ? value : null;
  }
  return { cpu: whole ?? hottest, gpus: Array.from(gpus, (gpu) => gpu ?? { temperature: null, power: null }) };
};
var withAfterburner = (devices, reading) => {
  const [card] = reading.gpus;
  const candidates = devices.length === 1 ? devices : devices.filter((device) => (device.memUsed ?? 0) > 0);
  if (!card || reading.gpus.length !== 1 || candidates.length !== 1)
    return devices;
  return devices.map((device) => device !== candidates[0] ? device : {
    ...device,
    temperature: device.temperature ?? card.temperature,
    power: device.power ?? card.power
  });
};

// src/service/collectors/windows.ts
import { spawn as spawn2 } from "node:child_process";
import { createInterface as createInterface2 } from "node:readline";
var systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
var POWERSHELL = [`${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, "powershell.exe"];
var NVIDIA_SMI_WIN32 = ["nvidia-smi.exe", `${systemRoot}\\System32\\nvidia-smi.exe`];
var POWERSHELL_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];
var powerShellEnv = (source = process.env) => {
  const hasModulePath = Object.keys(source).some((name) => name.toUpperCase() === "PSMODULEPATH");
  return hasModulePath ? source : { ...source, PSModulePath: "" };
};
var nvidiaEnv = (source = process.env) => {
  const entry = (wanted) => Object.entries(source).find(([name]) => name.toUpperCase() === wanted)?.[1];
  if (entry("PROGRAMFILES"))
    return source;
  return { ...source, ProgramFiles: `${entry("SYSTEMDRIVE") ?? "C:"}\\Program Files` };
};
var runPowerShell = (script, timeout) => run(POWERSHELL, [...POWERSHELL_ARGS, script], timeout, powerShellEnv());
var AFTERBURNER_INTERVAL_MS = 1000;
var HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$out = New-Object IO.StreamWriter ([Console]::OpenStandardOutput()), (New-Object Text.UTF8Encoding $false)
$out.AutoFlush = $true
$known = @{}
function Read-Category($name) {
  if (-not $known[$name]) { $known[$name] = New-Object Diagnostics.PerformanceCounterCategory $name }
  return ,$known[$name].ReadCategory()
}
function Get-Disks {
  foreach ($d in [IO.DriveInfo]::GetDrives()) {
    if ($d.DriveType -eq 'Fixed' -and $d.IsReady) { "$($d.Name.Substring(0, 2)),$($d.TotalSize),$($d.TotalFreeSpace),$($d.VolumeLabel)" }
  }
}
function Get-Io {
  $c = Read-Category 'LogicalDisk'
  $r = $c['Disk Read Bytes/sec']; $w = $c['Disk Write Bytes/sec']; $time = 0
  foreach ($k in $r.Keys) { $time = $r[$k].Sample.TimeStamp100nSec; if ($k -match '^[a-z]:$') { "$k,$($r[$k].RawValue),$($w[$k].RawValue)" } }
  "time,$time"
}
function Get-Gpu {
  $u = (Read-Category 'GPU Engine')['Utilization Percentage']; $time = 0
  foreach ($k in $u.Keys) { if ($k.EndsWith('engtype_3d')) { $s = $u[$k].Sample; $time = $s.TimeStamp100nSec; "$k,$($s.RawValue)" } }
  $m = (Read-Category 'GPU Adapter Memory')['Dedicated Usage']
  foreach ($k in $m.Keys) { "memory,$k,$($m[$k].RawValue)" }
  "time,$time"
}
function Get-Programs {
  $c = Read-Category 'Process'
  $id = $c['ID Process']; $p = $c['% Processor Time']; $w = $c['Working Set - Private']; $time = 0
  foreach ($k in $p.Keys) { $s = $p[$k].Sample; $time = $s.TimeStamp100nSec; "$($id[$k].RawValue),$($s.RawValue),$($w[$k].RawValue),$($p[$k].InstanceName)" }
  "time,$time"
}
function Get-Afterburner {
  $map = [IO.MemoryMappedFiles.MemoryMappedFile]::OpenExisting('MAHMSharedMemory', 'Read')
  try {
    $view = $map.CreateViewStream(0, 0, 'Read'); $read = New-Object IO.BinaryReader $view
    $sign = $read.ReadUInt32(); $null = $read.ReadUInt32(); $head = $read.ReadUInt32(); $count = $read.ReadUInt32(); $size = $read.ReadUInt32()
    if ($sign -ne 0x4D41484D -or $size -lt 1324) { return }
    "time,$($read.ReadUInt32())"
    for ($i = 0; $i -lt $count; $i++) {
      $view.Position = $head + $i * $size + 1300
      $value = $read.ReadSingle(); $view.Position += 12; $gpu = $read.ReadUInt32(); $source = $read.ReadUInt32()
      if ($source -eq 0 -or $source -eq 0x61 -or $source -eq 0x80) { "$source,$gpu,$value" }
    }
  } finally { $map.Dispose() }
}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $id, $what = $line.Split(' ')
  try {
    $rows = switch ($what) {
      'disks' { Get-Disks } 'io' { Get-Io } 'gpu' { Get-Gpu } 'programs' { Get-Programs } 'afterburner' { Get-Afterburner }
    }
    $out.WriteLine("$id ok $($rows -join '|')")
  } catch { $out.WriteLine("$id failed") }
}
`;
var ANSWER_TIMEOUT_MS = 15000;
var createHelper = (timeoutMs = ANSWER_TIMEOUT_MS) => {
  let child = null;
  let missing = false;
  let nextId = 0;
  const waiting = new Map;
  const giveUp = () => {
    const pending = [...waiting.values()];
    waiting.clear();
    for (const { answer } of pending)
      answer(null);
  };
  const stop = () => {
    const proc = child;
    child = null;
    proc?.kill();
    giveUp();
  };
  const start = (candidates) => {
    const [command, ...rest] = candidates;
    if (!command) {
      missing = true;
      giveUp();
      return;
    }
    const proc = spawn2(command, [...POWERSHELL_ARGS, HELPER_SCRIPT], {
      env: powerShellEnv(),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true
    });
    child = proc;
    proc.once("error", (error) => {
      if (child !== proc)
        return;
      child = null;
      if ("code" in error && error.code === "ENOENT")
        start(rest);
      else
        giveUp();
    });
    proc.once("exit", () => {
      if (child !== proc)
        return;
      child = null;
      giveUp();
    });
    proc.stdin?.on("error", () => {
      return;
    });
    for (const [id, { question }] of waiting)
      proc.stdin?.write(`${id} ${question}
`);
    if (proc.stdout) {
      createInterface2({ input: proc.stdout }).on("line", (line) => {
        const match = /^(\d+) (ok|failed) ?(.*)$/.exec(line);
        if (!match)
          return;
        const id = Number(match[1]);
        const asked = waiting.get(id);
        waiting.delete(id);
        asked?.answer(match[2] === "ok" ? match[3] ?? "" : null);
      });
    }
  };
  return {
    ask: (question) => {
      if (missing)
        return Promise.resolve(null);
      return new Promise((resolve) => {
        const id = nextId++;
        const timer = setTimeout(stop, timeoutMs);
        waiting.set(id, {
          question,
          answer: (text) => {
            clearTimeout(timer);
            resolve(text);
          }
        });
        if (child)
          child.stdin?.write(`${id} ${question}
`);
        else
          start(POWERSHELL);
      });
    },
    missing: () => missing,
    stop
  };
};

// src/service/collectors/disks.ts
var WINDOWS_DISKS = 'Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DriveType=3" | Select-Object DeviceID, VolumeName, Size, FreeSpace | ConvertTo-Json -Compress';
var WINDOWS_TIMEOUT_MS = 1e4;
var DF = ["/bin/df", "/usr/bin/df", "df"];
var readDf = async () => {
  const local = await run(DF, ["-kPl"]);
  if (local.ok)
    return local;
  const all = await run(DF, ["-kP"]);
  if (all.ok)
    return all;
  return unavailable(all.missing ? "tool-missing" : "failed", "df");
};
var readDisks = async (platform, container, helper) => {
  if (platform === "win32") {
    const quick = parseHelperDisks(await helper?.ask("disks") ?? "");
    if (quick)
      return quick;
    const result = await runPowerShell(WINDOWS_DISKS, WINDOWS_TIMEOUT_MS);
    if (!result.ok)
      return unavailable(result.missing ? "tool-missing" : "failed", "powershell");
    return parseWindowsDisks(result.stdout) ?? unavailable("failed");
  }
  if (platform === "darwin" || platform === "linux") {
    const df = await readDf();
    if (!("ok" in df))
      return df;
    const rows = parseDf(df.stdout);
    if (rows.length === 0)
      return unavailable("failed");
    return platform === "darwin" ? darwinDisks(rows) : linuxDisks(rows, container);
  }
  return unavailable("unsupported");
};

// src/service/collectors/details.ts
import { readdir, realpath } from "node:fs/promises";
import os2 from "node:os";

// src/service/collectors/parse-hwmon.ts
var CPU_CHIPS = ["k10temp", "zenpower", "coretemp", "cpu_thermal", "soc_thermal"];
var WHOLE = /^(Tctl|Tdie|Package id 0)$/;
var degrees2 = (text) => {
  const value = Number(text?.trim() || NaN) / 1000;
  return value > 0 && value < 150 ? value : null;
};
var cpuTemperature = (sensors) => {
  const own = sensors.filter((sensor) => CPU_CHIPS.includes(sensor.chip.trim()));
  const whole = own.find((sensor) => WHOLE.test(sensor.label?.trim() ?? ""));
  const readings = (whole ? [whole] : own).map((sensor) => degrees2(sensor.value)).filter((value) => value !== null);
  return readings.length > 0 ? Math.max(...readings) : null;
};
var milliDegrees = degrees2;
var microWatts = (text) => {
  const value = Number(text?.trim() || NaN) / 1e6;
  return value > 0 && value < 2000 ? value : null;
};

// src/service/collectors/parse-io.ts
var diskSpeeds = (before, after) => {
  const speeds = new Map;
  const seconds = before ? (after.at - before.at) / 1000 : 0;
  if (!before || seconds <= 0)
    return speeds;
  for (const [name, now] of after.disks) {
    const earlier = before.disks.get(name);
    if (!earlier || now.read < earlier.read || now.write < earlier.write)
      continue;
    speeds.set(name, { read: (now.read - earlier.read) / seconds, write: (now.write - earlier.write) / seconds });
  }
  return speeds;
};
var parseDiskstats = (text, at) => {
  const disks = new Map;
  for (const line of text.split(`
`)) {
    const fields = line.trim().split(/\s+/);
    const name = fields[2];
    const read = Number(fields[5]);
    const write = Number(fields[9]);
    if (!name || !Number.isFinite(read) || !Number.isFinite(write))
      continue;
    disks.set(name, { read: read * 512, write: write * 512 });
  }
  return { at, disks };
};

// src/service/collectors/parse-programs.ts
var processLoads = (before, after, cores) => {
  const elapsed = before ? after.at - before.at : 0;
  return [...after.processes].map(([pid, process2]) => {
    const earlier = before?.processes.get(pid);
    const base = earlier && earlier.name === process2.name && earlier.cpuMs <= process2.cpuMs ? earlier.cpuMs : 0;
    return {
      name: process2.name,
      cpu: elapsed > 0 && cores > 0 ? Math.min(100, (process2.cpuMs - base) / elapsed / cores * 100) : null,
      memory: process2.memory
    };
  });
};
var busiestPrograms = (loads, shown = PROGRAMS_SHOWN) => {
  const programs = new Map;
  for (const load of loads) {
    const program = programs.get(load.name) ?? { name: load.name, count: 0, cpu: null, memory: 0 };
    program.count += 1;
    program.memory += load.memory;
    if (load.cpu !== null)
      program.cpu = Math.min(100, (program.cpu ?? 0) + load.cpu);
    programs.set(load.name, program);
  }
  const all = [...programs.values()];
  const byName = (left, right) => left.name.localeCompare(right.name);
  return {
    status: "ok",
    byCpu: all.filter((program) => program.cpu !== null).sort((left, right) => (right.cpu ?? 0) - (left.cpu ?? 0) || byName(left, right)).slice(0, shown),
    byMemory: [...all].sort((left, right) => right.memory - left.memory || byName(left, right)).slice(0, shown)
  };
};
var parseProcStat = (stat, pageSize = 4096) => {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open)
    return null;
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const user = Number(fields[11]);
  const system = Number(fields[12]);
  const pages = Number(fields[21]);
  if (![user, system, pages].every(Number.isFinite))
    return null;
  return { name: stat.slice(open + 1, close), cpuMs: (user + system) * 10, memory: Math.max(0, pages) * pageSize };
};
var parsePs = (text, cores) => {
  const loads = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+(?:[.,]\d+)?)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match?.[1] || !match[3])
      continue;
    loads.push({
      name: match[3],
      cpu: cores > 0 ? Math.min(100, Number(match[1].replace(",", ".")) / cores) : null,
      memory: Number(match[2]) * 1024
    });
  }
  return loads;
};

// src/service/collectors/details.ts
var readHwmon = async () => {
  const base = "/sys/class/hwmon";
  const chips = await readdir(base).catch(() => []);
  const sensors = await Promise.all(chips.map(async (entry) => {
    const chip = await readText(`${base}/${entry}/name`);
    if (!chip)
      return [];
    const inputs = (await readdir(`${base}/${entry}`).catch(() => [])).filter((name) => /^temp\d+_input$/.test(name));
    return Promise.all(inputs.map(async (input) => ({
      chip,
      label: await readText(`${base}/${entry}/${input.replace("_input", "_label")}`),
      value: await readText(`${base}/${entry}/${input}`)
    })));
  }));
  return sensors.flat();
};
var readLinuxDevices = async () => {
  const df = await readDf();
  const devices = new Map;
  if (!("ok" in df))
    return devices;
  for (const [mount, filesystem] of linuxDevices(df.stdout)) {
    const real = await realpath(filesystem).catch(() => filesystem);
    devices.set(mount, real.slice(real.lastIndexOf("/") + 1));
  }
  return devices;
};
var readLinuxProcesses = async () => {
  const processes = new Map;
  const pids = (await readdir("/proc").catch(() => [])).filter((name) => /^\d+$/.test(name));
  await Promise.all(pids.map(async (pid) => {
    const stat = await readText(`/proc/${pid}/stat`);
    const parsed = stat === null ? null : parseProcStat(stat);
    if (parsed)
      processes.set(Number(pid), parsed);
  }));
  return { at: performance.now(), processes };
};
var createDetailsCollector = (platform, helper) => {
  const io = createBaseline();
  const clock = () => performance.now();
  const afterburnerText = unhurried(async () => helper?.ask("afterburner") ?? null, AFTERBURNER_INTERVAL_MS, clock);
  const hwmon = unhurried(readHwmon, AFTERBURNER_INTERVAL_MS, clock);
  let previousProcesses = null;
  let devices = null;
  const speedsSince = (sample) => sample ? diskSpeeds(io.compare(sample, clock()), sample) : new Map;
  const programsSince = (sample, limitCores) => {
    const loads = processLoads(previousProcesses, sample, limitCores ?? os2.cpus().length);
    previousProcesses = sample;
    return busiestPrograms(loads);
  };
  return {
    sensors: async () => {
      if (platform === "win32" && helper) {
        const [counters, afterburner] = await Promise.all([helper.ask("io"), afterburnerText()]);
        return {
          speeds: speedsSince(counters === null ? null : parseHelperIo(counters)),
          cpuTemperature: parseAfterburner(afterburner ?? "", Date.now()).cpu
        };
      }
      if (platform === "linux") {
        devices ??= readLinuxDevices();
        const [names, counters, sensors] = await Promise.all([devices, readText("/proc/diskstats"), hwmon()]);
        const byDevice = speedsSince(counters === null ? null : parseDiskstats(counters, performance.now()));
        const speeds = new Map;
        for (const [mount, device] of names) {
          const speed = byDevice.get(device);
          if (speed)
            speeds.set(mount, speed);
        }
        return { speeds, cpuTemperature: cpuTemperature(sensors) };
      }
      return { speeds: new Map, cpuTemperature: null };
    },
    programs: async (limitCores) => {
      if (platform === "win32" && helper) {
        const text = await helper.ask("programs");
        const sample = text === null ? null : parseHelperPrograms(text);
        if (!sample)
          return helper.missing() ? unavailable("tool-missing", "powershell") : unavailable("failed");
        return programsSince(sample, limitCores);
      }
      if (platform === "linux") {
        const sample = await readLinuxProcesses();
        return sample.processes.size > 0 ? programsSince(sample, limitCores) : unavailable("failed");
      }
      if (platform === "darwin") {
        const result = await run(["/bin/ps", "ps"], ["-Aceo", "pcpu=,rss=,comm="]);
        if (!result.ok)
          return unavailable(result.missing ? "tool-missing" : "failed", "ps");
        const loads = parsePs(result.stdout, os2.cpus().length);
        return loads.length > 0 ? busiestPrograms(loads) : unavailable("failed");
      }
      return unavailable("unsupported");
    },
    reset: () => {
      io.reset();
      previousProcesses = null;
      devices = null;
    }
  };
};

// src/service/collectors/gpu.ts
import { readdir as readdir2 } from "node:fs/promises";

// src/service/collectors/parse-gpu.ts
var MIB2 = 1024 * 1024;
var NO_SENSORS = { temperature: null, power: null, powerLimit: null };
var percent = (value) => value === null || !Number.isFinite(value) ? null : Math.min(100, Math.max(0, value));
var numberOrNull = (text) => {
  if (text === undefined)
    return null;
  const value = Number(text.trim());
  return text.trim() !== "" && Number.isFinite(value) ? value : null;
};
var parseIoreg = (text) => {
  const devices = [];
  for (const block of text.split(/^\+-o /m).slice(1)) {
    const stats = /"PerformanceStatistics" = \{([^}]*)\}/.exec(block)?.[1];
    if (stats === undefined)
      continue;
    const read = (key) => {
      const match = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\%]/g, "\\$&")}"=(\\d+)`).exec(stats);
      return match?.[1] ? Number(match[1]) : null;
    };
    const model = /"model" = (?:"([^"]+)"|<"([^"]+)">)/.exec(block);
    const className = /^(\S+)/.exec(block)?.[1] ?? "GPU";
    devices.push({
      name: model?.[1] ?? model?.[2] ?? className,
      utilization: percent(read("Device Utilization %") ?? read("GPU Activity(%)")),
      memUsed: read("In use system memory") ?? read("vramUsedBytes"),
      memTotal: null,
      ...NO_SENSORS
    });
  }
  return devices;
};
var NVIDIA_QUERY = "name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit";
var parseNvidiaSmi = (text) => {
  const devices = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim())
      continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 7)
      continue;
    const powerLimit = numberOrNull(parts.pop());
    const power = numberOrNull(parts.pop());
    const temperature = numberOrNull(parts.pop());
    const total = numberOrNull(parts.pop());
    const used = numberOrNull(parts.pop());
    const utilization = numberOrNull(parts.pop());
    devices.push({
      name: parts.join(", ") || "NVIDIA GPU",
      utilization: percent(utilization),
      memUsed: used === null ? null : used * MIB2,
      memTotal: total === null ? null : total * MIB2,
      temperature,
      power,
      powerLimit
    });
  }
  return devices;
};
var parseAmdCards = (cards) => cards.filter((card) => card.vendor?.trim() === "0x1002" && card.busy !== null).map((card) => ({
  name: `AMD GPU (${card.card})`,
  utilization: percent(numberOrNull(card.busy ?? undefined)),
  memUsed: numberOrNull(card.vramUsed ?? undefined),
  memTotal: numberOrNull(card.vramTotal ?? undefined),
  temperature: milliDegrees(card.temperature),
  power: microWatts(card.power),
  powerLimit: null
}));

// src/service/collectors/gpu.ts
var NVIDIA_ARGS = [`--query-gpu=${NVIDIA_QUERY}`, "--format=csv,noheader,nounits"];
var found = (devices) => devices.length > 0 ? { status: "ok", devices } : unavailable("no-device");
var readNvidia = async (commands, env) => {
  const result = await run(commands, NVIDIA_ARGS, undefined, env);
  if (!result.ok)
    return { missing: result.missing };
  return { devices: parseNvidiaSmi(result.stdout) };
};
var STREAM_BELOW_MS = 1000;
var FASTEST_STREAM_MS = 100;
var STALE_MS = 3000;
var RESTART_MS = 30000;
var createNvidiaReader = (commands, env) => {
  const now = () => performance.now();
  const once = unhurried(() => readNvidia(commands, env), COSTLY_INTERVAL_MS, now);
  let running = null;
  const latest = new Map;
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
      if (running && running.every !== every)
        stop();
      const fresh = [...latest].filter(([, card]) => now() - card.at < STALE_MS).sort(([left], [right]) => Number(left) - Number(right));
      if (fresh.length > 0)
        return { devices: fresh.flatMap(([, card]) => card.devices) };
      const single = await once();
      if ("devices" in single && single.devices.length > 0 && (!running || running.feed.ended() && now() - running.startedAt >= RESTART_MS)) {
        const args = [`--query-gpu=index,${NVIDIA_QUERY}`, "--format=csv,noheader,nounits", "-lms", String(every)];
        running = {
          every,
          startedAt: now(),
          feed: stream(commands, args, (line) => {
            const comma = line.indexOf(",");
            const devices = parseNvidiaSmi(line.slice(comma + 1));
            if (comma > 0 && devices.length > 0)
              latest.set(line.slice(0, comma).trim(), { devices, at: now() });
          }, env)
        };
      }
      return single;
    },
    stop
  };
};
var readAmdCards = async () => {
  const entries = await readdir2("/sys/class/drm").catch(() => []);
  const cards = entries.filter((name) => /^card\d+$/.test(name));
  return Promise.all(cards.map(async (card) => {
    const base = `/sys/class/drm/${card}/device`;
    const [monitor] = await readdir2(`${base}/hwmon`).catch(() => []);
    const sensors = monitor ? `${base}/hwmon/${monitor}` : null;
    const [vendor, busy, vramUsed, vramTotal, temperature, power] = await Promise.all([
      readText(`${base}/vendor`),
      readText(`${base}/gpu_busy_percent`),
      readText(`${base}/mem_info_vram_used`),
      readText(`${base}/mem_info_vram_total`),
      sensors ? readText(`${sensors}/temp1_input`) : null,
      sensors ? readText(`${sensors}/power1_average`) : null
    ]);
    return { card, vendor, busy, vramUsed, vramTotal, temperature, power };
  }));
};
var createGpuCollector = (platform, helper) => {
  if (platform === "darwin") {
    const ioreg = unhurried(() => run(["/usr/sbin/ioreg", "ioreg"], ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"]), COSTLY_INTERVAL_MS, () => performance.now());
    return {
      read: async () => {
        const result = await ioreg();
        if (!result.ok)
          return unavailable(result.missing ? "tool-missing" : "failed", "ioreg");
        return found(parseIoreg(result.stdout));
      },
      stop: () => {
        return;
      }
    };
  }
  if (platform === "linux") {
    const reader = createNvidiaReader(["nvidia-smi", "/usr/bin/nvidia-smi"]);
    return {
      read: async (intervalMs = SAMPLE_INTERVAL_MS) => {
        const nvidia = await reader.read(intervalMs);
        if ("devices" in nvidia && nvidia.devices.length > 0)
          return { status: "ok", devices: nvidia.devices };
        const amd = parseAmdCards(await readAmdCards());
        if (amd.length > 0)
          return { status: "ok", devices: amd };
        if ("missing" in nvidia && !nvidia.missing)
          return unavailable("failed", "nvidia-smi");
        return unavailable("no-device");
      },
      stop: reader.stop
    };
  }
  if (platform === "win32" && helper) {
    const reader = createNvidiaReader(NVIDIA_SMI_WIN32, nvidiaEnv());
    const baseline = createBaseline();
    const afterburnerText = unhurried(() => helper.ask("afterburner"), AFTERBURNER_INTERVAL_MS, () => performance.now());
    let useNvidia = true;
    let nvidiaWorks = false;
    return {
      read: async (intervalMs = SAMPLE_INTERVAL_MS) => {
        if (useNvidia) {
          const nvidia = await reader.read(intervalMs);
          if ("devices" in nvidia && nvidia.devices.length > 0) {
            nvidiaWorks = true;
            return { status: "ok", devices: nvidia.devices };
          }
          if (nvidiaWorks)
            return unavailable("failed", "nvidia-smi");
          if ("missing" in nvidia && nvidia.missing)
            useNvidia = false;
        }
        const [counters, afterburner] = await Promise.all([helper.ask("gpu"), afterburnerText()]);
        const sample = counters === null ? null : parseHelperGpu(counters);
        if (!sample)
          return helper.missing() ? unavailable("tool-missing", "powershell") : unavailable("failed");
        const devices = windowsGpus(baseline.compare(sample, performance.now()), sample);
        return found(withAfterburner(devices, parseAfterburner(afterburner ?? "", Date.now())));
      },
      stop: () => {
        useNvidia = true;
        nvidiaWorks = false;
        reader.stop();
        baseline.reset();
      }
    };
  }
  return { read: async () => unavailable("unsupported"), stop: () => {
    return;
  } };
};

// src/service/env.ts
import { existsSync } from "node:fs";
import { readFile as readFile2 } from "node:fs/promises";
var currentPlatform = () => {
  const value = process.platform;
  return value === "darwin" || value === "linux" || value === "win32" ? value : "other";
};
var CONTAINER_CGROUP = /(docker|kubepods|containerd|libpod|lxc)/;
var looksLikeContainer = (input) => input.dockerenv || input.containerenv || CONTAINER_CGROUP.test(input.initCgroup ?? "");
var detectContainer = async (platform) => {
  if (platform !== "linux")
    return false;
  const initCgroup = await readFile2("/proc/1/cgroup", "utf8").catch(() => null);
  return looksLikeContainer({
    dockerenv: existsSync("/.dockerenv"),
    containerenv: existsSync("/run/.containerenv"),
    initCgroup
  });
};

// src/service/chosen-pace.ts
var CHECK_MS = 2000;
var TIMEOUT_MS = 500;
var readSavedPace = async (env) => {
  const base = env.OPENCHAMBER_HOST_CALLBACK_URL;
  if (!base)
    return null;
  try {
    const response = await fetch(`${base.replace(/\/+$/, "")}/service/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.OPENCHAMBER_SERVICE_TOKEN ?? ""}` },
      body: JSON.stringify({ method: "settings.read", input: {} }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!response.ok)
      return null;
    const body = await response.json();
    let value = body;
    for (const key of ["result", "settings", INTERVAL_SETTING]) {
      if (typeof value !== "object" || value === null)
        return null;
      value = Reflect.get(value, key);
    }
    return typeof value === "string" ? intervalFrom(value) : null;
  } catch {
    return null;
  }
};
var createChosenPace = (readSaved, now) => {
  const asking = new Map;
  let saved = null;
  let checkedAt = -Infinity;
  let checking = null;
  return async (asked) => {
    const at = now();
    const isNew = !asking.has(asked);
    asking.set(asked, at);
    for (const [pace, last] of asking)
      if (at - last > 2 * pace + 1000)
        asking.delete(pace);
    if (isNew || at - checkedAt >= CHECK_MS) {
      checkedAt = at;
      checking ??= readSaved().then((value) => {
        saved = value ?? saved;
      }).finally(() => {
        checking = null;
      });
    }
    if (checking)
      await checking;
    return saved ?? Math.min(...asking.keys());
  };
};

// src/service/sampler.ts
var PRIME_MS = 500;
var SHORTEST_PAUSE_MS = 10;
var freshSource = () => ({ value: unavailable("failed"), lastGood: null, failures: 0, retryAt: 0 });
var settle = (source, result, now) => {
  if (result.status === "ok") {
    source.value = result;
    source.lastGood = result;
    source.failures = 0;
    source.retryAt = 0;
    return;
  }
  if (result.reason === "failed") {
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
var safely = async (read) => {
  try {
    return await read();
  } catch {
    return unavailable("failed");
  }
};
var due = (source, now) => source.retryAt <= now;
var createSampler = (deps) => {
  let generation = 0;
  let active = false;
  let lastRequest = 0;
  let interval = SAMPLE_INTERVAL_MS;
  let cancelTimer = null;
  let first = null;
  let snapshot = null;
  let cpu = freshSource();
  let memory = freshSource();
  let gpu = freshSource();
  let disks = freshSource();
  let disksDueAt = 0;
  let cpuHistory = [];
  let memoryHistory = [];
  let gpuHistory = [];
  let diskHistory = [];
  let pointDueAt = 0;
  let detailsUntil = 0;
  let programs = freshSource();
  let programsRead = false;
  let programsDueAt = 0;
  let programsBusy = false;
  let speeds = new Map;
  let temperature = null;
  let sensorsBusy = false;
  const clearDetails = () => {
    programs = freshSource();
    programsRead = false;
    programsDueAt = 0;
    speeds = new Map;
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
  const readDetails = (current, now) => {
    if (now >= detailsUntil) {
      if (programsRead || speeds.size > 0 || temperature !== null)
        clearDetails();
      return;
    }
    if (!sensorsBusy) {
      sensorsBusy = true;
      deps.details.sensors().then((reading) => {
        if (current !== generation)
          return;
        speeds = reading.speeds;
        temperature = reading.cpuTemperature;
      }, () => {
        return;
      }).finally(() => {
        sensorsBusy = false;
      });
    }
    if (!programsBusy && now >= programsDueAt && due(programs, now)) {
      programsBusy = true;
      programsDueAt = programsRead ? now + programsInterval(interval) - interval / 2 : now;
      safely(() => deps.details.programs(cpu.value.status === "ok" ? cpu.value.limitCores : null)).then((result) => {
        if (current !== generation)
          return;
        settle(programs, result, deps.now());
        programsRead = true;
      }).finally(() => {
        programsBusy = false;
      });
    }
  };
  const tick = async (current) => {
    const now = deps.now();
    readDetails(current, now);
    const readDisks = due(disks, now) && now >= disksDueAt;
    const [cpuResult, memoryResult, gpuResult, diskResult] = await Promise.all([
      due(cpu, now) ? safely(deps.cpuMem.cpu) : null,
      due(memory, now) ? safely(deps.cpuMem.memory) : null,
      due(gpu, now) ? safely(() => deps.gpu.read(interval)) : null,
      readDisks ? safely(deps.disks) : null
    ]);
    if (current !== generation)
      return;
    const settledAt = deps.now();
    if (cpuResult)
      settle(cpu, cpuResult, settledAt);
    if (memoryResult)
      settle(memory, memoryResult, settledAt);
    if (gpuResult)
      settle(gpu, gpuResult, settledAt);
    if (diskResult) {
      settle(disks, Array.isArray(diskResult) ? { status: "ok", items: diskResult, sampledAt: settledAt } : diskResult, settledAt);
      disksDueAt = settledAt + DISK_INTERVAL_MS;
    }
    const cpuNow = cpu.value.status === "ok" ? cpu.value.total : null;
    const gpuNow = busiestGpu(gpu.value);
    if (settledAt >= pointDueAt) {
      const { every, length } = historyShape(interval);
      pointDueAt = Math.max(pointDueAt + every, settledAt + every / 2);
      const add = (history, value) => [...history, value].slice(-length);
      cpuHistory = add(cpuHistory, cpuNow);
      memoryHistory = add(memoryHistory, memoryPercent(memory.value));
      gpuHistory = add(gpuHistory, gpuNow);
      diskHistory = add(diskHistory, speeds.size > 0 ? [...speeds.values()].reduce((sum, speed) => sum + speed.read + speed.write, 0) : null);
    }
    snapshot = {
      sampledAt: settledAt,
      environment: { platform: deps.platform, container: deps.container },
      cpu: cpu.value.status === "ok" ? { ...cpu.value, temperature } : cpu.value,
      memory: memory.value,
      gpus: gpu.value,
      disks: disks.value,
      diskSpeeds: Object.fromEntries(speeds),
      programs: programsRead ? programs.value : null,
      history: { cpu: cpuHistory, memory: memoryHistory, gpu: gpuHistory, disk: diskHistory }
    };
  };
  const loop = (current, beatAt = deps.now() + interval) => {
    cancelTimer = deps.schedule(() => {
      cancelTimer = null;
      if (current !== generation)
        return;
      if (deps.now() - lastRequest >= IDLE_STOP_MS) {
        stop();
        return;
      }
      tick(current).finally(() => {
        if (current === generation)
          loop(current, Math.max(beatAt + interval, deps.now() + SHORTEST_PAUSE_MS));
      });
    }, beatAt - deps.now());
  };
  const changePace = (ms) => {
    if (ms === interval)
      return;
    interval = ms;
    cpuHistory = [];
    memoryHistory = [];
    gpuHistory = [];
    diskHistory = [];
    pointDueAt = 0;
    if (!cancelTimer)
      return;
    cancelTimer();
    loop(generation);
  };
  const start = () => {
    active = true;
    const current = generation;
    return (async () => {
      await deps.cpuMem.prime().catch(() => {
        return;
      });
      await deps.wait(PRIME_MS);
      if (current !== generation)
        return;
      await tick(current);
      if (current === generation)
        loop(current);
    })();
  };
  return {
    stats: async (details = false, intervalMs = SAMPLE_INTERVAL_MS) => {
      lastRequest = deps.now();
      changePace(intervalMs);
      if (details)
        detailsUntil = lastRequest + Math.max(DETAILS_STOP_MS, 3 * interval);
      if (!active)
        first = start();
      if (first)
        await first;
      if (!snapshot)
        throw new Error("Sampling stopped before the first reading.");
      return { ...snapshot, interval, nextIn: Math.min(interval, Math.max(0, snapshot.sampledAt + interval - deps.now())) };
    },
    stop,
    running: () => active
  };
};

// src/service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!port || !token) {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
var platform = currentPlatform();
var container = await detectContainer(platform);
var now = () => Date.now();
var helper = platform === "win32" ? createHelper() : null;
var chosenPace = createChosenPace(() => readSavedPace(process.env), now);
var sampler = createSampler({
  now,
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  platform,
  container,
  cpuMem: createCpuMemCollector(platform, container, now),
  gpu: createGpuCollector(platform, helper),
  disks: () => readDisks(platform, container, helper),
  details: createDetailsCollector(platform, helper),
  stopHelpers: () => helper?.stop()
});
var send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};
var server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    send(res, 401, { error: "unauthorized" });
    return;
  }
  const { pathname, searchParams } = new URL(req.url ?? "/", "http://127.0.0.1");
  if (pathname === "/health") {
    send(res, 200, { ok: true });
    return;
  }
  if (pathname === "/stats" && req.method === "GET") {
    chosenPace(intervalFrom(searchParams.get("interval"))).then((interval) => sampler.stats(searchParams.get("details") === "1", interval)).then((stats) => send(res, 200, stats), () => send(res, 503, { error: "not-ready" }));
    return;
  }
  send(res, 404, { error: "not-found" });
});
var shutdown = () => {
  sampler.stop();
  server.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
server.listen(port, "127.0.0.1");
