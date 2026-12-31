import assert from 'node:assert/strict';
import test from 'node:test';
import { plotDxfPlan } from '../src/dxf-plan.js';

const dxf = (units: string, entities: string[]) => [
  '0', 'SECTION', '2', 'HEADER', '9', '$INSUNITS', '70', units, '0', 'ENDSEC',
  '0', 'SECTION', '2', 'ENTITIES', ...entities, '0', 'ENDSEC', '0', 'EOF',
].join('\n');

test('plots ASCII DXF in model space with explicit units, preserving orientation and counting omitted objects', () => {
  const source = dxf('6', [
    '0', 'LINE', '10', '100', '20', '100', '11', '104', '21', '102',
    '0', 'LWPOLYLINE', '70', '1', '10', '100', '20', '100', '10', '102', '20', '100', '10', '102', '20', '101',
    '0', 'LWPOLYLINE', '10', '100', '20', '100', '42', '0.5', '10', '102', '20', '100',
    '0', 'LINE', '67', '1', '10', '1', '20', '1', '11', '9', '21', '9',
    '0', 'INSERT', '2', 'Some Block',
  ]);
  const result = plotDxfPlan(source);
  assert.equal(result.sourceSpanMm, 4000);
  assert.equal(result.omittedEntityCount, 2);
  assert.match(result.svg, /width="1600" height="824"/);
  assert.match(result.svg, /24\.000,800\.000 1576\.000,24\.000/);
  assert.equal((result.svg.match(/<polyline /g) ?? []).length, 2);
  assert.throws(() => plotDxfPlan(dxf('0', [])), /drawing units/);
  assert.throws(() => plotDxfPlan(dxf('4', [])), /no supported straight/);
});
