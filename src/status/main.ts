// Work Status section: the same tiles and details as the rail panel, set tighter.
// It also owns the rail badge, because it is the frame most likely to be on screen.
import { mountButton, mountSpinner } from '@openchamber/sdk/ui';

import { blockedText } from '../frame/blocked.ts';
import { startFrame } from '../frame/host.ts';
import { createTiles, isTileId, TILES_CSS } from '../frame/tiles.ts';
import { BASE_CSS, element, installStyle } from '../frame/ui.ts';
import { warningKey } from '../shared/stats.ts';

installStyle(`${BASE_CSS}${TILES_CSS}
html{background:transparent;overflow:hidden auto;scrollbar-width:thin}
body{background:transparent}
#root{padding:2px 0 4px}
.wait{display:flex;align-items:center;gap:8px;color:var(--oc-muted);min-height:20px}
`);

const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('Missing root');
root.className = 'compact';

/** The frame is rebuilt whenever the section folds, so the open tile is kept by OpenChamber. */
const OPEN_TILE = 'status-open-tile';
const NONE = 'none';

let touched = false;
const view = createTiles((id) => {
  touched = true;
  void host.storage.set(OPEN_TILE, id ?? NONE).catch(() => undefined);
});

let badgeKey: string | null = null;

const host = startFrame(({ state, t, locale, retry }) => {
  if (state.kind === 'loading') {
    const note = element('div', 'wait');
    mountSpinner(note, { size: 'sm', label: t.measuring });
    root.replaceChildren(note);
    return;
  }
  if (state.kind === 'blocked') {
    const note = element('div', 'wait');
    note.append(element('span', '', blockedText(state.reason, t).body));
    if (state.reason === 'failed') mountButton(note, { label: t.retry, size: 'xs', variant: 'ghost', onClick: retry });
    root.replaceChildren(note);
    return;
  }
  view.update({ stats: state.stats, t, locale, retry });
  if (view.nodes[0]?.parentElement !== root) root.replaceChildren(...view.nodes);
}, {
  // The badge counts active warnings and changes only when they do, so opening
  // the panel (which clears it) does not bring it straight back.
  onStats: (stats, client) => {
    const key = warningKey(stats.warnings);
    if (key === badgeKey) return;
    badgeKey = key;
    void client.setBadge(stats.warnings.length > 0 ? stats.warnings.length : null).catch(() => undefined);
  },
});

void host.storage.get(OPEN_TILE).then((saved) => {
  if (touched) return;
  if (saved === NONE) view.choose(null);
  else if (isTileId(saved)) view.choose(saved);
}).catch(() => undefined);

// The Work Status panel sizes this frame to its content.
let reportedHeight = -1;
new ResizeObserver(() => {
  const height = Math.ceil(root.getBoundingClientRect().height);
  if (height === reportedHeight) return;
  reportedHeight = height;
  void host.setHeight(height).catch(() => undefined);
}).observe(root);
