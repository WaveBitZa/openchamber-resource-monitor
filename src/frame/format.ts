import { format, type Messages } from '../i18n/messages.ts';
import type { Disk, Unavailable } from '../shared/stats.ts';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** Binary sizes with decimal-looking units, like Finder and Explorer: 17.6 GB, or `short` 18 GB. */
export const formatBytes = (bytes: number, locale: string, short = false): string => {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= (short ? 10 : 100) || unit === 0 ? 0 : 1;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value)} ${UNITS[unit]}`;
};

/** "24.8 GB of 31.9 GB", then the same in ever less room. */
export const usedOfTotalTexts = (used: number, total: number, t: Messages, locale: string): string[] => {
  const texts = (short: boolean) => {
    const [left, right] = [formatBytes(used, locale, short), formatBytes(total, locale, short)];
    const unit = right.slice(right.lastIndexOf(' '));
    return { left, right, bare: left.endsWith(unit) ? left.slice(0, -unit.length) : left };
  };
  const full = texts(false);
  const short = texts(true);
  return [
    format(t.usedOfTotal, { used: full.left, total: full.right }),
    format(t.usedOfTotal, { used: full.bare, total: full.right }),
    format(t.usedOfTotal, { used: short.bare, total: short.right }),
    `${short.bare}/${short.right}`,
  ];
};

export const formatPercent = (value: number, locale: string, digits = 0): string =>
  new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: digits, minimumFractionDigits: digits })
    .format(Number(value.toFixed(digits)) / 100);

export const formatNumber = (value: number, locale: string, digits = 2): string =>
  new Intl.NumberFormat(locale, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value);

export const formatDegrees = (value: number, locale: string): string => `${formatNumber(value, locale, 0)} °C`;

/** Megabytes per second without the unit, for a column that names it. */
export const formatSpeed = (bytes: number, locale: string): string => {
  const value = bytes / 1024 ** 2;
  return formatNumber(value, locale, value >= 99.95 ? 0 : 1);
};

export const formatCores = (value: number, locale: string): string =>
  new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);

export const describeUnavailable = (source: Unavailable, t: Messages): string => {
  if (source.reason === 'tool-missing') return format(t.reasonToolMissing, { tool: source.tool ?? '?' });
  if (source.reason === 'no-device') return t.reasonNoDevice;
  if (source.reason === 'unsupported') return t.reasonUnsupported;
  return t.reasonFailed;
};

/** "Windows (C:)", "My Stick (/Volumes/My Stick)", "System (/)", or the bare mount. */
export const diskName = (disk: Pick<Disk, 'mount' | 'label'>, t: Messages): string => {
  if (disk.label) return `${disk.label} (${disk.mount})`;
  if (disk.mount === '/') return `${t.systemDisk} (/)`;
  return disk.mount;
};
