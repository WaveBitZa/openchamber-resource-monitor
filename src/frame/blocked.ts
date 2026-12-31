import type { Messages } from '../i18n/messages.ts';
import type { BlockedReason } from './poller.ts';

/** Why nothing is shown, and what to do about it. */
export const blockedText = (reason: BlockedReason, t: Messages): string => {
  if (reason === 'not-allowed') return t.allowBody;
  if (reason === 'paused') return t.pausedBody;
  return t.failedBody;
};
