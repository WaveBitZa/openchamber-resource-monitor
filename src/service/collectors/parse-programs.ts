// Pure: from process lists to the busiest programs.

import { PROGRAMS_SHOWN, type Program, type ProgramStats } from '../../shared/stats.ts';

/** Processor time each process has used so far, at one moment. */
export type ProcessSample = {
  at: number;
  processes: Map<number, { name: string; cpuMs: number; memory: number }>;
};

/** Processes with the load already worked out, as `ps` gives it on macOS. */
export type ProcessLoad = { name: string; cpu: number | null; memory: number };

/** Load per process between two samples, in percent of `cores`. New processes count from their start. */
export const processLoads = (before: ProcessSample | null, after: ProcessSample, cores: number): ProcessLoad[] => {
  const elapsed = before ? after.at - before.at : 0;
  return [...after.processes].map(([pid, process]) => {
    const earlier = before?.processes.get(pid);
    // A reused pid carries another program, whose time started again at 0.
    const base = earlier && earlier.name === process.name && earlier.cpuMs <= process.cpuMs ? earlier.cpuMs : 0;
    return {
      name: process.name,
      cpu: elapsed > 0 && cores > 0 ? Math.min(100, ((process.cpuMs - base) / elapsed / cores) * 100) : null,
      memory: process.memory,
    };
  });
};

/** Processes of one program together, the way people know them: a browser is one row, not thirty. */
export const busiestPrograms = (loads: ProcessLoad[], shown = PROGRAMS_SHOWN): ProgramStats => {
  const programs = new Map<string, Program>();
  for (const load of loads) {
    const program = programs.get(load.name) ?? { name: load.name, count: 0, cpu: null, memory: 0 };
    program.count += 1;
    program.memory += load.memory;
    if (load.cpu !== null) program.cpu = Math.min(100, (program.cpu ?? 0) + load.cpu);
    programs.set(load.name, program);
  }
  const all = [...programs.values()];
  const byName = (left: Program, right: Program) => left.name.localeCompare(right.name);
  return {
    status: 'ok',
    byCpu: all.filter((program) => program.cpu !== null)
      .sort((left, right) => (right.cpu ?? 0) - (left.cpu ?? 0) || byName(left, right)).slice(0, shown),
    byMemory: [...all].sort((left, right) => right.memory - left.memory || byName(left, right)).slice(0, shown),
  };
};

/**
 * Linux `/proc/<pid>/stat`. The name stands in brackets and may itself hold
 * spaces and brackets, so the fields count from the last one. Ticks are 1/100 s
 * on every Linux that runs Node.
 */
export const parseProcStat = (stat: string, pageSize = 4096): { name: string; cpuMs: number; memory: number } | null => {
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const user = Number(fields[11]);
  const system = Number(fields[12]);
  const pages = Number(fields[21]);
  if (![user, system, pages].every(Number.isFinite)) return null;
  return { name: stat.slice(open + 1, close), cpuMs: (user + system) * 10, memory: Math.max(0, pages) * pageSize };
};

/** macOS `ps -Aceo pcpu=,rss=,comm=`: percent of one core, KiB, name. */
export const parsePs = (text: string, cores: number): ProcessLoad[] => {
  const loads: ProcessLoad[] = [];
  for (const line of text.split(/\r?\n/)) {
    // A German macOS writes 1,5.
    const match = /^\s*(\d+(?:[.,]\d+)?)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match?.[1] || !match[3]) continue;
    loads.push({
      name: match[3],
      cpu: cores > 0 ? Math.min(100, Number(match[1].replace(',', '.')) / cores) : null,
      memory: Number(match[2]) * 1024,
    });
  }
  return loads;
};
