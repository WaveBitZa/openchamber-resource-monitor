import { describe, expect, test } from 'bun:test';

import { createBaseline, unhurried } from '../src/service/collectors/pace.ts';

describe('unhurried', () => {
  test('shares one answer between fast questions and never waits for the next', async () => {
    let clock = 0;
    let asked = 0;
    let finish: (() => void) | null = null;
    const read = unhurried(() => {
      asked += 1;
      const value = asked;
      return asked === 1 ? Promise.resolve(value) : new Promise<number>((resolve) => { finish = () => resolve(value); });
    }, 500, () => clock);
    expect(await read()).toBe(1);
    clock = 400;
    expect(await read()).toBe(1);
    expect(asked).toBe(1);
    clock = 600;
    expect(await read()).toBe(1);
    expect(asked).toBe(2);
    expect(await read()).toBe(1);
    expect(asked).toBe(2);
    const done: unknown = finish;
    if (typeof done === 'function') done();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await read()).toBe(2);
  });

  test('at a calm pace every answer is a new one', async () => {
    let clock = 0;
    let asked = 0;
    const read = unhurried(async () => ++asked, 500, () => clock);
    for (const expected of [1, 2, 3]) {
      expect(await read()).toBe(expected);
      clock += 2_000;
    }
  });
});

describe('baseline', () => {
  test('a calm pace compares with the previous reading', () => {
    const baseline = createBaseline<string>(250);
    expect(baseline.compare('a', 0)).toBeNull();
    expect(baseline.compare('b', 2_000)).toBe('a');
    expect(baseline.compare('c', 4_000)).toBe('b');
  });

  test('a fast pace compares with one at least 250 ms old', () => {
    const baseline = createBaseline<number>(250);
    const compared = Array.from({ length: 10 }, (_, index) => baseline.compare(index * 50, index * 50));
    expect(compared).toEqual([null, 0, 0, 0, 0, 0, 50, 100, 150, 200]);
    baseline.reset();
    expect(baseline.compare(1, 1)).toBeNull();
  });
});
