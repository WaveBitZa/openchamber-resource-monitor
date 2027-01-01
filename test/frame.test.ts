import { describe, expect, test } from 'bun:test';

import { diskName, formatBytes, formatDegrees, formatPercent, formatSpeed, usedOfTotalTexts } from '../src/frame/format.ts';
import { createPoller, TIMEOUTS_BEFORE_FAILED, type PollState } from '../src/frame/poller.ts';
import { isStats, readStats } from '../src/frame/read-stats.ts';
import { format, LOCALES, messagesFor, resolveLocale } from '../src/i18n/messages.ts';
import { levelForPercent, type Stats } from '../src/shared/stats.ts';

const stats = (sampledAt: number, interval = 2_000, nextIn = 1_500): Stats => ({
  sampledAt,
  interval,
  nextIn,
  environment: { platform: 'linux', container: false },
  cpu: { status: 'ok', total: 5, perCore: [5], load: null, cores: 1, limitCores: null, model: null, temperature: null },
  memory: { status: 'ok', used: 1, total: 2, swapUsed: null, swapTotal: null },
  gpus: { status: 'unavailable', reason: 'no-device', tool: null },
  disks: { status: 'ok', items: [], sampledAt },
  diskSpeeds: {},
  programs: null,
  history: { cpu: [5], memory: [50], gpu: [null], disk: [null] },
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
  const poller = createPoller({
    request: () => {
      const next = answers.shift();
      if (!next) throw new Error('no answer queued');
      return next();
    },
    onState: (state) => states.push(state),
    visible: () => visible,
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
    expect(h.scheduled).toEqual([1550]);
  });

  test('asks just after the next reading, at the pace of the service', async () => {
    const h = pollerHarness();
    for (const answer of [stats(10, 50, 38), stats(20, 1_000, 1_000), stats(30, 1_000, 0)]) {
      h.answer(async () => ({ status: 200, body: JSON.stringify(answer) }));
      h.poller.poll();
      await flush();
    }
    expect(h.scheduled).toEqual([48, 1_050, 50]);
  });

  test('a setting changed while an answer is on its way asks again at once', async () => {
    const h = pollerHarness();
    h.answer(async () => ({ status: 200, body: JSON.stringify(stats(10, 10_000, 10_000)) }));
    h.poller.poll();
    h.poller.poll();
    await flush();
    expect(h.scheduled).toEqual([0]);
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
    expect(h.scheduled.at(-1)).toBe(1550);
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
    const gib = 1024 ** 3;
    expect(usedOfTotalTexts(24.8 * gib, 31.9 * gib, messagesFor('en'), 'en')).toEqual(['24.8 GB of 31.9 GB', '24.8 of 31.9 GB', '25 of 32 GB', '25/32 GB']);
    expect(usedOfTotalTexts(0.5 * gib, 2 * gib, messagesFor('en'), 'en')[1]).toBe('512 MB of 2.0 GB');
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
    expect([79.4, 79.5, 89.4, 89.5, 100].map(levelForPercent)).toEqual([null, 'warn', 'warn', 'critical', 'critical']);
  });
});
