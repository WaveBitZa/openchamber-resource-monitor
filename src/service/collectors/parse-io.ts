// Pure: reading and writing speed from two counter readings.

import type { DiskSpeed } from '../../shared/stats.ts';

/** Bytes read and written so far, by drive or device; `at` in milliseconds. */
export type IoSample = { at: number; disks: Map<string, { read: number; write: number }> };

export const diskSpeeds = (before: IoSample | null, after: IoSample): Map<string, DiskSpeed> => {
  const speeds = new Map<string, DiskSpeed>();
  const seconds = before ? (after.at - before.at) / 1000 : 0;
  if (!before || seconds <= 0) return speeds;
  for (const [name, now] of after.disks) {
    const earlier = before.disks.get(name);
    // A counter that went backwards belongs to another disk under the same name.
    if (!earlier || now.read < earlier.read || now.write < earlier.write) continue;
    speeds.set(name, { read: (now.read - earlier.read) / seconds, write: (now.write - earlier.write) / seconds });
  }
  return speeds;
};

/** Linux `/proc/diskstats`: sectors are always 512 bytes there, whatever the disk uses. */
export const parseDiskstats = (text: string, at: number): IoSample => {
  const disks: IoSample['disks'] = new Map();
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const name = fields[2];
    const read = Number(fields[5]);
    const write = Number(fields[9]);
    if (!name || !Number.isFinite(read) || !Number.isFinite(write)) continue;
    disks.set(name, { read: read * 512, write: write * 512 });
  }
  return { at, disks };
};
