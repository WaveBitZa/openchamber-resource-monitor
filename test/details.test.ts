import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { linuxDevices } from '../src/service/collectors/parse-disks.ts';
import { cpuTemperature, microWatts, milliDegrees } from '../src/service/collectors/parse-hwmon.ts';
import { diskSpeeds, parseDiskstats } from '../src/service/collectors/parse-io.ts';
import { busiestPrograms, parseProcStat, parsePs, processLoads, type ProcessSample } from '../src/service/collectors/parse-programs.ts';
import {
  parseAfterburner,
  parseHelperDisks,
  parseHelperGpu,
  parseHelperIo,
  parseHelperPrograms,
  windowsGpus,
  withAfterburner,
} from '../src/service/collectors/parse-windows.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').trimEnd();
const MIB = 1024 * 1024;

describe('Windows helper answers', () => {
  test('drives: a label may be empty or hold a comma', () => {
    const disks = parseHelperDisks(fixture('windows-drives.txt'));
    expect(disks?.map((disk) => [disk.mount, disk.label])).toEqual([['C:', null], ['E:', 'Data, old'], ['F:', 'Bilder für später']]);
    expect(disks?.[0]).toEqual({ mount: 'C:', label: null, used: 1023417511936 - 58719498240, total: 1023417511936 });
    expect(parseHelperDisks('')).toBeNull();
    expect(parseHelperDisks('Z:,0,0,Empty reader')).toBeNull();
  });

  test('disk counters', () => {
    const sample = parseHelperIo(fixture('windows-io.txt'));
    expect([...sample?.disks.keys() ?? []].sort()).toEqual(['C:', 'E:', 'F:', 'G:']);
    expect(sample?.disks.get('C:')).toEqual({ read: 9111770147840, write: 2859484687360 });
    expect(parseHelperIo('c:,1,2')).toBeNull();
    expect(parseHelperIo('')).toBeNull();
  });

  test('programs: real names, no Idle and no total', () => {
    const sample = parseHelperPrograms(fixture('windows-programs.txt'));
    expect([...sample?.processes.values() ?? []].map((process) => process.name))
      .toEqual(['brave', 'brave', 'node', 'Memory Compression', 'svchost', 'svchost']);
    expect(sample?.processes.get(1008)).toEqual({ name: 'node', cpuMs: 2140.625, memory: 17993728 });
    expect(parseHelperPrograms('')).toBeNull();
    expect(parseHelperPrograms('time,1')).toBeNull();
  });

  test('GPU: load between two answers, summed per adapter', () => {
    const before = parseHelperGpu(fixture('windows-gpu-1.txt'));
    const after = parseHelperGpu(fixture('windows-gpu-2.txt'));
    if (!before || !after) throw new Error('fixture');
    const [idle, busy] = windowsGpus(before, after);
    const elapsed = 134432028866263147 - 134432028844520814;
    expect(idle?.name).toBe('GPU 1');
    expect(idle?.utilization).toBeCloseTo((681 / elapsed) * 100, 5);
    expect(idle?.memUsed).toBe(0);
    expect(busy?.utilization).toBeCloseTo(((138574 + 371 + 34376 + 421) / elapsed) * 100, 5);
    expect(busy?.memUsed).toBe(1959817216);
    // One answer alone has no load yet, which is not 0.
    expect(windowsGpus(null, after)[0]?.utilization).toBeNull();
    expect(parseHelperGpu('nonsense')).toBeNull();
    expect(windowsGpus(before, { time: after.time, engines: new Map(), memory: new Map() })).toEqual([]);
  });

  test('GPU: capped at 100, an engine without a baseline adds nothing', () => {
    const engine = (pid: number) => `pid_${pid}_luid_0x0_0x1_phys_0_eng_0_engtype_3d`;
    const devices = windowsGpus(
      { time: 0, engines: new Map([[engine(1), 0], [engine(2), 0]]), memory: new Map() },
      { time: 100, engines: new Map([[engine(1), 80], [engine(2), 70], [engine(3), 9_999]]), memory: new Map([['luid_0x0_0x1_phys_0', 5]]) },
    );
    expect(devices).toEqual([{ name: 'GPU', utilization: 100, memUsed: 5, memTotal: null, temperature: null, power: null, powerLimit: null }]);
  });
});

describe('MSI Afterburner', () => {
  const at = 1798729284_000;

  test('processor and graphics card', () => {
    expect(parseAfterburner(fixture('windows-afterburner.txt'), at)).toEqual({ cpu: 63.125, gpus: [{ temperature: 42, power: 17.756 }] });
  });

  test('without a row for the whole processor, its hottest core', () => {
    expect(parseAfterburner('time,100|128,0,50|128,1,58.5', 100_000).cpu).toBe(58.5);
  });

  test('not running, hanging, or sensors that do not answer: nothing, never a wrong number', () => {
    const nothing = { cpu: null, gpus: [] };
    expect(parseAfterburner('', at)).toEqual(nothing);
    expect(parseAfterburner(fixture('windows-afterburner.txt'), at + 3_600_000)).toEqual(nothing);
    expect(parseAfterburner('time,100|0,0,3.402823E+38|128,4294967295,3.402823E+38|97,0,0', 100_000))
      .toEqual({ cpu: null, gpus: [{ temperature: null, power: null }] });
  });

  test('fills in one card, and leaves several alone', () => {
    const card = { name: 'GPU 1', utilization: 5, memUsed: 9, memTotal: null, temperature: null, power: null, powerLimit: null };
    const spare = { ...card, name: 'GPU 2', memUsed: 0 };
    const reading = { cpu: null, gpus: [{ temperature: 42, power: 18 }] };
    expect(withAfterburner([card, spare], reading)).toEqual([{ ...card, temperature: 42, power: 18 }, spare]);
    const two = [card, { ...spare, memUsed: 3 }];
    expect(withAfterburner(two, reading)).toEqual(two);
    expect(withAfterburner([card], { cpu: null, gpus: [] })).toEqual([card]);
  });
});

describe('disk speeds', () => {
  test('bytes per second between two readings', () => {
    const speeds = diskSpeeds(
      { at: 1_000, disks: new Map([['C:', { read: 0, write: 10 }], ['D:', { read: 500, write: 0 }]]) },
      { at: 3_000, disks: new Map([['C:', { read: 4096, write: 10 }], ['D:', { read: 5, write: 0 }], ['E:', { read: 9, write: 9 }]]) },
    );
    // D: went backwards (another disk took the letter), E: has no baseline.
    expect([...speeds]).toEqual([['C:', { read: 2048, write: 0 }]]);
    expect(diskSpeeds(null, { at: 1, disks: new Map() }).size).toBe(0);
  });

  test('/proc/diskstats counts sectors of 512 bytes', () => {
    const text = [
      ' 259       0 nvme0n1 85812 10 5000 1000 90000 20 7000 2000 0 1 2 0 0 0 0 0 0',
      ' 259       1 nvme0n1p1 100 0 8 1 1 0 2 0 0 1 1 0 0 0 0 0 0',
      '',
    ].join('\n');
    expect(parseDiskstats(text, 7)).toEqual({
      at: 7,
      disks: new Map([['nvme0n1', { read: 5000 * 512, write: 7000 * 512 }], ['nvme0n1p1', { read: 8 * 512, write: 2 * 512 }]]),
    });
  });

  test('which device carries which mount', () => {
    expect([...linuxDevices(readFileSync(new URL('./fixtures/linux-df.txt', import.meta.url), 'utf8'))])
      .toEqual([['/', '/dev/md2'], ['/boot', '/dev/md1']]);
  });
});

describe('programs', () => {
  const sample = (at: number, rows: [number, string, number, number][]): ProcessSample =>
    ({ at, processes: new Map(rows.map(([pid, name, cpuMs, memory]) => [pid, { name, cpuMs, memory }])) });

  test('load of the whole machine, processes of one program together', () => {
    const loads = processLoads(
      sample(0, [[1, 'brave', 100, 5], [2, 'brave', 0, 5], [3, 'node', 50, 1]]),
      sample(2_000, [[1, 'brave', 500, 5], [2, 'brave', 400, 5], [3, 'node', 50, 100]]),
      4,
    );
    expect(busiestPrograms(loads)).toEqual({
      status: 'ok',
      byCpu: [{ name: 'brave', count: 2, cpu: 10, memory: 10 }, { name: 'node', count: 1, cpu: 0, memory: 100 }],
      byMemory: [{ name: 'node', count: 1, cpu: 0, memory: 100 }, { name: 'brave', count: 2, cpu: 10, memory: 10 }],
    });
  });

  test('a reused process id does not count backwards', () => {
    const loads = processLoads(sample(0, [[1, 'old', 9_000, 1]]), sample(1_000, [[1, 'new', 100, 1]]), 1);
    expect(loads).toEqual([{ name: 'new', cpu: 10, memory: 1 }]);
  });

  test('the first reading knows the memory and not the load', () => {
    const stats = busiestPrograms(processLoads(null, sample(0, [[1, 'node', 5, 7]]), 8));
    expect(stats.byCpu).toEqual([]);
    expect(stats.byMemory).toEqual([{ name: 'node', count: 1, cpu: null, memory: 7 }]);
  });

  test('five at most', () => {
    const loads = Array.from({ length: 9 }, (_, index) => ({ name: `p${index}`, cpu: index, memory: index }));
    expect(busiestPrograms(loads).byCpu.map((program) => program.name)).toEqual(['p8', 'p7', 'p6', 'p5', 'p4']);
  });

  test('/proc/<pid>/stat with spaces and brackets in the name', () => {
    const stat = '4242 (tmux: server (1)) S 1 4242 4242 0 -1 4194560 900 0 0 0 150 50 0 0 20 0 1 0 12345 9000000 1500 18446744073709551615 1 1';
    expect(parseProcStat(stat)).toEqual({ name: 'tmux: server (1)', cpuMs: 2_000, memory: 1500 * 4096 });
    expect(parseProcStat('')).toBeNull();
    expect(parseProcStat('1 (x) S 1')).toBeNull();
  });

  test('macOS ps: percent of one core becomes percent of the machine', () => {
    const text = '  12.5  204800 WindowServer\n 150,0  102400 Google Chrome Helper (Renderer)\n   0.0       0 kernel_task\nbroken\n';
    expect(parsePs(text, 10)).toEqual([
      { name: 'WindowServer', cpu: 1.25, memory: 200 * MIB },
      { name: 'Google Chrome Helper (Renderer)', cpu: 15, memory: 100 * MIB },
      { name: 'kernel_task', cpu: 0, memory: 0 },
    ]);
  });
});

describe('Linux sensors', () => {
  test('the whole processor before its single sensors', () => {
    expect(cpuTemperature([
      { chip: 'nvme\n', label: 'Composite\n', value: '80000\n' },
      { chip: 'k10temp\n', label: 'Tctl\n', value: '61250\n' },
      { chip: 'k10temp\n', label: 'Tccd1\n', value: '70000\n' },
    ])).toBe(61.25);
  });

  test('no name for the whole: the hottest; no processor chip: nothing', () => {
    expect(cpuTemperature([
      { chip: 'cpu_thermal', label: null, value: '48000' },
      { chip: 'cpu_thermal', label: null, value: '51000' },
    ])).toBe(51);
    expect(cpuTemperature([{ chip: 'acpitz', label: null, value: '30000' }])).toBeNull();
    expect(cpuTemperature([{ chip: 'coretemp', label: 'Package id 0', value: null }])).toBeNull();
  });

  test('raw units', () => {
    expect(milliDegrees('45500\n')).toBe(45.5);
    expect(milliDegrees('-128000')).toBeNull();
    expect(microWatts('23000000')).toBe(23);
    expect(microWatts(null)).toBeNull();
  });
});
