// The Work Status section: all of the extension's interface.
import { mountButton, mountSpinner } from '@openchamber/sdk/ui';

import { blockedText } from '../frame/blocked.ts';
import { startFrame } from '../frame/host.ts';
import { createTiles, isTileId, TILES_CSS } from '../frame/tiles.ts';
import { BASE_CSS, element, installStyle } from '../frame/ui.ts';

installStyle(`${BASE_CSS}${TILES_CSS}
html,body{height:100%;overflow:hidden;background:transparent;scrollbar-gutter:auto!important}
/* No scrollbar: when more is open than OpenChamber gives room for, the wheel scrolls and the edge fades.
   Its own style reserves room for a scrollbar, on hover too, and the tiles would change width. */
.scroller{height:100%;overflow:hidden auto;scrollbar-width:none!important;scrollbar-gutter:auto!important;--above:0px;--below:0px;mask-image:linear-gradient(transparent,#000 var(--above),#000 calc(100% - var(--below)),transparent)}
.scroller::-webkit-scrollbar{display:none!important}
#root{container-type:inline-size;padding:2px 0 4px}
`);

const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('Missing root');
const scroller = element('div', 'scroller');
root.replaceWith(scroller);
scroller.append(root);

const fadeEdges = () => {
  const below = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  scroller.style.setProperty('--above', scroller.scrollTop > 1 ? '20px' : '0px');
  scroller.style.setProperty('--below', below > 1 ? '20px' : '0px');
};
scroller.addEventListener('scroll', fadeEdges, { passive: true });
window.addEventListener('resize', fadeEdges);

/** The frame is rebuilt whenever the section folds, so OpenChamber keeps which tiles are open. */
const OPEN_TILES = 'open-tiles';

let touched = false;
const view = createTiles((open) => {
  touched = true;
  void host.storage.set(OPEN_TILES, open).catch(() => undefined);
});

const host = startFrame(({ state, t, locale, retry }) => {
  if (state.kind === 'loading') {
    const note = element('div', 'wait');
    mountSpinner(note, { size: 'sm', label: t.measuring });
    root.replaceChildren(note);
    return;
  }
  if (state.kind === 'blocked') {
    const note = element('div', 'wait');
    note.append(element('span', '', blockedText(state.reason, t)));
    if (state.reason === 'failed') mountButton(note, { label: t.retry, size: 'xs', variant: 'ghost', onClick: retry });
    root.replaceChildren(note);
    return;
  }
  // On the page before the first drawing, because the tiles measure which text fits.
  if (view.nodes[0]?.parentElement !== root) root.replaceChildren(...view.nodes);
  view.update({ stats: state.stats, t, locale, retry });
});

void host.storage.get(OPEN_TILES).then((saved) => {
  if (!touched && Array.isArray(saved)) view.setOpen(saved.filter(isTileId));
}).catch(() => undefined);

// The Work Status panel sizes this frame to its content.
let reportedHeight = -1;
new ResizeObserver(() => {
  fadeEdges();
  const height = Math.ceil(root.getBoundingClientRect().height);
  if (height === reportedHeight) return;
  reportedHeight = height;
  void host.setHeight(height).catch(() => undefined);
}).observe(root);
