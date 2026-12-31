const SVG = 'http://www.w3.org/2000/svg';
const HEIGHT = 100;

/**
 * Line and soft area for 0..`top` points, oldest left. Gaps (`null`) split the
 * line rather than drawing it at 0. The points always span the full width, so
 * a chart that has just started is not mostly empty.
 */
export const sparkline = (points: (number | null)[], label: string, top = 100): SVGSVGElement => {
  const svg = document.createElementNS(SVG, 'svg');
  // One reading is a flat line, not nothing.
  const known = points.slice(Math.max(0, points.findIndex((point) => point !== null)));
  const drawn = known.length === 1 ? [...known, ...known] : known;
  const width = Math.max(1, drawn.length - 1);
  svg.setAttribute('viewBox', `0 0 ${width} ${HEIGHT}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'spark');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  const segments: string[][] = [];
  let segment: string[] = [];
  drawn.forEach((point, index) => {
    if (point === null) {
      if (segment.length) segments.push(segment);
      segment = [];
      return;
    }
    const y = HEIGHT - (Math.min(top, Math.max(0, point)) / top) * HEIGHT;
    segment.push(`${index},${y.toFixed(1)}`);
  });
  if (segment.length) segments.push(segment);
  for (const coords of segments) {
    const first = coords[0]?.split(',')[0];
    const last = coords[coords.length - 1]?.split(',')[0];
    const area = document.createElementNS(SVG, 'polygon');
    area.setAttribute('points', `${first},${HEIGHT} ${coords.join(' ')} ${last},${HEIGHT}`);
    area.setAttribute('class', 'spark-area');
    const line = document.createElementNS(SVG, 'polyline');
    line.setAttribute('points', coords.join(' '));
    line.setAttribute('class', 'spark-line');
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    svg.append(area, line);
  }
  return svg;
};

export const SPARKLINE_CSS = `
.spark{display:block;width:100%;height:26px}
.spark-area{fill:var(--oc-primary);opacity:.14}
.spark-line{fill:none;stroke:var(--oc-primary);stroke-width:1.5;stroke-linejoin:round}
`;
