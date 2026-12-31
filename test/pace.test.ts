import { describe, expect, test } from 'bun:test';

import { createChosenPace, readSavedPace } from '../src/service/chosen-pace.ts';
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

describe('the chosen pace', () => {
  test('a window that still asks for the old pace holds nobody back', async () => {
    let clock = 0;
    let saved = 2_000;
    const pace = createChosenPace(async () => saved, () => clock);
    expect(await pace(2_000)).toBe(2_000);
    clock = 100;
    saved = 1_000;
    expect(await pace(1_000)).toBe(1_000);
    for (clock = 500; clock < 20_000; clock += 500) {
      expect(await pace(2_000)).toBe(1_000);
      expect(await pace(1_000)).toBe(1_000);
    }
  });

  test('a change made on another device is noticed', async () => {
    let clock = 0;
    let saved = 2_000;
    const pace = createChosenPace(async () => saved, () => clock);
    await pace(2_000);
    saved = 500;
    clock = 2_000;
    expect(await pace(2_000)).toBe(500);
  });

  test('without the setting the fastest window counts, until it is gone', async () => {
    let clock = 0;
    const pace = createChosenPace(async () => null, () => clock);
    expect(await pace(2_000)).toBe(2_000);
    expect(await pace(1_000)).toBe(1_000);
    clock = 2_000;
    expect(await pace(2_000)).toBe(1_000);
    clock = 4_000;
    expect(await pace(2_000)).toBe(2_000);
  });

  test('reads the setting from OpenChamber, and lives without', async () => {
    let answer: unknown = { result: { settings: { 'update-interval': '1000' } } };
    const seen: unknown[] = [];
    const host = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        seen.push([new URL(request.url).pathname, request.headers.get('authorization'), await request.json()]);
        return Response.json(answer);
      },
    });
    const env = { OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${host.port}/`, OPENCHAMBER_SERVICE_TOKEN: 'secret' };
    expect(await readSavedPace(env)).toBe(1_000);
    expect(seen).toEqual([['/service/call', 'Bearer secret', { method: 'settings.read', input: {} }]]);
    answer = { result: { settings: {} } };
    expect(await readSavedPace(env)).toBeNull();
    await host.stop(true);
    expect(await readSavedPace(env)).toBeNull();
    expect(await readSavedPace({})).toBeNull();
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
