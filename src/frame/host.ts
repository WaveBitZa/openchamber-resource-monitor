import { connectHost, type HostClient } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';

import { INTERVAL_SETTING, intervalFrom, SAMPLE_INTERVAL_MS } from '../shared/stats.ts';
import { messagesFor, type Messages } from '../i18n/messages.ts';
import { createPoller, type PollState } from './poller.ts';

export type FrameContext = { state: PollState; t: Messages; locale: string; retry: () => void };

/**
 * Wires the frame to OpenChamber: theme and locale from the host, `/stats`
 * polling while the frame is visible, and a render on every change.
 */
export const startFrame = (render: (context: FrameContext) => void): HostClient => {
  const host = connectHost();
  let state: PollState = { kind: 'loading' };
  let locale = 'en';
  let t = messagesFor(locale);
  let interval = SAMPLE_INTERVAL_MS;

  const poller = createPoller({
    request: () => host.serviceRequest({ method: 'GET', path: '/stats', query: { details: '1', interval: String(interval) } }),
    onState: (next) => {
      state = next;
      draw();
    },
    visible: () => document.visibilityState === 'visible',
    schedule: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  });

  const draw = () => render({ state, t, locale, retry: poller.poll });

  host.onReady((context) => {
    applyHostReady(context, document.documentElement);
    if (context.locale !== locale) {
      locale = context.locale;
      t = messagesFor(locale);
      document.documentElement.lang = locale;
    }
    draw();
  });

  // Arrives at the start and again when the user changes it in this window. The
  // service answers with the pace that counts, so other windows follow as well.
  host.onSettings((settings) => {
    const chosen = intervalFrom(settings[INTERVAL_SETTING]);
    if (chosen === interval) return;
    interval = chosen;
    poller.poll();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') poller.poll();
  });
  window.addEventListener('pagehide', () => {
    poller.dispose();
    host.dispose();
  });

  draw();
  poller.poll();
  return host;
};
