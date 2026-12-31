import { describe, expect, test } from 'bun:test';

import { diskName, formatBytes, formatDegrees, formatPercent, formatSpeed } from '../src/frame/format.ts';
import { createPoller, TIMEOUTS_BEFORE_FAILED, type PollState } from '../src/frame/poller.ts';
import { isStats, readStats } from '../src/frame/read-stats.ts';
import { format, LOCALES, messagesFor, resolveLocale } from '../src/i18n/messages.ts';
import { levelForPercent, type Stats } from '../src/shared/stats.ts';

const stats = (sampledAt: number): Stats => ({
  sampledAt,
  environment: { platform: 'linux', container: false },
  cpu: { status: 'ok', total: 5, perCore: [5], load: null, cores: 1, limitCores: null, model: null, temperature: null },
  memory: { status: 'ok', used: 1, total: 2, swapUsed: null, swapTotal: null },
  gpus: { status: 'unavailable', reason: 'no-device', tool: null },
  disks: { status: 'ok', items: [], sampledAt },
  diskSpeeds: {},
  programs: null,
  history: { cpu: [5], memory: [50], gpu: [null], disk: [null] },
  warnings: [],
});

class HostError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const flush = async () => {
  for (let index = 0; index < 5; index++) await Promise.resolve();
};

const pollerHarness = () => {
  const states: PollState[] = [];
  const scheduled: number[] = [];
  let answers: (() => Promise<{ status: number; body: string }>)[] = [];
  let visible = true;
  let interval = 2000;
  let clock = 0;
  const poller = createPoller({
    request: () => {
      const next = answers.shift();
      if (!next) throw new Error('no answer queued');
      return next();
    },
    onState: (state) => states.push(state),
    visible: () => visible,
    interval: () => interval,
    now: () => clock,
    schedule: (_fn, ms) => {
      scheduled.push(ms);
      return () => undefined;
    },
  });
  return {
    poller,
    states,
    scheduled,
    answer: (fn: () => Promise<{ status: number; body: string }>) => { answers.push(fn); },
    hide: () => { visible = false; },
    pace: (ms: number) => { interval = ms; },
    pass: (ms: number) => { clock += ms; },
    reset: () => { answers = []; },
  };
};

describe('poller', () => {
  test('renders a reading and asks again after the interval', async () => {
    const h = pollerHarness();
    h.answer(async () => ({ status: 200, body: JSON.stringify(stats(10)) }));
    h.poller.poll();
    await flush();
    expect(h.states).toEqual([{ kind: 'ready', stats: stats(10) }]);
    expect(h.scheduled).toEqual([2000]);
  });

  test('keeps the chosen pace from question to question', async () => {
    const h = pollerHarness();
    h.pace(50);
    for (const [took, sampledAt] of [[12, 10], [80, 20]] as const) {
      h.answer(async () => { h.pass(took); return { status: 200, body: JSON.stringify(stats(sampledAt)) }; });
      h.poller.poll();
      await flush();
    }
    expect(h.scheduled).toEqual([38, 10]);
  });

  test('drops an answer older than the one shown', async () => {
    const h = pollerHarness();
    h.answer(async () => ({ status: 200, body: JSON.stringify(stats(10)) }));
    h.poller.poll();
    await flush();
    h.answer(async () => ({ status: 200, body: JSON.stringify(stats(5)) }));
    h.poller.poll();
    await flush();
    expect(h.states.length).toBe(1);
  });

  test('maps host errors to the right notice', async () => {
    for (const [code, reason] of [['NO_SERVICE', 'not-allowed'], ['DISABLED', 'paused'], ['SERVICE_FAILED', 'failed'], ['HOST_REJECTED', 'failed']]) {
      const h = pollerHarness();
      h.answer(async () => { throw new HostError(code ?? ''); });
      h.poller.poll();
      await flush();
      expect(h.states).toEqual([{ kind: 'blocked', reason: reason as 'failed' }]);
    }
  });

  test('host timeouts stay quiet until the third, with growing backoff', async () => {
    const h = pollerHarness();
    for (let index = 0; index < TIMEOUTS_BEFORE_FAILED; index++) {
      h.answer(async () => { throw new HostError('HOST_TIMEOUT'); });
      h.poller.poll();
      await flush();
      if (index < TIMEOUTS_BEFORE_FAILED - 1) expect(h.states).toEqual([]);
    }
    expect(h.states).toEqual([{ kind: 'blocked', reason: 'failed' }]);
    expect(h.scheduled).toEqual([2000, 4000, 8000]);
  });

  test('backoff tops out at 10 s and recovers on success', async () => {
    const h = pollerHarness();
    for (let index = 0; index < 6; index++) {
      h.answer(async () => { throw new HostError('SERVICE_FAILED'); });
      h.poller.poll();
      await flush();
    }
    expect(h.scheduled.at(-1)).toBe(10_000);
    h.answer(async () => ({ status: 200, body: JSON.stringify(stats(1)) }));
    h.poller.poll();
    await flush();
    expect(h.states.at(-1)).toEqual({ kind: 'ready', stats: stats(1) });
    expect(h.scheduled.at(-1)).toBe(2000);
  });

  test('a hidden frame does not ask', async () => {
    const h = pollerHarness();
    h.hide();
    h.poller.poll();
    await flush();
    expect(h.states).toEqual([]);
    expect(h.scheduled).toEqual([]);
  });
});

describe('stats boundary', () => {
  test('accepts a full answer and refuses partial ones', () => {
    expect(isStats(stats(1))).toBe(true);
    expect(readStats(JSON.stringify(stats(1)))).toEqual(stats(1));
    expect(readStats('{"sampledAt":1}')).toBeNull();
    expect(readStats('nope')).toBeNull();
    const broken = { ...stats(1), cpu: { status: 'ok' } };
    expect(isStats(broken)).toBe(false);
    expect(isStats({ ...stats(1), programs: { status: 'ok', byCpu: [] } })).toBe(false);
    expect(isStats({ ...stats(1), programs: { status: 'ok', byCpu: [], byMemory: [] } })).toBe(true);
  });
});

describe('i18n', () => {
  const keys = Object.keys(LOCALES.en).sort();
  const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();

  test('all 13 OpenChamber locales are present', () => {
    expect(Object.keys(LOCALES).sort()).toEqual(['de', 'en', 'es', 'fr', 'ja', 'ko', 'nl', 'pl', 'pt-BR', 'tr', 'uk', 'zh-CN', 'zh-TW']);
  });

  for (const [locale, messages] of Object.entries(LOCALES)) {
    test(`${locale} has every key, filled, with the same placeholders`, () => {
      expect(Object.keys(messages).sort()).toEqual(keys);
      for (const key of keys) {
        const text = Reflect.get(messages, key);
        const english = Reflect.get(LOCALES.en, key);
        expect(typeof text === 'string' && text.trim().length > 0).toBe(true);
        expect(placeholders(String(text))).toEqual(placeholders(String(english)));
      }
    });
  }

  test('locale resolution', () => {
    expect(resolveLocale('de')).toBe('de');
    expect(resolveLocale('de-AT')).toBe('de');
    expect(resolveLocale('pt-br')).toBe('pt-BR');
    expect(resolveLocale('pt-PT')).toBe('pt-BR');
    expect(resolveLocale('zh-HK')).toBe('zh-TW');
    expect(resolveLocale('zh')).toBe('zh-CN');
    expect(resolveLocale('xx')).toBe('en');
    expect(messagesFor('fr').memory).toBe('Mémoire');
    expect(format('{used} of {total}', { used: 'a', total: 'b' })).toBe('a of b');
  });

  test('numbers follow the locale', () => {
    expect(formatBytes(17.56 * 1024 ** 3, 'de')).toBe('17,6 GB');
    expect(formatBytes(17.56 * 1024 ** 3, 'en')).toBe('17.6 GB');
    expect(formatBytes(17.56 * 1024 ** 3, 'en', true)).toBe('18 GB');
    expect(formatBytes(3.21 * 1024 ** 3, 'en', true)).toBe('3.2 GB');
    expect(formatBytes(512, 'en')).toBe('512 B');
    expect(formatPercent(47.4, 'en')).toBe('47%');
    expect(formatPercent(14.24, 'en', 1)).toBe('14.2%');
    expect(formatPercent(3, 'de', 1)).toBe('3,0\u00a0%');
    expect(formatDegrees(61.6, 'en')).toBe('62 °C');
    expect(formatSpeed(7.13 * 1024 ** 2, 'de')).toBe('7,1');
    expect(formatSpeed(412.6 * 1024 ** 2, 'en')).toBe('413');
  });
});

describe('disk names', () => {
  const t = messagesFor('de');
  test('system disk, labelled volume, bare mount', () => {
    expect(diskName({ mount: '/', label: null }, t)).toBe('System (/)');
    expect(diskName({ mount: 'C:', label: 'Windows' }, t)).toBe('Windows (C:)');
    expect(diskName({ mount: '/data', label: null }, t)).toBe('/data');
  });
});

describe('colours', () => {
  test('follow the rounded number on screen', () => {
    expect([89.4, 89.5, 94.4, 94.8, 100].map(levelForPercent)).toEqual([null, 'warn', 'warn', 'critical', 'critical']);
  });
});
