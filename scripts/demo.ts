// Invented values for the pictures in the README: no real machine, disk or program list.
import type { Stats } from '../src/shared/stats.ts';

const GIB = 1024 ** 3;
const wave = (length: number, middle: number, swing: number, step: number): number[] =>
  Array.from({ length }, (_, index) => Math.max(0, middle + swing * Math.sin(index / step) + swing * 0.5 * Math.sin(index / (step * 0.37))));

export const demoStats = (now: number): Stats => ({
  sampledAt: now,
  interval: 2_000,
  nextIn: 2_000,
  environment: { platform: 'win32', container: false },
  cpu: {
    status: 'ok', total: 42, cores: 16, limitCores: null, load: null, temperature: 61, model: 'AMD Ryzen 7 7700X 8-Core Processor',
    perCore: [78, 64, 71, 22, 55, 48, 83, 17, 39, 28, 61, 12, 33, 25, 30, 6],
  },
  memory: { status: 'ok', used: 19.6 * GIB, total: 32 * GIB, swapUsed: null, swapTotal: null },
  gpus: {
    status: 'ok',
    devices: [{ name: 'NVIDIA GeForce RTX 4070', utilization: 23, memUsed: 4.9 * GIB, memTotal: 12 * GIB, temperature: 48, power: 64, powerLimit: 200 }],
  },
  disks: {
    status: 'ok', sampledAt: now,
    items: [
      { mount: 'C:', label: 'Windows', used: 612 * GIB, total: 931 * GIB },
      { mount: 'D:', label: 'Projects', used: 1565 * GIB, total: 1863 * GIB },
      { mount: 'E:', label: 'Archive', used: 3561 * GIB, total: 3726 * GIB },
    ],
  },
  diskSpeeds: { 'C:': { read: 38.4 * 1024 ** 2, write: 12.7 * 1024 ** 2 }, 'D:': { read: 4.1 * 1024 ** 2, write: 0.6 * 1024 ** 2 }, 'E:': { read: 0, write: 0 } },
  programs: {
    status: 'ok',
    byCpu: [
      { name: 'node', count: 6, cpu: 14.2, memory: 1.9 * GIB },
      { name: 'cargo', count: 1, cpu: 9.6, memory: 0.6 * GIB },
      { name: 'opencode', count: 1, cpu: 6.1, memory: 1.2 * GIB },
      { name: 'chrome', count: 24, cpu: 3.3, memory: 2.8 * GIB },
      { name: 'Code', count: 11, cpu: 1.8, memory: 1.6 * GIB },
    ],
    byMemory: [
      { name: 'chrome', count: 24, cpu: 3.3, memory: 2.8 * GIB },
      { name: 'node', count: 6, cpu: 14.2, memory: 1.9 * GIB },
      { name: 'Code', count: 11, cpu: 1.8, memory: 1.6 * GIB },
      { name: 'opencode', count: 1, cpu: 6.1, memory: 1.2 * GIB },
      { name: 'cargo', count: 1, cpu: 9.6, memory: 0.6 * GIB },
    ],
  },
  history: {
    cpu: [...wave(59, 40, 14, 6), 42],
    memory: [...wave(59, 60, 1.5, 11), 61],
    gpu: [...wave(59, 14, 13, 4), 23],
    disk: wave(60, 34, 26, 3).map((value) => value * 1024 ** 2),
  },
});
