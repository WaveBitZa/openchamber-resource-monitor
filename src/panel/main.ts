// Rail panel: the tiles and their details with room to spare.
import { mountBanner, mountSpinner } from '@openchamber/sdk/ui';

import { blockedText } from '../frame/blocked.ts';
import { startFrame } from '../frame/host.ts';
import { createTiles, TILES_CSS } from '../frame/tiles.ts';
import { BASE_CSS, element, installStyle } from '../frame/ui.ts';

installStyle(`${BASE_CSS}${TILES_CSS}
html,body{background:var(--oc-bg);min-height:100%}
body{font-size:.875rem}
#root{padding:12px 14px 20px}
.center{display:flex;align-items:center;gap:8px;color:var(--oc-muted);padding:24px 0}
`);

const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('Missing root');

const view = createTiles();

startFrame(({ state, t, locale, retry }) => {
  if (state.kind === 'loading') {
    const note = element('div', 'center');
    mountSpinner(note, { size: 'sm', label: t.measuring });
    root.replaceChildren(note);
    return;
  }
  if (state.kind === 'blocked') {
    const slot = element('div');
    const text = blockedText(state.reason, t);
    mountBanner(slot, {
      tone: state.reason === 'failed' ? 'error' : 'warning',
      title: text.title,
      body: text.body,
      action: state.reason === 'failed' ? { label: t.retry, onClick: retry } : undefined,
    });
    root.replaceChildren(slot);
    return;
  }
  view.update({ stats: state.stats, t, locale, retry });
  if (view.nodes[0]?.parentElement !== root) root.replaceChildren(...view.nodes);
});
