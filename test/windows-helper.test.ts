import { describe, expect, test } from 'bun:test';

import { parseHelperDisks, parseHelperIo, parseHelperPrograms } from '../src/service/collectors/parse-windows.ts';
import { createHelper } from '../src/service/collectors/windows.ts';

describe.if(process.platform === 'win32')('the real Windows helper', () => {
  test('answers, survives a question it cannot answer, and starts again after a stop', async () => {
    const helper = createHelper(60_000);
    const [disks, io, programs, afterburner] = await Promise.all([
      helper.ask('disks'), helper.ask('io'), helper.ask('programs'), helper.ask('afterburner'),
    ]);
    expect(parseHelperDisks(disks ?? '')?.some((disk) => disk.mount === 'C:')).toBe(true);
    expect(parseHelperIo(io ?? '')?.disks.has('C:')).toBe(true);
    expect([...parseHelperPrograms(programs ?? '')?.processes.values() ?? []].some((process) => /^bun/i.test(process.name))).toBe(true);
    // `null` where Afterburner does not run.
    expect(afterburner === null || afterburner.startsWith('time,') || afterburner === '').toBe(true);

    const cut = helper.ask('disks');
    helper.stop();
    expect(await cut).toBeNull();
    expect(parseHelperDisks(await helper.ask('disks') ?? '')).not.toBeNull();
    helper.stop();
  }, 90_000);
});
