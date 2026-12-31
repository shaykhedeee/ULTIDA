const MILLIMETRES_PER_UNIT: Partial<Record<number, number>> = { 1: 25.4, 2: 304.8, 4: 1, 5: 10, 6: 1000 };
type Group = { code: number; value: string };
type Point = { x: number; y: number };

export function plotDxfPlan(text: string) {
  if (text.length > 8 * 1024 * 1024) throw new Error('Export an ASCII DXF of the floor-plan layers under 8 MB.');
  const lines = text.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
  if (lines.length % 2 !== 0 || lines.length > 600_000) {
    throw new Error('Choose an ASCII DXF with up to 300,000 CAD groups.');
  }
  const groups: Group[] = [];
  for (let index = 0; index < lines.length; index += 2) {
    const code = lines[index].trim();
    if (!/^\d+$/.test(code)) throw new Error('Choose an ASCII DXF. Binary DXF must be exported as ASCII first.');
    groups.push({ code: Number(code), value: lines[index + 1].trim() });
  }
  const header = groups.findIndex((group, index) => group.code === 0 && group.value === 'SECTION'
    && groups[index + 1]?.code === 2 && groups[index + 1]?.value === 'HEADER');
  const headerEnd = groups.findIndex((group, index) => index > header && group.code === 0 && group.value === 'ENDSEC');
  const units = groups.findIndex((group, index) => index > header && index < headerEnd && group.code === 9 && group.value === '$INSUNITS');
  const scale = header >= 0 && units >= 0 && groups[units + 1]?.code === 70
    ? MILLIMETRES_PER_UNIT[Number(groups[units + 1].value)] : undefined;
  if (!scale) throw new Error('Set the DXF drawing units to millimetres, centimetres, metres, inches, or feet before exporting.');
  const entities = groups.findIndex((group, index) => group.code === 0 && group.value === 'SECTION'
    && groups[index + 1]?.code === 2 && groups[index + 1]?.value === 'ENTITIES');
  if (entities < 0) throw new Error('The DXF has no ENTITIES section.');

  const paths: Point[][] = [];
  const omitted = new Map<string, number>();
  let vertexCount = 0;
  for (let start = entities + 2; start < groups.length;) {
    const entity = groups[start];
    if (entity.code !== 0 || entity.value === 'ENDSEC' || entity.value === 'EOF') break;
    let end = start + 1;
    while (end < groups.length && groups[end].code !== 0) end += 1;
    const fields = groups.slice(start + 1, end);
    start = end;
    const number = (code: number) => {
      const value = fields.find(field => field.code === code)?.value;
      return value ? Number(value) : NaN;
    };
    if (number(67) === 1 || (fields.some(field => field.code === 410) && !fields.some(field => field.code === 410 && field.value.toLowerCase() === 'model'))) continue;
    const isPlanar = fields.every(field => ![30, 31, 38, 42, 210, 220, 230].includes(field.code)
      || Number(field.value) === (field.code === 230 ? 1 : 0));
    const points: Point[] = [];
    if (isPlanar && entity.value === 'LINE') {
      points.push({ x: number(10), y: number(20) }, { x: number(11), y: number(21) });
    } else if (isPlanar && entity.value === 'LWPOLYLINE') {
      for (let index = 0; index < fields.length; index += 1) {
        if (fields[index].code !== 10) continue;
        const y = fields[index + 1];
        points.push({ x: Number(fields[index].value || NaN), y: y?.code === 20 ? Number(y.value || NaN) : NaN });
      }
      if (points.length && (number(70) & 1)) points.push(points[0]);
    }
    if (points.length < 2 || points.some(({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y))) {
      omitted.set(entity.value, (omitted.get(entity.value) ?? 0) + 1);
      continue;
    }
    vertexCount += points.length;
    if (vertexCount > 50_000) throw new Error('Export only the floor-plan layers and try this DXF again.');
    paths.push(points);
  }
  if (!paths.length) throw new Error('The DXF contains no supported straight LINE or LWPOLYLINE geometry.');

  const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const points of paths) {
    for (const { x, y } of points) {
      bounds.minX = Math.min(bounds.minX, x);
      bounds.minY = Math.min(bounds.minY, y);
      bounds.maxX = Math.max(bounds.maxX, x);
      bounds.maxY = Math.max(bounds.maxY, y);
    }
  }
  const span = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
  if (!Number.isFinite(span * scale) || span <= 0) throw new Error('The DXF has invalid drawing extents.');

  const padding = 24;
  const plotSize = 1600 - padding * 2;
  const width = Math.ceil((bounds.maxX - bounds.minX) / span * plotSize) + padding * 2;
  const height = Math.ceil((bounds.maxY - bounds.minY) / span * plotSize) + padding * 2;
  const polylines = paths.map(points => `<polyline points="${points.map(({ x, y }) =>
    `${((x - bounds.minX) / span * plotSize + padding).toFixed(3)},${((bounds.maxY - y) / span * plotSize + padding).toFixed(3)}`).join(' ')}"/>`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="white"/><g fill="none" stroke="black" stroke-width="3">${polylines.join('')}</g></svg>`;
  return {
    svg,
    omittedEntityCount: [...omitted.values()].reduce((total, count) => total + count, 0),
    sourceSpanMm: span * scale,
  };
}
