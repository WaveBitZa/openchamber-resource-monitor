// Four full-width tiles, one under the other. Each opens inside itself, and
// as many stay open as fit. This is all of the Work Status section.
import { mountProgress, type ProgressHandle } from '@openchamber/sdk/ui';

import { format, type Messages } from '../i18n/messages.ts';
import {
  describeUnavailable,
  diskName,
  formatBytes,
  formatCores,
  formatDegrees,
  formatNumber,
  formatPercent,
  formatSpeed,
} from './format.ts';
import type { FrameContext } from './host.ts';
import { sparkline, SPARKLINE_CSS } from './sparkline.ts';
import { chevron, createMeter, element, symbol, toneFor } from './ui.ts';
import {
  busiestGpu,
  diskPercent,
  fullestDisk,
  levelForPercent,
  memoryPercent,
  type GpuDevice,
  type Program,
  type Stats,
  type Unavailable,
  type WarningLevel,
} from '../shared/stats.ts';

/** OpenChamber gives a section no more than this; past it the content would scroll. */
const MAX_HEIGHT = 480;

// The sizes below are set so that one open tile fits in MAX_HEIGHT, also the CPU with 32 threads.
export const TILES_CSS = `${SPARKLINE_CSS}
.tile{border-radius:10px;overflow:hidden;background:color-mix(in srgb,var(--oc-fg) 4%,transparent)}
.tile+.tile{margin-top:6px}
.tile.open{background:color-mix(in srgb,var(--oc-fg) 9%,transparent)}
.face{display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;width:100%;height:60px;margin:0;padding:6px 0 0;border:0;border-radius:10px;font:inherit;text-align:left;cursor:pointer;color:inherit;background:none}
.face:hover{background:color-mix(in srgb,var(--oc-fg) 4%,transparent)}
.face:focus-visible{outline:1px solid var(--oc-muted);outline-offset:-1px}
.face-top{display:grid;grid-template-columns:15px auto minmax(0,1fr) auto 11px;gap:6px;align-items:center;height:22px;padding:0 9px 0 10px}
.symbol{width:15px;height:15px;fill:none;stroke:var(--oc-muted);stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}
.name-of{font-size:13.5px;font-weight:600;white-space:nowrap}
.value{font-size:16px;font-weight:600;line-height:1.2;text-align:right;white-space:nowrap}
.side{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--oc-muted);font-size:11.5px}
.fill{margin:4px 11px 0}
.fill .oc-sdk-progress,.meter .oc-sdk-progress,.programs .oc-sdk-progress{margin:0}
.tile .oc-sdk-progress-track{height:5px;background:color-mix(in srgb,var(--oc-fg) 13%,transparent)}
.face .spark{height:21px;margin-top:2px}
.chevron{width:11px;height:11px;fill:none;stroke:var(--oc-muted);stroke-width:1.6;transition:transform .15s}
[aria-expanded="true"] .chevron{transform:rotate(90deg)}
@media (prefers-reduced-motion:reduce){.chevron{transition:none}}
.warn{color:var(--oc-warning-text)!important}
.critical{color:var(--oc-error-text)!important}
.pane{display:flex;flex-direction:column;gap:6px;padding:7px 11px 9px;line-height:1.25}
.head{display:flex;justify-content:space-between;align-items:baseline;gap:8px;min-width:0}
.head>:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.head>:last-child{flex:none}
.note{color:var(--oc-muted);font-size:11.5px}
.cores{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:2px}
.core{display:grid;place-items:center;height:18px;border-radius:4px;font-size:11px;color:var(--oc-fg)}
.cores[data-many]{grid-template-columns:repeat(16,minmax(0,1fr))}
.cores[data-many] .core{height:12px;font-size:0}
.programs{display:grid;grid-template-columns:minmax(0,1fr) 28% auto;gap:3px 8px;align-items:center}
.programs .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.programs .amount{text-align:right;color:var(--oc-muted)}
.facts{display:flex;flex-wrap:wrap;gap:4px 22px}
.facts span{display:block;color:var(--oc-muted);font-size:11.5px}
.facts b{font-weight:600}
.device{display:flex;flex-direction:column;gap:6px}
.device+.device{padding-top:8px;border-top:1px solid var(--oc-border)}
.disk{display:grid;gap:3px}
.disk+.disk{margin-top:2px}
.wait{display:flex;align-items:center;gap:8px;color:var(--oc-muted);min-height:20px}
@container (min-width:420px){
  .cores{grid-template-columns:repeat(16,minmax(0,1fr))}
  .cores[data-many]{grid-template-columns:repeat(32,minmax(0,1fr))}
}
`;

const TILES = ['cpu', 'memory', 'gpu', 'disks'] as const;
export type TileId = (typeof TILES)[number];

export const isTileId = (value: unknown): value is TileId => TILES.some((id) => id === value);
const SYMBOLS: Record<TileId, string> = {
  cpu: '<rect x="4" y="4" width="8" height="8" rx="1.5"/><path d="M6 1.5V4M10 1.5V4M6 12v2.5M10 12v2.5M1.5 6H4M1.5 10H4M12 6h2.5M12 10h2.5"/>',
  memory: '<rect x="1.5" y="4.5" width="13" height="6.5" rx="1"/><path d="M4.5 7v1.5M8 7v1.5M11.5 7v1.5M4 11v2M8 11v2M12 11v2"/>',
  gpu: '<rect x="1.5" y="4" width="13" height="7.5" rx="1"/><circle cx="6" cy="7.75" r="2"/><path d="M11 6.5V9M4 11.5v2"/>',
  disks: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 9h12M11 11h.5"/>',
};
/** Up to this many threads leave room for the processor's name; past it the tooltip has it. */
const CORES_WITH_NAME = 16;
/** Past this many threads the numbers no longer fit; the colour and the tooltip still tell. */
const CORES_WITH_NUMBERS = 64;

type TileFace = {
  title: string;
  value: string;
  /** Small text after the name: a temperature, what is free. Longest first; the first that fits is shown. */
  side: string[];
  /** How full or busy, for the bar; `null` hides it. */
  percent: number | null;
  level: WarningLevel | null;
  /** The tooltip: what a warning means, or the disk behind the number. */
  hint: string;
  history: (number | null)[];
  top?: number;
};

const NO_VALUE = '–';

const levelOf = (stats: Stats, kind: 'cpu' | 'memory' | 'gpu'): WarningLevel | null =>
  stats.warnings.find((warning) => warning.kind === kind)?.level ?? null;

const missingFace = (title: string, source: Unavailable, t: Messages): TileFace =>
  ({ title, value: NO_VALUE, side: [describeUnavailable(source, t)], percent: null, level: null, hint: describeUnavailable(source, t), history: [] });

/** The busiest card speaks for all of them. */
const leadingGpu = (devices: GpuDevice[]): GpuDevice | undefined =>
  [...devices].sort((left, right) => (right.utilization ?? -1) - (left.utilization ?? -1))[0];

const faceOf = (id: TileId, stats: Stats, t: Messages, locale: string): TileFace => {
  const { cpu, memory, gpus, disks, history } = stats;
  if (id === 'cpu') {
    if (cpu.status !== 'ok') return missingFace(t.cpu, cpu, t);
    return {
      title: t.cpu,
      value: formatPercent(cpu.total, locale),
      side: cpu.temperature === null ? [] : [formatDegrees(cpu.temperature, locale)],
      percent: cpu.total,
      level: levelOf(stats, 'cpu'),
      hint: levelOf(stats, 'cpu') ? t.warnCpu : '',
      history: history.cpu,
    };
  }
  if (id === 'memory') {
    if (memory.status !== 'ok') return missingFace(t.memory, memory, t);
    return {
      title: t.memory,
      value: formatPercent(memoryPercent(memory) ?? 0, locale),
      side: [format(t.freeSpace, { n: formatBytes(memory.total - memory.used, locale) }), ''],
      percent: memoryPercent(memory),
      level: levelOf(stats, 'memory'),
      hint: levelOf(stats, 'memory') ? t.warnMemory : '',
      history: history.memory,
    };
  }
  if (id === 'gpu') {
    if (gpus.status !== 'ok') return missingFace(t.gpu, gpus, t);
    const busiest = busiestGpu(gpus);
    const temperature = leadingGpu(gpus.devices)?.temperature ?? null;
    return {
      title: t.gpu,
      value: busiest === null ? NO_VALUE : formatPercent(busiest, locale),
      side: temperature === null ? [] : [formatDegrees(temperature, locale)],
      percent: busiest,
      level: levelOf(stats, 'gpu'),
      hint: levelOf(stats, 'gpu') ? t.warnGpu : '',
      history: history.gpu,
    };
  }
  if (disks.status !== 'ok') return missingFace(t.disks, disks, t);
  const disk = fullestDisk(disks);
  if (!disk) return { title: t.disks, value: NO_VALUE, side: [t.noDisks], percent: null, level: null, hint: '', history: [] };
  const percent = diskPercent(disk);
  const where = disk.mount === '/' ? t.systemDisk : disk.label && !/^[A-Z]:$/i.test(disk.mount) ? disk.label : disk.mount;
  const free = (short: boolean) => format(t.freeSpace, { n: formatBytes(disk.total - disk.used, locale, short) });
  return {
    title: t.disks,
    value: formatPercent(percent, locale),
    side: [...[free(false), free(true)].map((text) => `${where.replace(/:$/, '')}: ${text}`), free(true), ''],
    percent,
    level: levelForPercent(percent),
    hint: `${diskName(disk, t)}: ${format(t.usedOfTotal, { used: formatPercent(percent, locale), total: formatBytes(disk.total, locale) })}`,
    history: history.disk,
    // No fixed limit exists for a disk's speed; the busiest moment shown fills the height.
    top: Math.max(1024 ** 2, ...history.disk.map((point) => point ?? 0)),
  };
};

const unavailableLine = (source: Unavailable, t: Messages): HTMLElement =>
  element('div', 'unavailable', `${t.notAvailable}: ${describeUnavailable(source, t)}`);

const head = (title: string, side = ''): HTMLElement => {
  const node = element('div', 'head');
  node.append(element('span', '', title), element('span', 'muted', side));
  return node;
};

const programsList = (stats: Stats, by: 'cpu' | 'memory', t: Messages, locale: string): HTMLElement[] => {
  const title = element('div', 'note', by === 'cpu' ? t.busiestPrograms : t.memoryPrograms);
  if (!stats.programs) return [title, element('div', 'note', t.measuring)];
  if (stats.programs.status !== 'ok') return [title, unavailableLine(stats.programs, t)];
  const programs = by === 'cpu' ? stats.programs.byCpu : stats.programs.byMemory;
  if (programs.length === 0) return [title, element('div', 'note', t.measuring)];
  const amount = (program: Program): number => (by === 'cpu' ? program.cpu ?? 0 : program.memory);
  const most = Math.max(...programs.map(amount), by === 'cpu' ? 1 : 1024);
  const list = element('div', 'programs');
  for (const program of programs) {
    const label = program.count > 1 ? `${program.name} (${program.count})` : program.name;
    const name = element('span', 'name', label);
    name.title = label;
    const bar = element('div');
    mountProgress(bar, { value: Math.min(99.9, (amount(program) / most) * 100), tone: 'primary', label: undefined });
    bar.setAttribute('aria-hidden', 'true');
    list.append(name, bar, element('span', 'amount', by === 'cpu'
      ? formatPercent(program.cpu ?? 0, locale, 1)
      : formatBytes(program.memory, locale)));
  }
  return [title, list];
};

const cpuPane = (stats: Stats, t: Messages, locale: string): HTMLElement[] => {
  const { cpu } = stats;
  if (cpu.status !== 'ok') return [unavailableLine(cpu, t)];
  const model = cpu.model ?? t.cpu;
  const size = cpu.limitCores !== null
    ? format(t.coreLimit, { n: formatCores(cpu.limitCores, locale) })
    : format(t.threads, { n: cpu.cores });
  const nodes: HTMLElement[] = [];
  if (cpu.perCore.length <= CORES_WITH_NAME) {
    const name = head(model, size);
    name.classList.add('note');
    name.title = model;
    nodes.push(name);
  }
  if (cpu.perCore.length > 1) {
    const cores = element('div', 'cores');
    if (cpu.perCore.length > CORES_WITH_NUMBERS) cores.dataset.many = '';
    cores.setAttribute('role', 'img');
    cores.setAttribute('aria-label', t.perCore);
    cores.title = `${model}, ${size}`;
    cpu.perCore.forEach((value, index) => {
      const core = element('div', 'core', String(Math.round(value)));
      core.title = `#${index + 1}: ${formatPercent(value, locale)}`;
      core.style.background = `color-mix(in srgb,var(--oc-primary) ${Math.round(value * 0.75)}%,color-mix(in srgb,var(--oc-fg) 6%,transparent))`;
      cores.append(core);
    });
    nodes.push(cores);
  }
  if (cpu.load) {
    nodes.push(element('div', 'note', `${t.load} ${cpu.load.map((value) => formatNumber(value, locale)).join(' · ')}`));
  }
  return [...nodes, ...programsList(stats, 'cpu', t, locale)];
};

const memoryPane = (stats: Stats, t: Messages, locale: string): HTMLElement[] => {
  const { memory } = stats;
  if (memory.status !== 'ok') return [unavailableLine(memory, t)];
  const amounts = (used: number, total: number) =>
    format(t.usedOfTotal, { used: formatBytes(used, locale), total: formatBytes(total, locale) });
  const meters = element('div', 'device');
  createMeter(meters).update({
    label: t.memory, percent: memoryPercent(memory), value: amounts(memory.used, memory.total), level: levelOf(stats, 'memory'),
  });
  if (memory.swapTotal !== null && memory.swapUsed !== null) {
    createMeter(meters).update({
      label: t.swap,
      percent: memory.swapTotal > 0 ? (memory.swapUsed / memory.swapTotal) * 100 : 0,
      value: amounts(memory.swapUsed, memory.swapTotal),
      level: null,
    });
  }
  return [meters, ...programsList(stats, 'memory', t, locale)];
};

const gpuPane = (stats: Stats, t: Messages, locale: string): HTMLElement[] => {
  const { gpus } = stats;
  if (gpus.status !== 'ok') return [unavailableLine(gpus, t)];
  return gpus.devices.map((device) => {
    const node = element('div', 'device');
    node.append(head(device.name, device.utilization === null ? t.notAvailable : formatPercent(device.utilization, locale)));
    if (device.memUsed !== null && device.memTotal !== null && device.memTotal > 0) {
      createMeter(node).update({
        label: t.memory,
        percent: (device.memUsed / device.memTotal) * 100,
        value: format(t.usedOfTotal, { used: formatBytes(device.memUsed, locale), total: formatBytes(device.memTotal, locale) }),
        level: levelForPercent((device.memUsed / device.memTotal) * 100),
      });
    }
    // Only what the card tells: a value nobody shares leaves no gap.
    const facts: [string, string][] = [];
    if (device.temperature !== null) facts.push([t.temperature, formatDegrees(device.temperature, locale)]);
    if (device.power !== null) {
      const watts = formatNumber(device.power, locale, 0);
      facts.push([t.power, device.powerLimit === null
        ? `${watts} W`
        : `${format(t.usedOfTotal, { used: watts, total: formatNumber(device.powerLimit, locale, 0) })} W`]);
    }
    if (device.memUsed !== null && !device.memTotal) facts.push([t.memory, format(t.inUse, { used: formatBytes(device.memUsed, locale) })]);
    if (facts.length > 0) {
      const list = element('div', 'facts');
      for (const [label, value] of facts) {
        const fact = element('div');
        fact.append(element('span', '', label), element('b', '', value));
        list.append(fact);
      }
      node.append(list);
    }
    return node;
  });
};

const disksPane = (stats: Stats, t: Messages, locale: string): HTMLElement[] => {
  const { disks, diskSpeeds } = stats;
  if (disks.status !== 'ok') return [unavailableLine(disks, t)];
  if (disks.items.length === 0) return [element('div', 'unavailable', t.noDisks)];
  return disks.items.map((disk) => {
    const percent = diskPercent(disk);
    const level = levelForPercent(percent);
    const speed = diskSpeeds[disk.mount];
    const node = element('div', 'disk');
    node.title = `${diskName(disk, t)}: ${format(t.usedOfTotal, { used: formatBytes(disk.used, locale), total: formatBytes(disk.total, locale) })}`;
    const bar = element('div');
    mountProgress(bar, { value: percent, tone: toneFor(level), label: undefined });
    bar.setAttribute('aria-hidden', 'true');
    const below = element('div', 'head note');
    below.append(
      element('span', level ?? '', formatPercent(percent, locale)),
      element('span', '', speed
        ? `${t.read} ${formatSpeed(speed.read, locale)} \u00b7 ${t.write} ${formatSpeed(speed.write, locale)} MB/s`
        : ''),
    );
    node.append(head(diskName(disk, t), format(t.freeSpace, { n: formatBytes(disk.total - disk.used, locale) })), bar, below);
    return node;
  });
};

const PANES = { cpu: cpuPane, memory: memoryPane, gpu: gpuPane, disks: disksPane };

type ReadyContext = Omit<FrameContext, 'state'> & { stats: Stats };

export type TilesView = {
  nodes: HTMLElement[];
  update: (context: ReadyContext) => void;
  setOpen: (ids: TileId[]) => void;
};

/**
 * The tiles stay the same elements for as long as the frame lives, so a click
 * or the keyboard's focus never falls between two readings.
 */
export const createTiles = (onToggle: (open: TileId[]) => void): TilesView => {
  let open = new Set<TileId>(['cpu']);
  let latest: ReadyContext | null = null;

  const tiles = new Map(TILES.map((id) => {
    const node = element('div', 'tile');
    const button = element('button', 'face');
    button.type = 'button';
    const top = element('div', 'face-top');
    const value = element('span', 'value');
    const title = element('span', 'name-of');
    const side = element('span', 'side');
    top.append(symbol(SYMBOLS[id]), title, side, value, chevron());
    const fill = element('div', 'fill');
    // The number beside it says the same.
    fill.setAttribute('aria-hidden', 'true');
    const bar: ProgressHandle = mountProgress(fill, { value: 0, tone: 'primary', label: undefined });
    const graph = element('div');
    button.append(top, fill, graph);
    const pane = element('div', 'pane');
    pane.id = `details-${id}`;
    button.setAttribute('aria-controls', pane.id);
    node.append(button, pane);
    button.addEventListener('click', () => {
      if (!open.delete(id)) open.add(id);
      draw();
      closeUntilItFits();
      onToggle([...open]);
    });
    return [id, { node, button, value, title, side, fill, bar, graph, pane }];
  }));
  const containerNote = element('div', 'note');
  containerNote.style.marginBottom = '6px';
  containerNote.hidden = true;

  /** The tile opened longest ago closes first; the last one stays, whatever its height. */
  const closeUntilItFits = () => {
    const root = containerNote.parentElement;
    for (const id of [...open]) {
      if (!root || open.size === 1 || root.getBoundingClientRect().height <= MAX_HEIGHT) return;
      open.delete(id);
      draw();
    }
  };

  const draw = () => {
    if (!latest) return;
    const { stats, t, locale } = latest;
    for (const [id, tile] of tiles) {
      const face = faceOf(id, stats, t, locale);
      const isOpen = open.has(id);
      tile.node.classList.toggle('open', isOpen);
      tile.button.setAttribute('aria-expanded', String(isOpen));
      tile.button.title = face.hint;
      tile.title.textContent = face.title;
      tile.value.textContent = face.value;
      tile.value.className = `value${face.level ? ` ${face.level}` : ''}`;
      // After the number, which decides how much room is left.
      tile.side.textContent = face.side[0] ?? '';
      for (const text of face.side.slice(1)) {
        if (tile.side.scrollWidth <= tile.side.clientWidth) break;
        tile.side.textContent = text;
      }
      tile.fill.style.visibility = face.percent === null ? 'hidden' : '';
      tile.bar.update({ value: face.percent ?? 0, tone: toneFor(face.level), label: undefined });
      tile.graph.replaceChildren(...(face.history.some((point) => point !== null)
        ? [sparkline(face.history, `${face.title} - ${t.history}`, face.top)]
        : []));
      tile.pane.hidden = !isOpen;
      tile.pane.replaceChildren(...(isOpen ? PANES[id](stats, t, locale) : []));
    }
    containerNote.textContent = stats.environment.container ? `${t.container}: ${t.containerHint}` : '';
    containerNote.hidden = !stats.environment.container;
  };

  return {
    nodes: [containerNote, ...[...tiles.values()].map((tile) => tile.node)],
    update: (context) => {
      latest = context;
      draw();
      // A list that just got its programs, or a new disk, can make it too high.
      closeUntilItFits();
    },
    setOpen: (ids) => {
      open = new Set(ids);
      draw();
      closeUntilItFits();
    },
  };
};
