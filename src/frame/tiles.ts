// Four tiles, and below them the details of the one that is chosen. The Work
// Status section shows the same view as the rail panel, set tighter.
import { mountProgress } from '@openchamber/sdk/ui';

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
import { createMeter, element } from './ui.ts';
import {
  busiestGpu,
  diskPercent,
  fullestDisk,
  memoryPercent,
  type GpuDevice,
  type Program,
  type Stats,
  type Unavailable,
  type WarningLevel,
} from '../shared/stats.ts';

export const TILES_CSS = `${SPARKLINE_CSS}
#root{container-type:inline-size}
.tiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.tile{position:relative;display:flex;flex-direction:column;min-width:0;height:6.6rem;padding:8px 11px 0;overflow:hidden;border:0;border-radius:var(--oc-radius,10px);font:inherit;text-align:left;cursor:pointer;color:var(--oc-muted);background:color-mix(in srgb,var(--oc-fg) 4%,transparent)}
.tile:hover{background:color-mix(in srgb,var(--oc-fg) 7%,transparent)}
.tile[aria-pressed="true"]{color:var(--oc-fg);background:color-mix(in srgb,var(--oc-fg) 11%,transparent)}
.tile:focus-visible{outline:1px solid var(--oc-muted);outline-offset:1px}
.tile-head{display:flex;justify-content:space-between;gap:8px;min-width:0;font-size:.8125rem}
.tile-head>:first-child{flex:none}
.tile-head>:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tile-value{font-size:1.45rem;font-weight:600;line-height:1.25;color:var(--oc-fg);white-space:nowrap}
.tile .spark{position:absolute;left:0;right:0;bottom:0}
.warn{color:var(--oc-warning-text)!important}
.critical{color:var(--oc-error-text)!important}
.pane{display:flex;flex-direction:column;gap:12px;margin-top:16px}
.head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;min-width:0}
.head>:first-child{font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.head>:last-child{flex:none}
.note{color:var(--oc-muted);font-size:.8125rem}
.cores{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:3px}
.core{display:grid;place-items:center;height:1.9rem;border-radius:4px;font-size:.75rem;color:var(--oc-fg)}
.cores[data-many]{grid-template-columns:repeat(16,minmax(0,1fr))}
.cores[data-many] .core{height:1rem;font-size:0}
.programs{display:grid;grid-template-columns:minmax(0,1fr) minmax(56px,30%) auto;column-gap:12px;row-gap:7px;align-items:center}
.programs .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.programs .amount{text-align:right;color:var(--oc-muted)}
.facts{display:flex;flex-wrap:wrap;gap:8px 24px}
.facts span{display:block;color:var(--oc-muted);font-size:.8125rem}
.facts b{font-weight:600}
.device{display:flex;flex-direction:column;gap:9px}
.device+.device{padding-top:12px;border-top:1px solid var(--oc-border)}
table{width:100%;border-collapse:collapse;table-layout:auto}
th,td{padding:5px 0 5px 10px;text-align:right;font-weight:400;white-space:nowrap}
th{color:var(--oc-muted);font-size:.8125rem}
th:first-child,td:first-child{padding-left:0;text-align:left;width:100%;max-width:0;overflow:hidden;text-overflow:ellipsis}
tr+tr td{border-top:1px solid var(--oc-border)}
@container (min-width:560px){
  .tiles{grid-template-columns:repeat(4,minmax(0,1fr))}
  .cores{grid-template-columns:repeat(16,minmax(0,1fr))}
  .cores[data-many]{grid-template-columns:repeat(32,minmax(0,1fr))}
}
.compact .tiles{gap:6px}
.compact .tile{display:grid;grid-template-columns:auto minmax(0,1fr);align-content:start;column-gap:6px;height:3.9rem;padding:5px 8px 0;border-radius:8px}
.compact .tile-head{display:contents}
.compact .tile-head>:first-child{grid-column:1/-1;font-size:.75rem;line-height:1.3}
.compact .tile-head>:last-child{grid-area:2/2;align-self:baseline;text-align:right;font-size:.6875rem}
.compact .tile-value{grid-area:2/1;align-self:baseline;font-size:1rem}
.compact .tile .spark{height:16px}
.compact .pane{gap:7px;margin-top:9px}
.compact .cores{gap:2px}
.compact .core{height:1.25rem;border-radius:3px;font-size:.6875rem}
.compact .cores[data-many] .core{height:.75rem}
.compact .programs{row-gap:3px;column-gap:8px;grid-template-columns:minmax(0,1fr) 28% auto}
.compact .note{font-size:.75rem}
.compact th,.compact td{padding:3px 0 3px 7px}
.compact th{font-size:.6875rem}
.compact th:first-child,.compact td:first-child{padding-left:0}
.compact .facts{gap:4px 20px}
`;

const TILES = ['cpu', 'memory', 'gpu', 'disks'] as const;
export type TileId = (typeof TILES)[number];

export const isTileId = (value: unknown): value is TileId => TILES.some((id) => id === value);
/** Past this many threads the numbers no longer fit; the colour and the tooltip still tell. */
const CORES_WITH_NUMBERS = 64;

type TileFace = {
  title: string;
  value: string;
  /** Small text on the right: a temperature, what is free. */
  side: string;
  level: WarningLevel | null;
  history: (number | null)[];
  top?: number;
};

const NO_VALUE = '–';

const levelOf = (stats: Stats, kind: 'cpu' | 'memory' | 'gpu'): WarningLevel | null =>
  stats.warnings.find((warning) => warning.kind === kind)?.level ?? null;

const missingFace = (title: string, source: Unavailable, t: Messages): TileFace =>
  ({ title, value: NO_VALUE, side: describeUnavailable(source, t), level: null, history: [] });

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
      side: cpu.temperature === null ? '' : formatDegrees(cpu.temperature, locale),
      level: levelOf(stats, 'cpu'),
      history: history.cpu,
    };
  }
  if (id === 'memory') {
    if (memory.status !== 'ok') return missingFace(t.memory, memory, t);
    return {
      title: t.memory,
      value: formatPercent(memoryPercent(memory) ?? 0, locale),
      side: format(t.freeSpace, { n: formatBytes(memory.total - memory.used, locale) }),
      level: levelOf(stats, 'memory'),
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
      side: temperature === null ? '' : formatDegrees(temperature, locale),
      level: levelOf(stats, 'gpu'),
      history: history.gpu,
    };
  }
  if (disks.status !== 'ok') return missingFace(t.disks, disks, t);
  const disk = fullestDisk(disks);
  if (!disk) return { title: t.disks, value: NO_VALUE, side: t.noDisks, level: null, history: [] };
  return {
    title: t.disks,
    value: formatBytes(disk.total - disk.used, locale),
    side: format(t.freeOn, { target: disk.mount === '/' ? t.systemDisk : disk.label && !/^[A-Z]:$/i.test(disk.mount) ? disk.label : disk.mount }),
    level: null,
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
  const nodes = [head(cpu.model ?? t.cpu, cpu.limitCores !== null
    ? format(t.coreLimit, { n: formatCores(cpu.limitCores, locale) })
    : format(t.threads, { n: cpu.cores }))];
  if (cpu.perCore.length > 1) {
    const cores = element('div', 'cores');
    if (cpu.perCore.length > CORES_WITH_NUMBERS) cores.dataset.many = '';
    cores.setAttribute('role', 'img');
    cores.setAttribute('aria-label', t.perCore);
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
        level: null,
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
  const speeds = Object.keys(diskSpeeds).length > 0;
  const table = element('table');
  const titles = element('tr');
  titles.append(...[t.disk, t.free, t.full, ...(speeds ? [t.read, t.write] : [])].map((text) => element('th', '', text)));
  table.append(titles);
  for (const disk of disks.items) {
    const percent = diskPercent(disk);
    const row = element('tr');
    const name = element('td', '', diskName(disk, t));
    name.title = `${diskName(disk, t)}: ${format(t.usedOfTotal, { used: formatBytes(disk.used, locale), total: formatBytes(disk.total, locale) })}`;
    row.append(name,
      element('td', '', formatBytes(disk.total - disk.used, locale)),
      element('td', '', formatPercent(percent, locale)));
    if (speeds) {
      const speed = diskSpeeds[disk.mount];
      row.append(...[speed?.read, speed?.write].map((value) => element('td', '', value === undefined ? NO_VALUE : formatSpeed(value, locale))));
    }
    table.append(row);
  }
  return speeds ? [table, element('div', 'note', t.speedNote)] : [table];
};

const PANES = { cpu: cpuPane, memory: memoryPane, gpu: gpuPane, disks: disksPane };

type ReadyContext = Omit<FrameContext, 'state'> & { stats: Stats };

export type TilesView = {
  nodes: HTMLElement[];
  update: (context: ReadyContext) => void;
  /** `null` closes the details. */
  choose: (id: TileId | null) => void;
};

/**
 * The tiles stay the same elements for as long as the frame lives, so a click
 * or the keyboard's focus never falls between two readings. With `onChoose` a
 * click on the open tile closes it, and every choice is reported.
 */
export const createTiles = (onChoose?: (id: TileId | null) => void): TilesView => {
  let chosen: TileId | null = 'cpu';
  let latest: ReadyContext | null = null;

  const tiles = new Map(TILES.map((id) => {
    const node = element('button', 'tile');
    node.type = 'button';
    const title = element('span');
    const side = element('span');
    const top = element('div', 'tile-head');
    top.append(title, side);
    const value = element('div', 'tile-value');
    const graph = element('div');
    node.append(top, value, graph);
    node.addEventListener('click', () => {
      choose(onChoose && chosen === id ? null : id);
      onChoose?.(chosen);
    });
    return [id, { node, title, side, value, graph }];
  }));
  const tileRow = element('div', 'tiles');
  tileRow.append(...[...tiles.values()].map((tile) => tile.node));
  const pane = element('div', 'pane');
  const containerNote = element('div', 'note');
  containerNote.style.marginBottom = '8px';
  containerNote.hidden = true;

  const draw = () => {
    if (!latest) return;
    const { stats, t, locale } = latest;
    const warningTexts = { cpu: t.warnCpu, memory: t.warnMemory, gpu: t.warnGpu };
    for (const [id, tile] of tiles) {
      const face = faceOf(id, stats, t, locale);
      tile.node.setAttribute('aria-pressed', String(id === chosen));
      tile.node.title = face.level && id !== 'disks' ? warningTexts[id] : '';
      tile.title.textContent = face.title;
      tile.side.textContent = face.side;
      tile.side.title = face.side;
      tile.value.textContent = face.value;
      tile.value.className = `tile-value${face.level ? ` ${face.level}` : ''}`;
      tile.graph.replaceChildren(...(face.history.some((point) => point !== null)
        ? [sparkline(face.history, `${face.title} – ${t.history}`, face.top)]
        : []));
    }
    pane.hidden = chosen === null;
    pane.replaceChildren(...(chosen === null ? [] : PANES[chosen](stats, t, locale)));
    containerNote.textContent = stats.environment.container ? `${t.container}: ${t.containerHint}` : '';
    containerNote.hidden = !stats.environment.container;
  };

  const choose = (id: TileId | null) => {
    chosen = id;
    draw();
  };

  return {
    nodes: [containerNote, tileRow, pane],
    update: (context) => {
      latest = context;
      draw();
    },
    choose,
  };
};
