import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMaterialRequirements, DEFAULT_FABRICATION_RULES_V1, type ProductionSnapshotV1 } from '../src/index.js';

test('groups work from the saved revision and orders no loose faces for prelaminated stock', () => {
  const oak = { code: 'OAK', thicknessMm: 1, stockWidthMm: 2440, stockHeightMm: 1220, allowanceMm: 5, grain: 'length' as const };
  const panel: ProductionSnapshotV1['parts'][number] = {
    id: 'panel-a', partInstanceId: 'panel-a', sourcePartId: 'design-part-a', roomId: 'kitchen', moduleId: 'cabinet-a',
    semanticType: 'shutter', family: 'kitchen-base', partName: 'Door', materialCode: 'PLY-18', thicknessMm: 18,
    lengthMm: 720, widthMm: 500, grainDirection: 'none', edging: 'none', quantity: 1, status: 'approved',
    surfaceRecipe: { mode: 'laminate_after_cut', faceA: oak, faceB: null },
  };
  const snapshot: ProductionSnapshotV1 = {
    schema: 'production.snapshot.v1', projectId: 'project', savedSceneVersionId: 'saved-kitchen', sceneVersion: '2',
    status: 'approved', fabricationRules: DEFAULT_FABRICATION_RULES_V1, warnings: [], hardware: [],
    parts: [panel, { ...panel, id: 'panel-b', partInstanceId: 'panel-b', sourcePartId: 'design-part-b', moduleId: 'cabinet-b',
      surfaceRecipe: { mode: 'prelaminated', faceA: oak, faceB: null } },
    { ...panel, id: 'panel-c', partInstanceId: 'panel-c', sourcePartId: 'design-part-c', surfaceRecipe: undefined }],
  };
  const requirements = buildMaterialRequirements(snapshot);
  assert.equal(requirements.sceneVersionId, 'saved-kitchen');
  assert.deepEqual(requirements.unresolvedFacePanelIds, ['panel-c']);
  const laminate = requirements.sheets.filter(row => row.kind === 'loose-laminate');
  assert.equal(laminate.length, 1);
  assert.equal(laminate[0].nestedSheets, 1);
  assert.deepEqual(laminate[0].panelIds, ['panel-a']);
  assert.deepEqual(laminate[0].moduleIds, ['cabinet-a']);
  assert.deepEqual(requirements.sheets.find(row => row.kind === 'prelaminated')?.panelIds, ['panel-b']);
});
