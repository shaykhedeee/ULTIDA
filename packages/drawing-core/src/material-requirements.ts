import { calculateEdgeBandingSummary, nestPanels2D, type NestingSheet, type ProductionSnapshotV1 } from './index.js';
import { nestLaminateFaces } from './laminate-nesting.js';

type SheetRequirement = {
  kind: 'substrate' | 'prelaminated' | 'loose-laminate';
  code: string;
  faceA?: string;
  faceB?: string;
  thicknessMm: number;
  widthMm: number;
  lengthMm: number;
  sheetIds: string[];
  panelIds: string[];
  moduleIds: string[];
  usedAreaSqm: number;
};

export function buildMaterialRequirements(
  snapshot: ProductionSnapshotV1,
  nesting = nestPanels2D(snapshot.parts, snapshot.fabricationRules.sheetWidthMm, snapshot.fabricationRules.sheetHeightMm,
    snapshot.fabricationRules.kerfMm, snapshot.fabricationRules.trimMm),
  laminate = nestLaminateFaces(snapshot),
) {
  const partsById = new Map(snapshot.parts.map(part => [part.partInstanceId, part]));
  const laminateFaces = new Map(laminate.parts.map(face => [face.partInstanceId ?? face.id, face]));
  const grouped = new Map<string, SheetRequirement>();
  function addSheet(sheet: NestingSheet, kind: SheetRequirement['kind']) {
    const { materialCode: code, thicknessMm, sheetWidthMm: widthMm, sheetHeightMm: lengthMm } = sheet;
    const faceA = sheet.surfaceRecipe?.faceA?.code;
    const faceB = sheet.surfaceRecipe?.faceB?.code;
    const key = JSON.stringify([kind, code, thicknessMm, widthMm, lengthMm, faceA, faceB]);
    const requirement = grouped.get(key) ?? {
      kind, code, faceA, faceB, thicknessMm, widthMm, lengthMm,
      sheetIds: [], panelIds: [], moduleIds: [], usedAreaSqm: 0,
    };
    requirement.sheetIds.push(sheet.sheetId);
    requirement.usedAreaSqm += sheet.usedAreaSqm;
    for (const panel of sheet.placedPanels) {
      const panelId = kind === 'loose-laminate' ? laminateFaces.get(panel.partInstanceId)?.sourcePartId : panel.partInstanceId;
      const part = panelId ? partsById.get(panelId) : undefined;
      if (part) {
        requirement.panelIds.push(part.partInstanceId);
        requirement.moduleIds.push(part.moduleId);
      }
    }
    grouped.set(key, requirement);
  }
  for (const sheet of nesting.sheets) addSheet(sheet, sheet.surfaceRecipe ? 'prelaminated' : 'substrate');
  for (const sheet of laminate.sheets) addSheet(sheet, 'loose-laminate');

  const sheets = [...grouped.values()].map(group => ({
    ...group,
    panelIds: [...new Set(group.panelIds)].sort(),
    moduleIds: [...new Set(group.moduleIds)].sort(),
    nestedSheets: group.sheetIds.length,
    usedAreaSqm: Math.round(group.usedAreaSqm * 1000) / 1000,
  }));
  return {
    sceneVersionId: snapshot.savedSceneVersionId ?? snapshot.sceneVersion,
    status: snapshot.status,
    sheets,
    hardware: snapshot.hardware,
    edgeBanding: calculateEdgeBandingSummary(snapshot.parts),
    unresolvedFacePanelIds: laminate.unresolvedPartIds,
    warnings: snapshot.warnings,
    excludedModules: snapshot.excludedModules ?? [],
  };
}
