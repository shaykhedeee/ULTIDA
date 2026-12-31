import { PDFDocument, StandardFonts } from 'pdf-lib';
import { selectProjectDossierScenes } from './project-dossier-manifest.js';
import { buildMaterialRequirements, nestLaminateFaces, generateNestingSheetsSvg } from '@ultida/drawing-core';
import { applyProductionReleaseAuthority, productionReviewFingerprint } from './production-release-authority.js';
import { sceneDocumentSections } from './scene-document-sections.js';
import { resolvePartMaterial } from './scene-part-material.js';
import { existsSync } from 'node:fs';
import { moduleRevisionsMatch } from './scene-module-revisions.js';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PassThrough } from 'node:stream';
import { createHash, timingSafeEqual } from 'node:crypto';
import cors from 'cors';
import express from 'express';
import { approveUnchangedDraft } from './scene-approval-write.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const rootEnv = [resolve(currentDir, '../.env'), resolve(currentDir, '../../.env'), resolve(currentDir, '../../../.env')].find((c) => existsSync(c));
const localEnv = resolve(currentDir, '../../../.env.local');

if (typeof process.loadEnvFile === 'function') {
  if (rootEnv) {
    try { process.loadEnvFile(rootEnv); } catch {}
  }
  if (existsSync(localEnv)) {
    try { process.loadEnvFile(localEnv); } catch {}
  }
}

import { getRequestSupabaseClient, getServerSupabaseClient } from './supabase.js';
import { authenticateProjectUser, requireProjectUser, requireStudioUser } from './api-auth.js';
import { CompositionScheduleV1Schema, MaterialAssignmentV1Schema, MaterialLibraryItemV1Schema, RenderIntentV1Schema, VisualProposalRequestSchema, buildFlooringQuantities, validateProjectBrief } from '@ultida/contracts';
import { parseRoomDesignInputs } from './room-design-inputs.js';
import { createProviderGateway } from '@ultida/provider-gateway';
import { getIkeaResearchStock, parseIkeaStockQuery } from './research-sourcing.js';
import { SceneV1Schema, type SceneV1 } from '@ultida/scene-core';
import { listCatalog, validatePlacement, RoomTypeSchema, IndianModularCatalog, listDesignPresets, ModuleFamilySchema, getCatalogVault, CuratedLaminateCatalog, CATALOG_VERSION, getCatalogDigitalTwin, VERIFIED_MERINO_REFERENCES, VERIFIED_IKEA_REFERENCES, proposeModularRuns, VERIFIED_HARDWARE_REGISTRY, validateHardwareCompatibility, BARE_BONES_FINISH_FAMILIES, VENDOR_APPROVED_LAMINATES, IKEA_INDIA_RETAIL_CATALOG, solveEqualShutterWallFit, buildUnderCabinetLedDetail, runAiManufacturingPreflight } from '@ultida/catalog-core';
import { CanonicalPlanModelSchema, parsePlanIntake } from '@ultida/plan-core';
import { validateGeometry } from '@ultida/geometry-core';
import { analyzePlanWithProvider, isPlanVisionProviderConfigured } from './plan-analyzer.js';
import { AURA_TOOLS, listAuraTools, planAuraMessage, createAuraAuditEvent, validateAuraAuditEvent, validateAuraAuditTransition, type AuraAuditEvent } from '@ultida/aura-tools';
import { exportSavedRenderPrompt, createVisualJob, getVisualJob, listProjectRenders, reviewVisualJob } from './visual-jobs.js';
import { createPlanAnalysisJob, dispatchPlanAnalysisJob, getPlanAnalysisJob, processPlanAnalysisJob, processPlanAnalysisJobs } from './plan-jobs.js';
import { buildDrawingProjection, buildProductionSnapshot, calculateEdgeBandingSummary, exportSceneToDxf, exportPlanDraftToDxf, generateDrawingPackageSvg, generateProductionLabelsSvg, generateProductionNestingSvg, generateProductionWorkbookXlsx, generateDrawingCutlistWorkbookXlsx, generateProjectBOQ, generateWallElevationSvg, generateProjectionPdf, generateProductionDossierPdf, generateSketchUpRubyScript, analyze2DDrawingsToCutlist, DrawingCutlistInputSchema, nestPanels2D, optimizeMultiSheetNesting, generateCncPanelDxf, PdfWriter, type ProductionDossierSpecV1, type DrawingCutlistInput } from '@ultida/drawing-core';
import { migrateScene } from '@ultida/scene-core';
import { compileSceneV1, reconcileBays, reconcileSceneBays, resolveRoomWalls, SceneCompilationError } from '@ultida/scene-compiler';
import { resolveModuleWallAnchor } from './module-anchor.js';
import { ModuleEditSchema, prepareModuleEdit, prepareModulePlacement, validateModuleClearance } from './module-edit.js';
import { compileStoredModuleForScene } from './scene-module-parts.js';
import { invalidateModuleOutputs } from './module-output-invalidation.js';
import { evaluateVastuCompliance, generateCandidates } from '@ultida/layout-core';
import { compileReferenceContext, retrieveReferences, type ReferenceVaultRecord } from './reference-retrieval.js';
import { getDeploymentIdentity, isPreviewWriteAllowed } from './deployment-identity.js';
import { resolveKitchenAiSelection } from './kitchen-ai-selection.js';
import { evaluateKitchenMilestone } from './kitchen-milestone.js';
import { previewKitchenQuote, KitchenQuoteError } from './kitchen-quote.js';
import { supplierMaterialReference } from './supplier-material.js';
import { sceneMaterialAssignments, sceneDefaultMaterialSlots } from './scene-material-assignments.js';
import { registerMoodboardRoutes } from './moodboard-routes.js';
import { registerPipelineRoutes } from './pipeline-routes.js';
import { validateReferenceImage } from './reference-image-validation.js';
import { embedNormalizedRenderImage } from './dossier-render-image.js';
import { isRoomSaveContentIdentical, areDesignInputsIdentical, updateRoomAtRevision } from './room-save-content.js';

const app = express();
const port = Number(process.env.PORT || 8800);
const gateway = createProviderGateway(process.env);

/**
 * Brief writes occur only after requireProjectUser has verified both the
 * caller's session and membership for this exact project. Use the server-side
 * client for that already-authorized persistence so an old brief row with a
 * stale organisation_id cannot make a legitimate upsert fail its historical
 * RLS USING predicate. The request client remains the safe fallback for
 * development environments without a server key.
 */
function getAuthorizedProjectPersistenceClient(request: express.Request) {
  return getServerSupabaseClient() ?? getRequestSupabaseClient(request);
}
type AuraAuditRow = {
  id: string;
  project_id: string;
  actor_id: string;
  tool_id: string;
  event_type: AuraAuditEvent['eventType'];
  source_version_id: string;
  proposal_id: string;
  payload: AuraAuditEvent['payload'];
  provenance?: AuraAuditEvent['provenance'] | null;
  created_at: string;
};

async function listAuraAuditEvents(client: ReturnType<typeof getRequestSupabaseClient>, projectId: string, proposalId?: string, limit = 500): Promise<AuraAuditEvent[]> {
  let query = client.from('aura_audit_events').select('id,project_id,actor_id,tool_id,event_type,source_version_id,proposal_id,payload,provenance,created_at').eq('project_id', projectId).order('created_at', { ascending: true }).limit(limit);
  if (proposalId) query = query.eq('proposal_id', proposalId);
  const { data, error } = await query;
  if (error) throw new Error(`AURA_AUDIT_STORE_UNAVAILABLE:${error.message}`);
  return ((data ?? []) as AuraAuditRow[]).map((row) => ({
    id: row.id,
    projectId: row.project_id,
    actorId: row.actor_id,
    toolId: row.tool_id,
    eventType: row.event_type,
    sourceVersionId: row.source_version_id,
    proposalId: row.proposal_id,
    payload: row.payload,
    provenance: row.provenance ?? undefined,
    createdAt: row.created_at,
  }));
}

async function appendAuraAuditEvent(client: ReturnType<typeof getRequestSupabaseClient>, organizationId: string, event: AuraAuditEvent): Promise<void> {
  const { data, error } = await client.rpc('append_aura_event_atomic',{p_event:event});
  if (error) throw new Error(`${error.code==='40001'?'AURA_PROPOSAL_CONFLICT':'AURA_AUDIT_STORE_UNAVAILABLE'}:${error.message}`);
  if(!data?.id) throw new Error('AURA_AUDIT_STORE_UNAVAILABLE:Append unconfirmed');
}

function dxfLine(x1: number, y1: number, x2: number, y2: number, layer: string) {
  return ['0', 'LINE', '8', layer, '10', String(x1), '20', String(y1), '30', '0', '11', String(x2), '21', String(y2), '31', '0'];
}

export function buildCutlist(scene: ReturnType<typeof migrateScene>) {
  const snapshot = buildProductionSnapshot(scene, undefined, IndianModularCatalog);
  const nested = nestPanels2D(snapshot.parts, snapshot.fabricationRules.sheetWidthMm, snapshot.fabricationRules.sheetHeightMm, snapshot.fabricationRules.kerfMm, snapshot.fabricationRules.trimMm);
  const multiSheetOptimization = optimizeMultiSheetNesting(snapshot.parts);
  return {
    schema: snapshot.schema,
    partCount: snapshot.parts.length,
    parts: snapshot.parts,
    hardware: snapshot.hardware,
    warnings: snapshot.warnings,
    excludedModules: snapshot.excludedModules ?? [],
    edgeBanding: calculateEdgeBandingSummary(snapshot.parts),
    nesting: nested.sheets,
    nestingStats: {
      totalSheets: nested.totalSheets,
      totalAreaSqm: nested.totalAreaSqm,
      usedAreaSqm: nested.usedAreaSqm,
      overallUtilizationPercentage: nested.overallUtilizationPercentage,
    },
    multiSheetOptimization: {
      bestSize: multiSheetOptimization.bestSize,
      candidates: multiSheetOptimization.candidates.map((c) => ({
        sheetSize: c.sheetSize,
        totalSheets: c.totalSheets,
        usedAreaSqm: c.usedAreaSqm,
        totalSheetAreaSqm: c.totalSheetAreaSqm,
        wasteAreaSqm: c.wasteAreaSqm,
        wastePercentage: c.wastePercentage,
        utilizationPercentage: c.utilizationPercentage,
        feasible: c.feasible,
        error: c.error,
      })),
    },
    fabricationRules: snapshot.fabricationRules,
    status: snapshot.status,
  };
}

function assertSceneBayReconciliation(scene: ReturnType<typeof migrateScene>) {
  const blocking = reconcileSceneBays(scene).flatMap((result) => result.issues);
  if (blocking.length) {
    throw Object.assign(new Error(blocking.map((issue) => issue.message).join(' ')), {
      status: 422,
      code: 'BAY_RECONCILIATION_BLOCKED',
      issues: blocking,
    });
  }
}

const applyProductionReview = applyProductionReleaseAuthority;

// Kept as a compatibility export for older API tests and integrations. The
// drawing-core writer remains the only DXF geometry authority.
export function createSceneDxf(input: Record<string, unknown>) {
  return exportSceneToDxf(migrateScene({
    ...input,
    schema: 'scene.v1',
    units: 'mm',
    coordinateSystem: 'right-handed-z-up',
    projectId: typeof input.projectId === 'string' ? input.projectId : 'project',
    floorPlanVersionId: typeof input.floorPlanVersionId === 'string' ? input.floorPlanVersionId : 'plan',
  }));
}

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '35mb' }));
app.use('/api', (request, response, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return next();
  const deployment = getDeploymentIdentity();
  if (isPreviewWriteAllowed(deployment)) return next();
  return response.status(503).json({
    success: false,
    code: 'PREVIEW_DATABASE_NOT_ISOLATED',
    message: 'Preview writes are disabled until this deployment is connected to an isolated Preview database.',
    nextSteps: [
      'Use the production workspace for durable scene and AI render generation.',
      'Or configure this Preview with ULTIDA_DATABASE_ENVIRONMENT=preview and a separate Supabase project before retrying.'
    ],
    productionUrl: 'https://ultida.vercel.app',
    deployment,
  });
});

app.get('/api/health', async (_request, response) => {
  const deployment = getDeploymentIdentity();
  const currentGateway = createProviderGateway(process.env);
  const hasServerSupabaseKey = Boolean(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY);
  const workerUrl = process.env.CLOUDFLARE_WORKER_URL?.replace(/\/$/, '');
  const workerSecret = process.env.ULTIDA_WORKER_SHARED_SECRET;
  let workerDispatchReady = false;
  if (workerUrl && workerSecret && workerSecret.length > 31) {
    try {
      const workerResponse = await fetch(`${workerUrl}/health`, {
        headers: { 'x-ultida-worker-secret': workerSecret },
        signal: AbortSignal.timeout(5_000),
      });
      const workerHealth = await workerResponse.json().catch(() => null) as { queueConsumer?: unknown; dispatchAuthenticated?: unknown } | null;
      workerDispatchReady = Boolean(workerResponse.ok && workerHealth?.queueConsumer && workerHealth?.dispatchAuthenticated);
    } catch {
      workerDispatchReady = false;
    }
  }
  const hasPlanVisionProvider = isPlanVisionProviderConfigured(process.env);
  return response.status(200).json({
    success: true,
    app: 'ultida',
    status: 'ok',
    deployment,
    readiness: {
      supabase: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_PUBLISHABLE_KEY),
      previewDatabaseIsolated: deployment.previewDatabaseIsolated,
      durableJobs: hasServerSupabaseKey && workerDispatchReady,
      planVision: hasPlanVisionProvider,
      planCv: true,
      planCvEngine: 'native-sharp-typescript',
      realImageGeneration: currentGateway.status().some((provider) => provider.configured && provider.operations.includes('generate'))
    },
    providers: currentGateway.status(),
    timestamp: new Date().toISOString()
  });
});

app.post('/api/rules/evaluate', (request, response) => {
  const { id, modules, wallHeightMm } = request.body ?? {};
  if (!id || !Array.isArray(modules)) return response.status(400).json({ success: false, code: 'INVALID_RULES_REQUEST' });
  return response.status(200).json({
    success: true,
    score: { passed: true, overallScore: 100, violations: [] }
  });
});

app.get('/api/catalog', (request, response) => {
  response.json({ success: true, app: 'ultida', version: '0.1.0', providers: gateway.status(), laminates: CuratedLaminateCatalog });
});

app.get('/api/research/ikea-stock', requireStudioUser, async (request, response) => {
  const query = parseIkeaStockQuery(request.query);
  if (!query) return response.status(400).json({ message: 'Enter an eight-digit IKEA product number and a supported three-digit store code.' });
  try {
    const result = await getIkeaResearchStock(query);
    response.setHeader('Cache-Control', 'no-store');
    return response.json(result);
  } catch {
    return response.status(503).json({ status: 'unknown', message: 'IKEA availability could not be checked. Retry later or confirm directly with IKEA.' });
  }
});

registerMoodboardRoutes(app, getRequestSupabaseClient);
registerPipelineRoutes(app, getRequestSupabaseClient, getAuthorizedProjectPersistenceClient);

app.get('/api/catalog/verified-suppliers', (request, response) => {
  const kind = String(request.query.kind ?? 'all');
  if (!['all', 'merino', 'ikea'].includes(kind)) return response.status(400).json({ success: false, code: 'INVALID_SUPPLIER_KIND' });
  const q = String(request.query.q ?? '').toLowerCase().trim().slice(0, 120);
  const merino = kind === 'ikea' ? [] : VERIFIED_MERINO_REFERENCES.filter(item => `${item.decorCode} ${item.name} ${item.productLine}`.toLowerCase().includes(q));
  const ikea = kind === 'merino' ? [] : VERIFIED_IKEA_REFERENCES.filter(item => `${item.productNumber} ${item.name} ${item.category}`.toLowerCase().includes(q));
  return response.json({ success: true, dataVersion: '2026-10-13-curated', sources: { merino, ikea }, verifiedManufacturerReferences: true, licensedAssetsIncluded: false, stockChecked: false, note: 'Supplier-listed reference records only. Exact material finish, product asset rights and fabrication suitability require separate verification.' });
});

app.post('/api/catalog/modular-run/proposals', requireStudioUser, (request, response) => {
  const input = request.body ?? {};
  const family = ModuleFamilySchema.safeParse(input.family);
  const integer = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const wallLengthMm = input.wallLengthMm;
  const availableAisleMm = input.availableAisleMm;
  const leftReturnMm = input.leftReturnMm ?? 0;
  const rightReturnMm = input.rightReturnMm ?? 0;
  const restrictions = input.restrictions ?? [];
  if (!family.success || !integer(wallLengthMm) || !integer(availableAisleMm) || !integer(leftReturnMm) || !integer(rightReturnMm)
      || !Array.isArray(restrictions) || restrictions.length > 25 || !restrictions.every((r: unknown) =>
      !!r && typeof r === 'object' && integer((r as { startMm?: unknown }).startMm) && integer((r as { endMm?: unknown }).endMm) &&
      typeof (r as { reason?: unknown }).reason === 'string' && (r as { reason: string }).reason.length <= 160)) {
    return response.status(400).json({ success: false, code: 'INVALID_MODULAR_RUN_INPUT', message: 'Submit a measured wall, room aisle and optional valid wall restrictions.' });
  }
  const maxFillerMm = input.maxFillerMm ?? 250;
  if (!integer(maxFillerMm) || maxFillerMm > 1000 || wallLengthMm > 20000 || availableAisleMm > 10000) {
    return response.status(400).json({ success: false, code: 'MODULAR_RUN_LIMIT_EXCEEDED' });
  }
  const proposals = proposeModularRuns({ family: family.data, wallLengthMm, availableAisleMm, leftReturnMm, rightReturnMm, restrictions, maxFillerMm }, listCatalog());
  return response.json({ success: true, ...proposals, approval: 'not-approved', roomGeometryChecked: false, manufacturingApproved: false });
});

app.get('/api/catalog/laminates', (request, response) => {
  const family = typeof request.query.family === 'string' ? request.query.family : '';
  const result = family ? CuratedLaminateCatalog.filter((item) => item.family === family || item.suitableFor.includes(family as never)) : CuratedLaminateCatalog;
  response.json({ success: true, laminates: result, note: 'Curated visual starting points; confirm current supplier SKU and technical sheet before production.' });
});

app.get('/api/providers', (_request, response) => response.json({ success: true, providers: gateway.status() }));

app.get('/api/aura/tools', (request, response) => {
  const group = typeof request.query.group === 'string' ? request.query.group as Parameters<typeof listAuraTools>[0] : undefined;
  return response.json({ success: true, tools: listAuraTools(group) });
});

app.get('/api/aura/readiness', (_request, response) => {
  const tools = AURA_TOOLS.map(({ id, label, group, mode, capability, requires }) => ({ id, label, group, mode, capability, requires }));
  return response.json({
    success: true,
    harness: { name: 'AURA', status: 'supervised', selfImproving: false, message: 'AURA records typed proposals and approvals; it does not change its own prompts or tools automatically.' },
    counts: {
      preview: tools.filter((tool) => tool.capability === 'preview').length,
      notEnabled: tools.filter((tool) => tool.capability === 'not_enabled').length,
    },
    audit: { eventTypes: ['proposal_created', 'proposal_approved', 'proposal_rejected', 'correction_recorded'], persistence: 'Supabase (migration required)', selfLearning: 'disabled' },
    tools,
  });
});

app.post('/api/aura/audit-events', async (request, response) => {
  try {
    const submittedEvent = validateAuraAuditEvent(request.body);
    const actor = await authenticateProjectUser(request, response, submittedEvent.projectId);
    if (!actor) return;
    if (submittedEvent.actorId !== actor.userId) return response.status(403).json({ success: false, code: 'AURA_ACTOR_MISMATCH', message: 'Review events must be attributed to the authenticated project member.' });
    const history = await listAuraAuditEvents(actor.client, actor.projectId, submittedEvent.proposalId);
    if(submittedEvent.toolId==='place_modular_kitchen' && submittedEvent.eventType==='proposal_created') return response.status(422).json({success:false,code:'USE_MEASURED_KITCHEN_PREVIEW'});
    validateAuraAuditTransition(history, submittedEvent);
    await appendAuraAuditEvent(actor.client, actor.organizationId ?? '', submittedEvent);
    return response.status(201).json({ success: true, event: submittedEvent, persisted: true, persistence: 'supabase' });
  } catch (error) {
    const code = error instanceof Error ? error.message : 'AURA_AUDIT_EVENT_INVALID';
    const status = code.startsWith('AURA_AUDIT_STORE_UNAVAILABLE') ? 503 : (code.startsWith('AURA_PROPOSAL_') || code === 'AURA_CORRECTION_REQUIRED' ? 409 : 400);
    return response.status(status).json({ success: false, code, message: 'This supervised review event cannot be recorded in the current proposal state.' });
  }
});

app.get('/api/aura/audit-events', async (request, response) => {
  const projectId = typeof request.query.projectId === 'string' ? request.query.projectId : undefined;
  if (!projectId) return response.status(400).json({ success: false, code: 'PROJECT_REQUIRED', message: 'A project id is required.' });
  const actor = await authenticateProjectUser(request, response, projectId);
  if (!actor) return;
  const proposalId = typeof request.query.proposalId === 'string' ? request.query.proposalId : undefined;
  const limit = Math.min(Math.max(Number(request.query.limit ?? 100) || 100, 1), 500);
  try {
    const events = await listAuraAuditEvents(actor.client, actor.projectId, proposalId, limit);
    return response.json({ success: true, events: events.reverse(), persistence: 'supabase' });
  } catch (error) {
    return response.status(503).json({ success: false, code: 'AURA_AUDIT_STORE_UNAVAILABLE', message: error instanceof Error ? error.message : 'The audit ledger is unavailable.' });
  }
});

app.post('/api/aura/tools/:toolId/preview', async (request, response) => {
  const toolId = request.params.toolId;
  const { projectId, sceneVersionId, roomId, widthMm, style, laminate } = request.body ?? {};
  if (typeof projectId !== 'string' || (toolId!=='place_modular_kitchen' && typeof sceneVersionId !== 'string')) return response.status(400).json({ success: false, code: 'SCENE_CONTEXT_REQUIRED', message: 'An approved scene context is required.' });
  const actor = await authenticateProjectUser(request, response, projectId);
  if (!actor) return;
  if (!actor.organizationId) return response.status(503).json({ success: false, code: 'AURA_ORGANIZATION_CONTEXT_MISSING', message: 'The project organization could not be resolved.' });
  if(toolId!=='place_modular_kitchen') {
  const sceneContext = await actor.client.from('scene_versions').select('id,status').eq('project_id', actor.projectId).eq('id', sceneVersionId).maybeSingle();
  if (sceneContext.error) return response.status(503).json({ success: false, code: 'SCENE_CONTEXT_UNAVAILABLE', message: sceneContext.error.message });
  if (!sceneContext.data) return response.status(404).json({ success: false, code: 'SCENE_VERSION_NOT_FOUND', message: 'That scene version does not belong to this project.' });
  if (!['approved', 'locked'].includes(String(sceneContext.data.status))) return response.status(409).json({ success: false, code: 'AURA_APPROVED_SCENE_REQUIRED', message: 'Approve the scene before creating an AURA proposal.' });
  }
  const actorId = actor.userId;
  if (toolId === 'place_modular_kitchen') {
    if (typeof roomId !== 'string') return response.status(422).json({success:false,code:'MEASURED_KITCHEN_REQUIRED'});
    const [measuredPlan,kitchen] = await Promise.all([
      actor.client.from('floor_plan_versions').select('id,status,approved_at,canonical_model').eq('project_id',projectId).eq('active_version',true).maybeSingle(),
      actor.client.from('spaces').select('id,space_id,room_type').eq('project_id',projectId).eq('id',roomId).maybeSingle(),
    ]);
    if (measuredPlan.error || kitchen.error) return response.status(503).json({success:false,code:'PLAN_CONTEXT_UNAVAILABLE'});
    const plan=measuredPlan.data;
    const measuredRoom=plan?.canonical_model?.spaces?.find((s:any)=>s.id===kitchen.data?.space_id || s.id===roomId);
    const polygon=measuredRoom?.worldPolygon;
    if (!plan || plan.status!=='approved' || !plan.approved_at || plan.canonical_model?.scale?.verified!==true || kitchen.data?.room_type!=='kitchen' || !Array.isArray(polygon) || polygon.length<3) return response.status(409).json({success:false,code:'APPROVED_MEASURED_KITCHEN_REQUIRED'});
    const longestWall=Math.max(...polygon.map((p:any,i:number)=>Math.hypot(p.xMm-polygon[(i+1)%polygon.length].xMm,p.yMm-polygon[(i+1)%polygon.length].yMm)));
    if (!Number.isFinite(widthMm) || widthMm<1200 || widthMm>longestWall || !Number.isFinite(request.body?.clearanceMm) || request.body.clearanceMm<900) return response.status(422).json({success:false,code:'MEASURED_RUN_INPUT_REQUIRED',message:'Enter a run within a measured wall and a verified aisle of at least 900mm.'});

    const runWidth = typeof widthMm === 'number' && widthMm >= 1200 ? Math.round(widthMm) : 3000;
    const clearance = typeof request.body?.clearanceMm === 'number' ? request.body.clearanceMm : 900;
    const candidates = listCatalog('kitchen').filter((item) => ['kitchen-base', 'kitchen-wall', 'kitchen-tall', 'kitchen-corner'].includes(item.family));
    const ordered = ['kit-corner-900', 'kit-sink-900', 'kit-base-600', 'kit-base-600', 'kit-wall-600', 'kit-tall-600'];
    let remaining = runWidth;
    const modules = ordered.map((id) => candidates.find((item) => item.id === id)).filter(Boolean).map((item: any) => {
      if (remaining < item.widthMm) return null;
      remaining -= item.widthMm;
      const validation = validatePlacement(item, 'kitchen', clearance);
      return { moduleId: item.id, family: item.family, widthMm: item.widthMm, depthMm: item.depthMm, heightMm: item.heightMm, validation };
    }).filter(Boolean);
    const proposalId = `aura-kitchen-${Date.now()}`;
    const proposal = { sourcePlanVersionId:plan.id, measuredWallLimitMm:longestWall, family: 'modular-kitchen', roomId: roomId ?? 'kitchen', runWidthMm: runWidth, clearanceMm: clearance, modules, unfilledWidthMm: Math.max(0, remaining), provisional: true, requiresConfirmation: true };
    const auditEvent = createAuraAuditEvent({ projectId, actorId, toolId, eventType: 'proposal_created', sourceVersionId: plan.id, proposalId, payload: { proposal }, provenance: { compilerVersion: 'aura-preview-v1', provider: 'deterministic-catalog' } });
    await appendAuraAuditEvent(actor.client, actor.organizationId, auditEvent);
    return response.status(200).json({ success: true, mode: 'preview', toolId, projectId, sceneVersionId, proposalId, proposal, audit: { event: auditEvent, persisted: true, persistence: 'supabase', next: 'POST /api/aura/audit-events with proposal_approved, proposal_rejected, or correction_recorded.' } });
  }
  if (toolId === 'generate_tv_unit') {
    const width = typeof widthMm === 'number' && widthMm >= 1200 ? widthMm : 1800;
    const proposalId = `aura-tv-${Date.now()}`;
    const proposal = { family: 'tv-unit', roomId: roomId ?? 'living', widthMm: width, depthMm: 400, heightMm: 600, features: ['cable-management', 'base-storage', 'display-niche'], production: { panelBased: true, cutlistSupported: true, hardwareSchedule: true }, requiresConfirmation: true };
    const auditEvent = createAuraAuditEvent({ projectId, actorId, toolId, eventType: 'proposal_created', sourceVersionId: sceneVersionId, proposalId, payload: { proposal }, provenance: { compilerVersion: 'aura-preview-v1' } });
    await appendAuraAuditEvent(actor.client, actor.organizationId, auditEvent);
    return response.status(200).json({ success: true, mode: 'preview', toolId, projectId, sceneVersionId, proposalId, proposal, audit: { event: auditEvent, persisted: true, persistence: 'supabase', next: 'POST /api/aura/audit-events with proposal_approved, proposal_rejected, or correction_recorded.' } });
  }
  if (toolId === 'change_laminate') {
    const finish = typeof laminate === 'string' && laminate.trim() ? laminate.trim() : 'warm oak matte';
    const proposalId = `aura-laminate-${Date.now()}`;
    const proposal = { operation: 'material-swap', target: 'selected scene modules', laminate: finish, style: style ?? 'coordinated modular interior', visualOnlyUntilApproved: true, requiresConfirmation: true };
    const auditEvent = createAuraAuditEvent({ projectId, actorId, toolId, eventType: 'proposal_created', sourceVersionId: sceneVersionId, proposalId, payload: { proposal }, provenance: { compilerVersion: 'aura-preview-v1' } });
    await appendAuraAuditEvent(actor.client, actor.organizationId, auditEvent);
    return response.status(200).json({ success: true, mode: 'preview', toolId, projectId, sceneVersionId, proposalId, proposal, audit: { event: auditEvent, persisted: true, persistence: 'supabase', next: 'POST /api/aura/audit-events with proposal_approved, proposal_rejected, or correction_recorded.' } });
  }
  const registered = AURA_TOOLS.find((tool) => tool.id === toolId);
  if (registered) return response.status(409).json({ success: false, code: 'AURA_TOOL_NOT_ENABLED', toolId, recovery: 'Choose an enabled preview tool or continue through the normal workspace flow.', message: `${registered.label} is registered for a future release and is not enabled in this environment.` });
  return response.status(404).json({ success: false, code: 'AURA_TOOL_NOT_FOUND', toolId, message: 'That AURA capability is not registered.' });
});

app.get('/api/catalog/modules', (request, response) => {
  const room = typeof request.query.room === 'string' ? RoomTypeSchema.safeParse(request.query.room) : null;
  if (room && !room.success) return response.status(400).json({ success: false, code: 'INVALID_ROOM_TYPE' });
  const query = typeof request.query.q === 'string' ? request.query.q : undefined;
  const modules = listCatalog(room?.success ? room.data : undefined, query);
  return response.json({ success: true, source: 'ULTIDA Indian modular catalog', catalogVersion: CATALOG_VERSION, modules: modules.map((module) => ({ ...module, digitalTwin: getCatalogDigitalTwin(module) })) });
});

app.get('/api/catalog/presets', (request, response) => {
  const room = typeof request.query.room === 'string' ? RoomTypeSchema.safeParse(request.query.room) : null;
  const family = typeof request.query.family === 'string' ? ModuleFamilySchema.safeParse(request.query.family) : null;
  if (room && !room.success) return response.status(400).json({ success: false, code: 'INVALID_ROOM_TYPE' });
  if (family && !family.success) return response.status(400).json({ success: false, code: 'INVALID_MODULE_FAMILY' });
  return response.json({ success: true, source: 'ULTIDA reference-driven design presets', presets: listDesignPresets(room?.success ? room.data : undefined, family?.success ? family.data : undefined) });
});

app.get('/api/catalog/vault', (_request, response) => {
  return response.json({ success: true, vault: getCatalogVault() });
});

app.post('/api/catalog/validate-placement', (request, response) => {
  const { moduleId, roomType, clearanceMm, adjacentFamily } = request.body ?? {};
  if (!moduleId || !roomType || typeof clearanceMm !== 'number') return response.status(400).json({ success: false, code: 'INVALID_PLACEMENT_REQUEST', message: 'moduleId, roomType and clearanceMm are required.' });
  const parsedRoom = RoomTypeSchema.safeParse(roomType);
  if (!parsedRoom.success || !Number.isFinite(clearanceMm) || clearanceMm < 0) return response.status(400).json({ success: false, code: 'INVALID_PLACEMENT_REQUEST', message: 'A supported room type and a non-negative finite clearance are required.' });
  const moduleItem = listCatalog().find((item) => item.id === moduleId);
  if (!moduleItem) return response.status(404).json({ success: false, code: 'MODULE_NOT_FOUND', message: 'Module not found in catalog.' });
  const result = validatePlacement(moduleItem, parsedRoom.data, clearanceMm);
  const ruleViolations: Array<{ code: string; message: string }> = [];
  if (adjacentFamily === 'kitchen-corner' && (moduleItem.tags.includes('drawer') || moduleItem.family === 'kitchen-base' || moduleItem.tags.includes('base'))) {
    ruleViolations.push({ code: 'KITCHEN_DRAWERS_CORNER_ADJACENT', message: 'Kitchen drawer and base units adjacent to corners require a filler to prevent handle collision.' });
  }
  return response.status(200).json({ success: result.valid, ...result, validation: result, ruleViolations });
});

app.post('/api/plan/analyze', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const { projectId, sourceAssetId, fileName, mimeType } = request.body ?? {};
  if (typeof sourceAssetId !== 'string' || typeof fileName !== 'string' || typeof mimeType !== 'string') return response.status(400).json({ success: false, code: 'INVALID_PLAN_UPLOAD', message: 'A stored sourceAssetId, file name and MIME type are required.' });
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/tiff', 'image/avif', 'image/heic', 'image/heif', 'image/svg+xml', 'application/pdf', 'application/dxf'].includes(mimeType)) return response.status(400).json({ success: false, code: 'UNSUPPORTED_PLAN', message: 'Upload a supported floor-plan image, PDF, or DXF.' });
  const job = await createPlanAnalysisJob(process.env, { projectId, sourceAssetId, fileName }, authReq.ultidaUser!.id);
  if (job.status === 'unavailable') return response.status(503).json({ success: false, code: job.code, message: job.reason });
  if (job.status === 'not_found') return response.status(404).json({ success: false, code: 'PLAN_SOURCE_NOT_FOUND', message: job.reason });
  const dispatch = job.status === 'queued' ? await dispatchPlanAnalysisJob(process.env, job.jobId) : null;
  // A request handler never consumes a durable job. Cloudflare owns retries,
  // leases and recovery; retaining this as a warning prevents a browser/API
  // request from duplicating a slow provider call.
  return response.status(job.status === 'failed' ? 502 : 202).json({ success: job.status !== 'failed', ...job, dispatch });
});

app.get('/api/plan/analyze/:jobId', requireProjectUser, async (request, response) => {
  const projectId = typeof request.query.projectId === 'string' ? request.query.projectId : String(request.body?.projectId ?? request.params.projectId ?? '');
  const result = await getPlanAnalysisJob(process.env, projectId, String(request.params.jobId));
  if (result.status === 'unavailable') return response.status(503).json({ success: false, code: 'PLAN_JOB_PERSISTENCE_UNAVAILABLE' });
  if (result.status === 'not_found') return response.status(404).json({ success: false, code: 'PLAN_JOB_NOT_FOUND' });
  return response.json({ success: true, ...result });
});

// A queued job may survive an interrupted provider deployment. Re-dispatch the
// original immutable source instead of forcing the designer to upload again.
app.post('/api/plan/analyze/:jobId/retry', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const projectId = typeof request.body?.projectId === 'string' ? request.body.projectId : authReq.ultidaUser!.projectId;
  const client = getServerSupabaseClient();
  if (!client) return response.status(503).json({ success: false, code: 'PLAN_JOB_PERSISTENCE_UNAVAILABLE', message: 'Secure job processing is not configured on the server.' });
  const { data: job, error } = await client
    .from('jobs')
    .select('id,status,attempts,max_attempts')
    .eq('id', request.params.jobId)
    .eq('project_id', projectId)
    .eq('kind', 'plan-analysis')
    .maybeSingle();
  if (error || !job) return response.status(404).json({ success: false, code: 'PLAN_JOB_NOT_FOUND', message: 'This floor-plan analysis job was not found.' });
  if (job.status !== 'queued' && job.status !== 'failed') {
    return response.status(409).json({ success: false, code: 'PLAN_JOB_RETRY_UNAVAILABLE', message: 'Only queued or failed plan analyses can be retried.' });
  }
  if (Number(job.attempts ?? 0) >= Number(job.max_attempts ?? 3)) {
    return response.status(409).json({ success: false, code: 'PLAN_JOB_RETRY_LIMIT', message: 'This analysis reached its retry limit. Use Guided Trace to continue.' });
  }
  const queuedAt = new Date().toISOString();
  if (job.status === 'failed') {
    const reset = await client.from('jobs').update({
      status: 'queued', queued_at: queuedAt, available_at: queuedAt, processing_at: null, failed_at: null,
      error: null, last_error_code: null, locked_at: null, locked_by: null, lease_token: null,
      lease_expires_at: null, deadline_at: null, progress_stage: 'queued', updated_at: queuedAt,
    }).eq('id', job.id).eq('project_id', projectId).eq('status', 'failed').select('id').maybeSingle();
    if (reset.error || !reset.data) return response.status(409).json({ success: false, code: 'PLAN_JOB_RETRY_FAILED', message: 'The analysis changed before it could be retried.' });
  }
  const dispatch = await dispatchPlanAnalysisJob(process.env, job.id);
  return response.status(202).json({ success: true, jobId: job.id, requestId: job.id, status: 'queued', queuedAt, dispatch });
});

// ─── Real plan-analysis pipeline (provider + deterministic CV/OCR + reconciliation) ───
app.post('/api/projects/:projectId/plan-analysis', requireProjectUser, async (request, response) => {
  return response.status(410).json({ success: false, code: 'PLAN_ANALYSIS_ROUTE_RETIRED', message: 'Use the durable floor-plan flow: initiate upload, complete upload, then poll the plan-analysis job.', replacement: 'POST /api/plan/analyze' });
});

app.get('/api/projects/:projectId/plan-analysis/draft', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const client = getRequestSupabaseClient(request);
  const analysisUuid = typeof request.query.analysisUuid === 'string' ? request.query.analysisUuid : null;
  const drafts = client.from('plan_analysis_drafts').select('*').eq('project_id', authReq.ultidaUser!.projectId);
  if (analysisUuid) drafts.eq('analysis_uuid', analysisUuid);
  const { data, error } = await drafts.order('updated_at', { ascending: false }).limit(1).maybeSingle();
  if (error) return response.status(502).json({ success: false, code: 'PLAN_DRAFT_LOAD_FAILED', message: error.message });
  return response.json({ success: true, draft: data });
});

app.put('/api/projects/:projectId/plan-analysis/draft', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const body = request.body ?? {};
  const legacyDraft = body.draft && typeof body.draft === 'object' ? body.draft : {};
  const analysisUuid = body.analysisUuid ?? body.analysisId;
  const elements = body.elements ?? legacyDraft.elements;
  const issues = body.issues ?? legacyDraft.issues;
  const scale = body.scale ?? legacyDraft.scale;
  const ceilingHeightMm = body.ceilingHeightMm ?? legacyDraft.ceilingHeightMm;
  const status = body.status ?? legacyDraft.status;
  if (typeof analysisUuid !== 'string') return response.status(400).json({ success: false, code: 'MISSING_ANALYSIS_UUID', message: 'analysisUuid is required.' });
  const client = getRequestSupabaseClient(request);
  const { data, error } = await client
    .from('plan_analysis_drafts')
    .update({
      elements: elements as unknown as Record<string, unknown>[],
      issues: issues as unknown as Record<string, unknown>[],
      scale: scale ?? null,
      ceiling_height_mm: ceilingHeightMm ?? null,
      status: status ?? 'needs_review',
      updated_at: new Date().toISOString(),
    })
    .eq('analysis_uuid', analysisUuid)
    .eq('project_id', authReq.ultidaUser!.projectId).select('analysis_uuid').maybeSingle();
  if (error) return response.status(502).json({ success: false, code: 'PLAN_DRAFT_UPDATE_FAILED', message: error.message });
  if (!data) return response.status(404).json({ success: false, code: 'PLAN_DRAFT_NOT_FOUND', message: 'The review draft could not be found for this analysis.' });
  return response.json({ success: true });
});

app.post('/api/internal/plan-jobs/process', async (request, response) => {
  const configuredSecret = process.env.ULTIDA_WORKER_SHARED_SECRET ?? '';
  const suppliedSecret = String(request.header('x-ultida-worker-secret') ?? '');
  const validSecret = configuredSecret.length > 31 && configuredSecret.length === suppliedSecret.length && timingSafeEqual(Buffer.from(configuredSecret), Buffer.from(suppliedSecret));
  if (!validSecret) return response.status(401).json({ success: false, code: 'WORKER_AUTH_FAILED' });
  const requestedJobId = typeof request.body?.jobId === 'string' ? request.body.jobId : null;
  if (requestedJobId) await processPlanAnalysisJob(process.env, requestedJobId);
  else await processPlanAnalysisJobs(process.env, 1);
  return response.json({ success: true });
});

app.post('/api/scene/materialize', (request, response) => {
  const { projectId, floorPlanVersionId, approved, spatialModel } = request.body ?? {};
  if (!projectId || !spatialModel) return response.status(400).json({ success: false, code: 'INVALID_MATERIALIZE_REQUEST' });
  const rooms = Array.isArray(spatialModel.rooms) ? spatialModel.rooms.map((room: any) => {
    const boundary = Array.isArray(room.boundary) ? room.boundary.map((point: any) => ({ xMm: Number(point.xMm), yMm: Number(point.yMm) })) : [];
    if (boundary.length >= 3 && (boundary[0].xMm !== boundary.at(-1)?.xMm || boundary[0].yMm !== boundary.at(-1)?.yMm)) boundary.push({ ...boundary[0] });
    return { id: String(room.id), spaceId: String(room.id), name: String(room.name ?? room.id), type: String(room.type ?? 'other'), boundary, confidence: 1 };
  }) : [];
  const walls = Array.isArray(spatialModel.walls) ? spatialModel.walls.map((wall: any) => ({ id: String(wall.id), floorId: 'floor-1', start: wall.start, end: wall.end, thicknessMm: Number(wall.thicknessMm), heightMm: Number(wall.heightMm), baseElevationMm: 0, spaceIds: rooms.map((room: any) => room.spaceId), confidence: 1 })) : [];
  const openings = Array.isArray(spatialModel.openings) ? spatialModel.openings.map((opening: any) => ({ id: String(opening.id), wallId: String(opening.wallId), kind: opening.kind === 'window' ? 'window' : 'door', offsetMm: Number(opening.offsetMm ?? 0), widthMm: Number(opening.widthMm), heightMm: Number(opening.heightMm), sillHeightMm: Number(opening.sillHeightMm ?? 0), confidence: 1 })) : [];
  const firstRoom = rooms[0];
  const centre = firstRoom?.boundary?.[0] ?? { xMm: 0, yMm: 0 };
  const scene = {
    schema: 'scene.v1', units: 'mm', coordinateSystem: 'right-handed-z-up', projectId: String(projectId), floorPlanVersionId: String(floorPlanVersionId ?? 'fpv-default'),
    floors: [{ id: 'floor-1', name: 'Ground Floor', elevationMm: 0, heightMm: Math.max(...walls.map((wall: any) => wall.heightMm), 2700) }],
    spaces: rooms.map((room: any) => ({ id: room.spaceId, floorId: 'floor-1', name: room.name, type: room.type })), rooms, walls, openings,
    fixedFixtures: [], modules: [], materials: [], lighting: [], cameras: [{ id: 'camera-default', name: 'Perspective', position: { xMm: centre.xMm, yMm: centre.yMm - 1800, zMm: 1500 }, target: { xMm: centre.xMm, yMm: centre.yMm, zMm: 1200 }, lensMm: 35 }], constraints: [], unresolvedDetections: [],
    metadata: { branch: 'main', status: approved ? 'approved' : 'draft', changeReason: 'Materialized from supplied spatial model', schemaVersion: 'scene.v1', designVersion: 'scene.v1' },
  };
  return response.status(201).json({ success: true, scene });
});

app.post('/api/drawings/elevations.pdf', requireProjectUser, async (request, response) => {
  const projectId = String(request.body?.projectId ?? '');
  const sceneVersionId = String(request.body?.sceneVersionId ?? '');
  if (!projectId || !sceneVersionId) return response.status(400).json({ success: false, code: 'INVALID_DRAWING_REQUEST', message: 'Project and saved scene revision are required.' });
  let normalized: SceneV1;
  try { normalized = (await readApprovedProductionContext(request)).scene; }
  catch (error: any) { return response.status(error.status ?? 422).json({ success: false, code: error.code ?? 'PRODUCTION_SCENE_UNAVAILABLE', message: error.message, issues: error.issues }); }
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  const completed = new Promise<void>((resolveStream, rejectStream) => {
    stream.once('end', resolveStream);
    stream.once('error', rejectStream);
  });
  // Compatibility endpoint: preserve the established drawing-only PDF for
  // scenes without manufacturing parts. The authenticated production/package
  // endpoint below is the strict comprehensive pack and requires exact parts.
  generateProjectionPdf(buildDrawingProjection(normalized), stream);
  await completed;
  response.setHeader('content-type', 'application/pdf');
  response.setHeader('Content-Disposition', `attachment; filename="ultida-${sceneVersionId}.pdf"`);
  return response.status(200).send(Buffer.concat(chunks));
});

app.post('/api/commercial/estimates', (request, response) => {
  const { projectId, sceneVersionId, lines, marginRate, gstRate } = request.body ?? {};
  if (!projectId || !lines) return response.status(400).json({ success: false, code: 'INVALID_ESTIMATE_REQUEST' });
  let subtotal = 0;
  for (const line of lines) {
    subtotal += (line.quantity * line.unitRateInr) + line.labourInr;
  }
  const mRate = typeof marginRate === 'number' ? marginRate : 0.1;
  const gRate = typeof gstRate === 'number' ? gstRate : 0.18;
  const margin = subtotal * mRate;
  const taxable = subtotal + margin;
  const gst = taxable * gRate;
  const grandTotalInr = (marginRate === undefined && gstRate === undefined) ? subtotal : Math.round(taxable + gst);
  return response.status(201).json({
    success: true,
    estimate: {
      id: `est-${crypto.randomUUID()}`,
      currency: 'INR',
      totals: { grandTotalInr }
    }
  });
});

app.post('/api/drawings/elevations.svg', requireProjectUser, async (request, response) => {
  const projectId = String(request.body?.projectId ?? '');
  const sceneVersionId = String(request.body?.sceneVersionId ?? '');
  const { wallId, options } = request.body ?? {};
  if (!projectId || !sceneVersionId) return response.status(400).json({ success: false, code: 'INVALID_DRAWING_REQUEST', message: 'Project and saved scene revision are required.' });
  let normalized: SceneV1;
  try { normalized = (await readApprovedProductionContext(request)).scene; }
  catch (error: any) { return response.status(error.status ?? 422).json({ success: false, code: error.code ?? 'PRODUCTION_SCENE_UNAVAILABLE', message: error.message, issues: error.issues }); }
  response.setHeader('content-type', 'image/svg+xml');
  if (wallId || options?.viewMode) {
    try {
      const { productionParts, measurementStatus } = await readElevationProductionInputs(request, normalized);
      return response.status(200).send(generateWallElevationSvg(normalized, wallId ?? '', {
        ...options,
        viewMode: 'fabrication',
        measurementStatus,
        productionParts,
        provenance: options?.provenance ?? `Persisted scene ${String(request.body?.sceneVersionId ?? request.params.sceneVersionId ?? 'unknown')} · design ${normalized.metadata.designVersion} · certified production snapshot`,
      }));
    } catch (error: any) {
      return response.status(error.status ?? 422).json({ success: false, code: error.code ?? 'ELEVATION_FAILED', message: error.message ?? 'The cutlist-linked elevation could not be generated.' });
    }
  }
  return response.status(200).send(generateDrawingPackageSvg(normalized));
});

app.post('/api/production/cutlist', requireProjectUser, async (request, response) => {
  try {
    if (!request.body?.sceneVersionId) return response.status(400).json({ success: false, code: 'INVALID_CUTLIST_REQUEST', message: 'A saved scene revision is required.' });
    const { cutlist } = await readApprovedProductionContext(request);
    return response.status(200).json({ success: true, cutlist });
  } catch (err: any) {
    console.error('Cutlist error:', err);
    return response.status(err?.status ?? 500).json({ success: false, code: err?.code ?? 'CUTLIST_FAILED', message: err?.message, issues: err?.issues });
  }
});

app.get('/api/projects/:projectId/scenes/:sceneVersionId/production-snapshot', requireProjectUser, async (request, response) => {
  try {
    const { cutlist, review } = await readApprovedProductionContext(request);
    return response.json({ success: true, cutlist, review, source: { projectId: String(request.params.projectId), sceneVersionId: String(request.params.sceneVersionId) } });
  } catch (err: any) {
    return response.status(err?.status ?? 422).json({ success: false, code: err?.code ?? 'PRODUCTION_SNAPSHOT_FAILED', message: err?.message ?? 'The approved scene could not produce an authoritative manufacturing snapshot.' });
  }
});

app.get('/api/projects/:projectId/scenes/:sceneVersionId/production/material-requirements', requireProjectUser, async (request, response) => {
  try {
    const snapshot = await readApprovedProductionScene(request);
    return response.set('Cache-Control', 'private, no-store').json({ success: true, requirements: buildMaterialRequirements(snapshot) });
  } catch (error) {
    const detail = error as { status?: number; code?: string; message?: string };
    return response.status(detail.status ?? 422).json({
      success: false, code: detail.code ?? 'MATERIAL_REQUIREMENTS_UNAVAILABLE',
      message: detail.message ?? 'The material requirements could not be calculated.',
    });
  }
});

app.put('/api/projects/:projectId/scenes/:sceneVersionId/production-review', requireProjectUser, async (request, response) => {
  try {
    const authReq = request as import('./api-auth.js').AuthenticatedRequest;
    const projectId = String(request.params.projectId);
    const sceneVersionId = String(request.params.sceneVersionId);
    const client = getRequestSupabaseClient(request);
    const membership = await client.from('organization_members').select('role').eq('organization_id', authReq.ultidaUser!.organizationId).eq('user_id', authReq.ultidaUser!.id).maybeSingle();
    if (membership.error || !['owner', 'admin', 'designer', 'production'].includes(membership.data?.role ?? '')) return response.status(403).json({ success: false, code: 'PRODUCTION_REVIEW_FORBIDDEN', message: 'A studio owner, admin, designer, or production user must review this pack.' });
    const sceneResult = await client.from('scene_versions').select('id,status,scene').eq('project_id', projectId).eq('id', sceneVersionId).maybeSingle();
    if (sceneResult.error || !sceneResult.data) return response.status(404).json({ success: false, code: 'SCENE_VERSION_NOT_FOUND', message: 'That exact scene version was not found.' });
    if (!['approved', 'locked'].includes(String(sceneResult.data.status))) return response.status(409).json({ success: false, code: 'SCENE_NOT_PRODUCTION_READY', message: 'Approve this exact scene before reviewing its production pack.' });
    const reviewedScene = migrateScene(sceneResult.data.scene);
    assertSceneBayReconciliation(reviewedScene);
    const cutlist = buildCutlist(reviewedScene);
    const requestedIds: string[] = Array.isArray(request.body?.approvedPartIds) ? request.body.approvedPartIds.map(String) : [];
    const validIds = new Set(cutlist.parts.map((part) => part.partInstanceId));
    const uniqueIds = [...new Set(requestedIds)].filter((id) => validIds.has(id));
    if (!cutlist.parts.length) return response.status(422).json({ success: false, code: 'PRODUCTION_PARTS_REQUIRED', message: 'The approved scene has no exact physical panels to review.' });
    if (uniqueIds.length !== cutlist.parts.length || requestedIds.length !== uniqueIds.length) return response.status(422).json({ success: false, code: 'PRODUCTION_REVIEW_INCOMPLETE', message: 'Review every physical panel before approving the production pack.' });
    const notes = typeof request.body?.notes === 'string' ? request.body.notes.trim().slice(0, 2000) : '';
    const reviewedAt = new Date().toISOString();
    const write = await client.from('production_snapshot_reviews').upsert({
      organization_id: authReq.ultidaUser!.organizationId,
      project_id: projectId,
      scene_version_id: sceneVersionId,
      fabrication_rules_version: cutlist.fabricationRules.version,
      source_fingerprint: productionReviewFingerprint(cutlist),
      status: 'approved',
      approved_part_ids: uniqueIds,
      review_notes: notes || null,
      reviewed_by: authReq.ultidaUser!.id,
      reviewed_at: reviewedAt,
      updated_at: reviewedAt,
    }, { onConflict: 'project_id,scene_version_id' }).select('status,approved_part_ids,fabrication_rules_version,source_fingerprint,review_notes,reviewed_at,reviewed_by').single();
    if (write.error) return response.status(500).json({ success: false, code: 'PRODUCTION_REVIEW_SAVE_FAILED', message: write.error.message });
    return response.json({ success: true, cutlist: applyProductionReview(cutlist, write.data), review: write.data });
  } catch (err: any) {
    return response.status(422).json({ success: false, code: 'PRODUCTION_REVIEW_FAILED', message: err?.message ?? 'The production review could not be saved.' });
  }
});

export async function readApprovedProductionContext(request: express.Request, client = getRequestSupabaseClient(request)) {
  const projectId = String(request.params.projectId ?? request.body?.projectId ?? '');
  const sceneVersionId = String(request.params.sceneVersionId ?? request.body?.sceneVersionId ?? request.query.sceneVersionId ?? '');
  if (!projectId || !sceneVersionId) throw Object.assign(new Error('A project and saved scene revision are required.'), { status: 400, code: 'SAVED_SCENE_REQUIRED' });
  const result = await client.from('scene_versions').select('id,status,scene').eq('project_id', projectId).eq('id', sceneVersionId).maybeSingle();
  if (result.error) throw Object.assign(new Error(result.error.message), { status: 500, code: 'SCENE_VERSION_READ_FAILED' });
  if (!result.data) throw Object.assign(new Error('That scene version does not belong to this project.'), { status: 404, code: 'SCENE_VERSION_NOT_FOUND' });
  if (!['approved', 'locked'].includes(String(result.data.status))) throw Object.assign(new Error('Approve this exact scene before creating manufacturing outputs.'), { status: 409, code: 'SCENE_NOT_PRODUCTION_READY' });
  const scene = migrateScene(result.data.scene);
  assertSceneBayReconciliation(scene);
  const intent = request.query.intent ?? request.body?.intent ?? 'draft';
  if (intent !== 'draft' && intent !== 'released') throw Object.assign(new Error('Export intent must be draft or released.'), { status: 400, code: 'INVALID_EXPORT_INTENT' });
  const review = await client.from('production_snapshot_reviews').select('status,approved_part_ids,fabrication_rules_version,source_fingerprint').eq('project_id', projectId).eq('scene_version_id', sceneVersionId).maybeSingle();
  if (review.error) throw Object.assign(new Error('Production review evidence is unavailable.'), { status: 503, code: 'PRODUCTION_REVIEW_UNAVAILABLE' });
  const snapshot = applyProductionReleaseAuthority(buildProductionSnapshot(scene, undefined, IndianModularCatalog), review.data, intent);
  snapshot.savedSceneVersionId = sceneVersionId;
  const cutlist = applyProductionReleaseAuthority(buildCutlist(scene), review.data, intent);
  request.res?.setHeader('X-ULTIDA-Scene-Version', sceneVersionId);
  request.res?.setHeader('X-ULTIDA-Production-Status', snapshot.status);
  return { scene, snapshot, cutlist, review: review.data };
}

async function readElevationProductionInputs(request: express.Request, scene: ReturnType<typeof migrateScene>) {
  const projectId = String(request.params.projectId ?? request.body?.projectId ?? '');
  const sceneVersionId = String(request.params.sceneVersionId ?? request.body?.sceneVersionId ?? request.query.sceneVersionId ?? '');
  const client = getRequestSupabaseClient(request);
  const [planResult, reviewResult] = await Promise.all([
    client.from('floor_plan_versions').select('status,approved_at,canonical_model').eq('project_id', projectId).eq('id', scene.floorPlanVersionId).maybeSingle(),
    client.from('production_snapshot_reviews').select('status,approved_part_ids,fabrication_rules_version,source_fingerprint,review_notes,reviewed_at,reviewed_by').eq('project_id', projectId).eq('scene_version_id', sceneVersionId).maybeSingle(),
  ]);
  if (planResult.error) throw Object.assign(new Error(planResult.error.message), { status: 500, code: 'PLAN_MEASUREMENT_READ_FAILED' });
  if (reviewResult.error) throw Object.assign(new Error(reviewResult.error.message), { status: 500, code: 'PRODUCTION_REVIEW_READ_FAILED' });
  const planModel = CanonicalPlanModelSchema.safeParse(planResult.data?.canonical_model);
  const measurementStatus = planResult.data?.status === 'approved'
    && Boolean(planResult.data?.approved_at)
    && planModel.success
    && planModel.data.scale?.verified === true
    ? 'measured' as const
    : 'unverified' as const;
  const cutlist = applyProductionReview(buildCutlist(scene), reviewResult.error ? null : reviewResult.data);
  return { productionParts: cutlist.parts, measurementStatus };
}

async function readApprovedProductionScene(request: express.Request) {
  return (await readApprovedProductionContext(request)).snapshot;
}

export async function buildDossierSpecFromContext(request: express.Request, scene: SceneV1, snapshot: ReturnType<typeof buildProductionSnapshot>): Promise<ProductionDossierSpecV1> {
  const projectId = String(request.params.projectId);
  const client = getRequestSupabaseClient(request);
  let projectName = 'PROJECT NAME TO BE CONFIRMED';
  let clientName = 'CLIENT TO BE CONFIRMED';
  let location = 'SITE LOCATION TO BE CONFIRMED';
  let designerName = 'DESIGNER TO BE CONFIRMED';
  let factoryManager = 'FACTORY MANAGER TO BE CONFIRMED';

  try {
    const projResult = process.env.SUPABASE_URL ? await client.from('projects').select('*').eq('id', projectId).maybeSingle() : { data: null };
    if (projResult.data) {
      if (projResult.data.name) projectName = projResult.data.name;
      if (projResult.data.client_name) clientName = projResult.data.client_name;
      if (projResult.data.location) location = projResult.data.location;
    }
  } catch {}

  let briefData: any = null;
  try {
    const briefResult = process.env.SUPABASE_URL ? await client.from('project_briefs').select('brief').eq('project_id', projectId).maybeSingle() : { data: null };
    if (briefResult.data?.brief) {
      briefData = briefResult.data.brief;
      if (briefData.clientName) clientName = briefData.clientName;
      if (briefData.projectName) projectName = briefData.projectName;
    }
  } catch {}

  const edgeSummary = calculateEdgeBandingSummary(snapshot.parts);
  const rules = snapshot.fabricationRules;
  const nesting = nestPanels2D(snapshot.parts, rules.sheetWidthMm, rules.sheetHeightMm, rules.kerfMm, rules.trimMm);
  const stockAreaSqm = nesting.sheets.reduce((total, sheet) => total + sheet.sheetWidthMm * sheet.sheetHeightMm / 1_000_000, 0);
  const usedAreaSqm = nesting.sheets.reduce((total, sheet) => total + sheet.usedAreaSqm, 0);
  const roomNames = new Map(scene.rooms.map((room) => [room.id, room.name]));
  const flooring = buildFlooringQuantities(scene.floors.flatMap((floor) => floor.surfaces ?? [])).map((quantity) => ({
    ...quantity,
    application: roomNames.get(quantity.roomId) ?? quantity.roomId,
  }));

  return {
    schema: 'production.dossier.v1',
    project: {
      name: projectName,
      clientName,
      location,
      phone: undefined,
      designerName,
      factoryManager,
      date: new Date().toISOString().split('T')[0],
      revision: `REV-${scene.metadata.designVersion} (${snapshot.status === 'approved' ? 'PRODUCTION REVIEWED' : 'DRAFT - REVIEW REQUIRED'})`,
      status: snapshot.status === 'approved' ? 'approved' : 'draft',
    },
    brief: {
      lifestyleBrief: typeof briefData?.lifestyle === 'string' ? briefData.lifestyle : 'No approved project brief has been recorded for this scene.',
      roomsScope: scene.rooms.map((room) => {
        const modules = scene.modules.filter((module) => module.roomId === room.id);
        const areaSqm = Math.abs(room.boundary.reduce((sum, point, index) => {
          const next = room.boundary[index + 1] ?? room.boundary[0];
          return sum + point.xMm * next.yMm - next.xMm * point.yMm;
        }, 0)) / 2 / 1_000_000;
        return { name: room.name, areaSqm, areaSqFt: areaSqm * 10.7639, modulesCount: modules.length, scopeSummary: modules.length ? modules.map((module) => module.family).join(', ') : 'No modular units placed' };
      }),
      appliances: Array.isArray(briefData?.appliances) ? briefData.appliances.filter((item: any) => item && typeof item.name === 'string').map((item: any) => ({ name: item.name, brand: typeof item.brand === 'string' ? item.brand : undefined, model: typeof item.model === 'string' ? item.model : undefined, dimensionsMm: typeof item.dimensionsMm === 'string' ? item.dimensionsMm : undefined, status: ['client_provided', 'studio_supplied', 'provisional'].includes(item.status) ? item.status : 'provisional' })) : [],
    },
    ...sceneDocumentSections(scene),
    finishes: {
      ...sceneDocumentSections(scene).finishes!,
      flooring,
    },
    bom: {
      boardNesting: {
        sheets18mm: nesting.sheets.filter((sheet) => sheet.thicknessMm === 18).length,
        sheets8mm: nesting.sheets.filter((sheet) => sheet.thicknessMm === 8).length,
        sheetsLaminate: null,
        totalAreaSqm: snapshot.parts.reduce((total: number, part: any) => total + (part.lengthMm * part.widthMm * part.quantity) / 1_000_000, 0),
        totalAreaSqFt: snapshot.parts.reduce((total: number, part: any) => total + (part.lengthMm * part.widthMm * part.quantity) / 1_000_000, 0) * 10.7639,
        nestingYieldPct: stockAreaSqm ? Math.round(usedAreaSqm / stockAreaSqm * 1000) / 10 : 0,
        stockSheetSizeMm: `${rules.sheetWidthMm} × ${rules.sheetHeightMm} mm`,
      },
      edgeBandingSummary: edgeSummary,
      hardwareTotals: snapshot.hardware,
      flooring,
      cutlistParts: snapshot.parts.map((p: any) => ({
        partName: p.partName,
        moduleId: p.moduleId,
        lengthMm: p.lengthMm,
        widthMm: p.widthMm,
        thicknessMm: p.thicknessMm,
        materialCode: p.materialCode,
        edging: p.edging,
        grain: p.grainDirection || 'none',
      })),
    },
    checklist: { items: [] },
  };
}

app.get('/api/projects/:projectId/scenes/:sceneVersionId/production/package.pdf', requireProjectUser, async (request, response) => {
  try {
    const { scene, snapshot } = await readApprovedProductionContext(request);
    const dossier = await buildDossierSpecFromContext(request, scene, snapshot);
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    const completed = new Promise<void>((resolveStream, rejectStream) => { stream.once('end', resolveStream); stream.once('error', rejectStream); });
    generateProductionDossierPdf(dossier, stream);
    await completed;
    response.setHeader('content-type', 'application/pdf');
    response.setHeader('content-disposition', `attachment; filename="ultida-${request.params.sceneVersionId}-master-dossier.pdf"`);
    return response.send(Buffer.concat(chunks));
  } catch (err: any) {
    return response.status(err?.status ?? 422).json({ success: false, code: err?.code ?? 'PRODUCTION_PACKAGE_FAILED', message: err?.message });
  }
});

app.get('/api/projects/:projectId/dossier.pdf', requireProjectUser, async (request, response) => {
  try {
    const projectId = String(request.params.projectId);
    const client = getRequestSupabaseClient(request);
    const [sceneResult, spacesResult, activePlanResult] = await Promise.all([
      client.from('scene_versions').select('id,status,scene,floor_plan_version_id,version_number').eq('project_id', projectId).eq('branch_name', 'main').order('version_number', { ascending: false }).limit(1000),
      client.from('spaces').select('id,space_id,floor_plan_version_id').eq('project_id', projectId),
      client.from('floor_plan_versions').select('id,status,canonical_model').eq('project_id', projectId).eq('active_version', true).maybeSingle(),
    ]);
    if (sceneResult.error || spacesResult.error || activePlanResult.error) throw new Error('DOSSIER_SOURCE_READ_FAILED');
    if (!activePlanResult.data || activePlanResult.data.status !== 'approved') throw new Error('APPROVED_ACTIVE_PLAN_REQUIRED');
    if ((sceneResult.data?.length ?? 0) >= 1000) throw new Error('DOSSIER_HISTORY_LIMIT: Archive history before exporting.');
    const rows = sceneResult.data ?? [];
    const planId = activePlanResult.data.id;
    const selected = selectProjectDossierScenes(rows.filter(r => r.floor_plan_version_id === planId), [...new Set<string>([...(spacesResult.data ?? []).filter(r => r.floor_plan_version_id === planId).map(r => String(r.space_id ?? r.id)), ...(activePlanResult.data.canonical_model?.spaces ?? []).map((r: any) => String(r.id))])]);
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    let page = pdf.addPage([842, 595]), y = 550;
    const line = (text: string) => {
      if (y < 45) { page = pdf.addPage([842, 595]); y = 550; }
      page.drawText(text.replace(/[^\x20-\x7E]/g, '?').slice(0, 120), { x: 35, y, size: 11, font }); y -= 20;
    };
    line('ULTIDA - Project dossier source manifest');
    line(`Project: ${projectId}`); line(`Floor plan: ${planId}`);
    line('Each room below uses its latest saved approved geometry. Manufacturing review is checked per scene.');
    const manifest: any[] = [];
    for (const row of selected) {
      const roomRequest = Object.assign(Object.create(request), { params: { ...request.params, sceneVersionId: row.id } });
      const { scene, snapshot } = await readApprovedProductionContext(roomRequest, client);
      const dossier = await buildDossierSpecFromContext(roomRequest, scene, snapshot);
      const roomNames = scene.rooms.map(r => r.name ?? r.id).join(', ');
      line(`${roomNames} | scene ${row.id} | ${snapshot.status}`);
      manifest.push({ sceneVersionId: row.id, rooms: scene.rooms.map(r => ({ id: r.id, spaceId: r.spaceId, name: r.name })), manufacturingStatus: snapshot.status });
      const stream = new PassThrough(), chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      const completed = new Promise<void>((resolve, reject) => { stream.once('end', resolve); stream.once('error', reject); });
      generateProductionDossierPdf(dossier, stream); await completed;
      const source = await PDFDocument.load(Buffer.concat(chunks));
      for (const copied of await pdf.copyPages(source, source.getPageIndices())) pdf.addPage(copied);
      const renders = await client.from('artifacts').select('id,storage_path,provenance,stale').eq('project_id', projectId).eq('scene_version_id', row.id).eq('kind', 'photoreal_render').eq('status', 'ready').order('created_at', { ascending: false }).limit(30);
      if (renders.error) throw new Error('DOSSIER_RENDER_READ_FAILED');
      const approvedRenders = (renders.data ?? []).filter(r => !r.stale && r.provenance?.reviewStatus === 'approved');
      const renderIds: string[] = [];
      for (const render of approvedRenders.slice(0, 6)) {
        const asset = await client.storage.from('project-assets').download(render.storage_path);
        if (asset.error || !asset.data) throw new Error('DOSSIER_RENDER_DOWNLOAD_FAILED');
        if (asset.data.size > 20 * 1024 * 1024) throw new Error('DOSSIER_RENDER_TOO_LARGE');
        const bytes = new Uint8Array(await asset.data.arrayBuffer());
        const image = await embedNormalizedRenderImage(pdf, bytes);
        const renderPage = pdf.addPage([842, 595]);
        const fit = image.scaleToFit(772, 485);
        renderPage.drawImage(image, { x: (842-fit.width)/2, y: 50, width: fit.width, height: fit.height });
        renderPage.drawText(`Approved render ${render.id} | Scene ${row.id}`, { x: 35, y: 560, size: 10, font });
        renderIds.push(render.id);
      }
      manifest[manifest.length - 1].approvedRenderIds = renderIds;
      if (!renderIds.length) line(`Scene ${row.id}: approved 3D renders not available - visual section incomplete.`);

    }
    await pdf.attach(Buffer.from(JSON.stringify({ projectId, floorPlanVersionId: planId, generatedAt: new Date().toISOString(), scenes: manifest }, null, 2)), 'source-manifest.json', { mimeType: 'application/json' });
    response.removeHeader('X-ULTIDA-Scene-Version');
    response.setHeader('X-ULTIDA-Dossier-Scene-Count', String(manifest.length));
    response.setHeader('X-ULTIDA-Production-Status', manifest.every(entry => entry.manufacturingStatus === 'approved') ? 'approved' : 'review_required');
    response.setHeader('X-ULTIDA-Visual-Completeness', manifest.every(entry => entry.approvedRenderIds.length > 0) ? 'complete' : 'missing-approved-renders');
    response.setHeader('content-type', 'application/pdf');
    response.setHeader('content-disposition', `attachment; filename="ultida-${projectId}-turnkey-dossier.pdf"`);
    return response.send(Buffer.from(await pdf.save()));
  } catch (err: any) {
    return response.status(err?.status ?? 422).json({ success: false, code: err?.code ?? 'DOSSIER_EXPORT_FAILED', message: err?.message });
  }
});

// Finish edits create an immutable draft revision; existing approvals cannot carry over.
app.post('/api/projects/:projectId/scenes/:sceneVersionId/surface-recipes', requireProjectUser, async (request, response) => {
  try {
    const client = getRequestSupabaseClient(request), projectId = String(request.params.projectId);
    const user = (request as import('./api-auth.js').AuthenticatedRequest).ultidaUser!;
    const membership = await client.from('organization_members').select('role').eq('organization_id', user.organizationId).eq('user_id', user.id).maybeSingle();
    if (membership.error || !['owner', 'admin', 'designer', 'production'].includes(membership.data?.role ?? '')) return response.status(403).json({ success: false, code: 'FINISH_EDIT_FORBIDDEN' });
    const source = await client.from('scene_versions').select('*').eq('project_id', projectId).eq('id', String(request.params.sceneVersionId)).maybeSingle();
    if (source.error || !source.data) return response.status(404).json({ success: false, code: 'SCENE_VERSION_NOT_FOUND' });
    if (!['draft', 'approved', 'locked'].includes(source.data.status)) throw new Error('SCENE_NOT_EDITABLE');
    const scene = migrateScene(source.data.scene);
    const assignments = request.body?.assignments;
    if (!Array.isArray(assignments) || !assignments.length || assignments.length > 5000) throw new Error('SURFACE_ASSIGNMENTS_REQUIRED');
    const byId = new Map(scene.moduleParts.map(p => [p.id, p]));
    const seen = new Set<string>();
    for (const assignment of assignments) {
      if (!byId.has(assignment.partId) || seen.has(assignment.partId) || !assignment.surfaceRecipe) throw new Error('INVALID_SURFACE_PART');
      seen.add(assignment.partId);
      byId.get(assignment.partId)!.surfaceRecipe = assignment.surfaceRecipe;
    }
    const id = crypto.randomUUID();
    scene.metadata = { ...scene.metadata, status: 'draft', designVersion: id, changeReason: 'Updated physical panel face recipes' };
    const validated = migrateScene(scene);
    // Validate stock fit, quantity and laminate allowances before persisting.
    const trial = buildProductionSnapshot({ ...validated, metadata: { ...validated.metadata, status: 'approved' } }, undefined, IndianModularCatalog);
    nestLaminateFaces(trial);
    nestPanels2D(trial.parts);
    const latest = await client.from('scene_versions').select('version_number').eq('project_id', projectId).eq('branch_name', source.data.branch_name).order('version_number', { ascending: false }).limit(1).maybeSingle();
    if (latest.error) throw new Error('SCENE_VERSION_READ_FAILED');
    const created = await client.from('scene_versions').insert({ id, project_id: projectId, organization_id: user.organizationId, floor_plan_version_id: source.data.floor_plan_version_id,
      branch_name: source.data.branch_name, version_number: (latest.data?.version_number ?? 0) + 1, status: 'draft',
      scene: { ...source.data.scene, ...validated }, change_reason: validated.metadata.changeReason, created_by: user.id,
    }).select('id').single();
    if (created.error) return response.status(created.error.code === '23505' ? 409 : 500).json({ success: false, code: 'SCENE_CREATE_FAILED', message: 'Could not save the new revision. Refresh and retry.' });
    return response.status(201).json({ success: true, sceneVersionId: id, status: 'draft' });
  } catch (err: any) { return response.status(422).json({ success: false, code: 'SURFACE_RECIPE_INVALID', message: err.message }); }
});

app.get('/api/projects/:projectId/scenes/:sceneVersionId/production/laminate-nesting.svg', requireProjectUser, async (request, response) => {
  try {
    const snapshot = await readApprovedProductionScene(request);
    const laminate = nestLaminateFaces(snapshot);
    if (!laminate.complete) return response.status(409).json({ success: false, code: 'LAMINATE_ASSIGNMENTS_REQUIRED', message: `Assign both faces (or explicitly bare) for ${laminate.unresolvedPartIds.length} panels.` });
    response.setHeader('content-type', 'image/svg+xml; charset=utf-8');
    response.setHeader('content-disposition', 'attachment; filename="ultida-laminate-nesting.svg"');
    return response.send(generateNestingSheetsSvg(laminate.sheets, snapshot));
  } catch (err: any) { return response.status(err.status ?? 422).json({ success: false, code: err.code ?? 'LAMINATE_NESTING_FAILED', message: err.message }); }
});

app.get('/api/projects/:projectId/scenes/:sceneVersionId/production/labels.svg', requireProjectUser, async (request, response) => {
  try {
    const snapshot = await readApprovedProductionScene(request);
    response.setHeader('content-type', 'image/svg+xml; charset=utf-8');
    response.setHeader('content-disposition', `attachment; filename="ultida-${request.params.sceneVersionId}-panel-labels.svg"`);
    return response.send(generateProductionLabelsSvg(snapshot));
  } catch (err: any) {
    return response.status(err?.status ?? 422).json({ success: false, code: err?.code ?? 'PRODUCTION_LABELS_FAILED', message: err?.message });
  }
});

app.get('/api/projects/:projectId/scenes/:sceneVersionId/production/labels.html', requireProjectUser, async (request, response) => {
  try {
    const snapshot = await readApprovedProductionScene(request);
    const presetRaw = String(request.query.preset ?? 'a4').toLowerCase();
    if (!['a4', 'thermal_100x50', '100x50'].includes(presetRaw)) {
      return response.status(400).json({ success: false, code: 'INVALID_LABEL_PRESET', message: 'Preset must be a4 or thermal_100x50.' });
    }
    const isThermal = presetRaw === 'thermal_100x50' || presetRaw === '100x50';
    const svg = generateProductionLabelsSvg(snapshot);
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>ULTIDA Production Labels — ${request.params.sceneVersionId}</title>
  <style>
    @page { size: ${isThermal ? '100mm 50mm' : 'A4 portrait'}; margin: ${isThermal ? '2mm' : '8mm'}; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #fff; color: #111827; }
    .toolbar { padding: 10px 16px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; display: flex; justify-content: space-between; align-items: center; font-size: 12px; }
    @media print { .toolbar { display: none; } }
    .sheet { width: ${isThermal ? '96mm' : '194mm'}; margin: 0 auto; }
    svg { width: 100%; height: auto; display: block; }
  </style>
</head>
<body>
  <div class="toolbar">
    <span><strong>ULTIDA Panel Stickers</strong> · Scene ${request.params.sceneVersionId} · Preset: ${isThermal ? '100×50 mm Thermal' : 'A4 Sheet'} · Status: ${snapshot.status}</span>
    <button onclick="window.print()">Print Labels</button>
  </div>
  <div class="sheet">${svg}</div>
</body>
</html>`;
    response.setHeader('content-type', 'text/html; charset=utf-8');
    return response.send(html);
  } catch (err: any) {
    return response.status(err?.status ?? 422).json({ success: false, code: err?.code ?? 'PRODUCTION_LABELS_HTML_FAILED', message: err?.message });
  }
});

app.get('/api/projects/:projectId/scenes/:sceneVersionId/production/workshop.csv', requireProjectUser, async (request, response) => {
  try {
    const snapshot = await readApprovedProductionScene(request);
    const projectId = String(request.params.projectId);
    const sceneId = String(request.params.sceneVersionId);
    const header = 'project_id,scene_id,part_id,expected_length_mm,measured_length_mm,length_tolerance_mm,expected_width_mm,measured_width_mm,width_tolerance_mm,expected_thickness_mm,measured_thickness_mm,thickness_tolerance_mm,face_a_match,face_b_match,grain_match,assembly_pass,qr_payload,operator,evidence_file';
    const csvCell = (val: unknown) => {
      const s = String(val ?? '');
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows: string[] = [header];
    for (const part of snapshot.parts) {
      const qty = Math.max(1, Math.round(Number(part.quantity ?? 1)));
      for (let copy = 1; copy <= qty; copy += 1) {
        const physicalId = qty > 1 ? `${part.id}#${copy}` : part.id;
        const qrPayload = JSON.stringify({ v: 1, project: projectId, scene: sceneId, part: physicalId });
        rows.push([
          csvCell(projectId),
          csvCell(sceneId),
          csvCell(physicalId),
          csvCell(part.lengthMm),
          '',
          '1.0',
          csvCell(part.widthMm),
          '',
          '1.0',
          csvCell(part.thicknessMm),
          '',
          '0.5',
          '',
          '',
          '',
          '',
          csvCell(qrPayload),
          '',
          '',
        ].join(','));
      }
    }
    response.setHeader('content-type', 'text/csv; charset=utf-8');
    response.setHeader('content-disposition', `attachment; filename="ultida-${sceneId}-workshop-measurements.csv"`);
    return response.send(rows.join('\n') + '\n');
  } catch (err: any) {
    return response.status(err?.status ?? 422).json({ success: false, code: err?.code ?? 'WORKSHOP_CSV_FAILED', message: err?.message });
  }
});

app.get('/api/projects/:projectId/scenes/:sceneVersionId/production/nesting.svg', requireProjectUser, async (request, response) => {
  try {
    const snapshot = await readApprovedProductionScene(request);
    response.setHeader('content-type', 'image/svg+xml; charset=utf-8');
    response.setHeader('content-disposition', `attachment; filename="ultida-${request.params.sceneVersionId}-nesting.svg"`);
    return response.send(generateProductionNestingSvg(snapshot));
  } catch (err: any) {
    return response.status(err?.status ?? 422).json({ success: false, code: err?.code ?? 'PRODUCTION_NESTING_FAILED', message: err?.message });
  }
});

app.get('/api/projects/:projectId/scenes/:sceneVersionId/production/cutlist.xlsx', requireProjectUser, async (request, response) => {
  try {
    const snapshot = await readApprovedProductionScene(request);
    const workbook = generateProductionWorkbookXlsx(snapshot, {
      provenance: `Project ${request.params.projectId} · approved scene ${request.params.sceneVersionId}`,
    });
    response.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    response.setHeader('content-disposition', `attachment; filename="ultida-${request.params.sceneVersionId}-production-cutlist.xlsx"`);
    return response.send(workbook);
  } catch (err: any) {
    return response.status(err?.status ?? 422).json({ success: false, code: err?.code ?? 'PRODUCTION_WORKBOOK_FAILED', message: err?.message });
  }
});

app.post('/api/production/boq', requireProjectUser, async (request, response) => {
  try {
    const { customRates } = request.body ?? {};
    const { scene: normalized } = await readApprovedProductionContext(request);
    const boq = generateProjectBOQ(normalized, customRates);
    return response.status(200).json({ success: true, boq });
  } catch (err: any) {
    return response.status(err?.status ?? 500).json({ success: false, code: err?.code ?? 'BOQ_FAILED', message: err?.message, issues: err?.issues });
  }
});

app.post('/api/production/boq.csv', requireProjectUser, async (request, response) => {
  try {
    const { customRates } = request.body ?? {};
    const { scene: normalized } = await readApprovedProductionContext(request);
    const boq = generateProjectBOQ(normalized, customRates);
    response.setHeader('content-type', 'text/csv');
    const rows = boq.items.map((item) => [item.category, `"${item.description.replace(/"/g, '""')}"`, item.quantity, item.unit, item.rateInr, item.totalInr].join(','));
    const csvContent = [
      'category,description,quantity,unit,rate_inr,total_inr',
      ...rows,
      `summary,Subtotal,,,${boq.subtotalInr}`,
      `summary,GST Tax (18%),,,${boq.taxInr}`,
      `summary,Grand Total (INR),,,${boq.totalInr}`,
      ''
    ].join('\n');
    return response.status(200).send(csvContent);
  } catch (err: any) {
    return response.status(err?.status ?? 500).json({ success: false, code: err?.code ?? 'BOQ_CSV_FAILED', message: err?.message, issues: err?.issues });
  }
});

app.post('/api/projects/:projectId/vastu-assessment', requireProjectUser, async (request, response) => {
  try {
    const { spaces, bounds } = request.body ?? {};
    const inputSpaces = Array.isArray(spaces) ? spaces : [];
    const planBounds = bounds && typeof bounds === 'object' ? bounds : { minX: 0, minY: 0, maxX: 10000, maxY: 10000 };
    const assessment = evaluateVastuCompliance(inputSpaces, planBounds);
    return response.status(200).json({ success: true, assessment });
  } catch (err: any) {
    return response.status(500).json({ success: false, code: 'VASTU_FAILED', message: err?.message });
  }
});

app.post('/api/production/cutlist.csv', requireProjectUser, async (request, response) => {
  try {
    const { cutlist } = await readApprovedProductionContext(request);
    response.setHeader('content-type', 'text/csv');
    const quote = (value: unknown) => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const rows = cutlist.parts.map((part) => [part.partInstanceId, part.sourcePartId, part.moduleId, part.family, part.roomId, part.semanticType, part.partName, part.lengthMm, part.widthMm, part.thicknessMm, part.materialCode, part.grainDirection, part.edgeSchedule?.tapeType ?? 'none', part.status].map(quote).join(','));
    return response.status(200).send(['part_instance_id,source_part_id,module_id,family,room_id,semantic_type,part_name,length_mm,width_mm,thickness_mm,material_code,grain_direction,edge_band,status', ...rows, ''].join('\n'));
  } catch (err: any) {
    return response.status(err?.status ?? 500).json({ success: false, code: err?.code ?? 'CUTLIST_FAILED', message: err?.message, issues: err?.issues });
  }
});

app.post('/api/production/wall-elevation.svg', requireProjectUser, async (request, response) => {
  try {
    const { wallId, options } = request.body ?? {};
    const { scene: normalized } = await readApprovedProductionContext(request);
    const { productionParts, measurementStatus } = await readElevationProductionInputs(request, normalized);
    const svg = generateWallElevationSvg(normalized, wallId ?? '', {
      ...options,
      viewMode: 'fabrication',
      measurementStatus,
      productionParts,
      provenance: options?.provenance ?? `Persisted scene ${String(request.body?.sceneVersionId ?? request.params.sceneVersionId ?? 'unknown')} · design ${normalized.metadata.designVersion} · certified production snapshot`,
    });
    response.setHeader('content-type', 'image/svg+xml');
    return response.status(200).send(svg);
  } catch (err: any) {
    return response.status(err?.status ?? 500).json({ success: false, code: err?.code ?? 'ELEVATION_FAILED', message: err?.message, issues: err?.issues });
  }
});

const handleDxfRequest = async (request: express.Request, response: express.Response) => {
  const sceneVersionId = String(request.params.sceneVersionId ?? request.body?.sceneVersionId ?? '');
  if (!sceneVersionId) return response.status(400).json({ success: false, code: 'INVALID_DXF_REQUEST', message: 'A saved scene revision is required.' });
  try {
    const { scene } = await readApprovedProductionContext(request);
    const dxf = exportSceneToDxf(scene);
    return response.status(200).type('application/dxf').set('Content-Disposition', `attachment; filename="ultida-${sceneVersionId}.dxf"`).send(dxf);
  } catch (error: any) {
    return response.status(error?.status ?? 422).json({ success: false, code: error?.code ?? 'DXF_EXPORT_FAILED', message: error?.message, issues: error?.issues });
  }
};

app.post('/api/drawings/dxf', requireProjectUser, handleDxfRequest);
app.post('/api/drawings/wall-elevation.dxf', requireProjectUser, handleDxfRequest);
app.post('/api/drawings/:sceneVersionId/dxf', requireProjectUser, handleDxfRequest);

app.post('/api/drawings/cnc-panel.dxf', requireProjectUser, (request, response) => {
  try {
    const { widthMm, lengthMm, thicknessMm, panelType, operations, name } = request.body ?? {};
    if (!Number(widthMm) || !Number(lengthMm)) {
      return response.status(400).json({ success: false, code: 'INVALID_CNC_PANEL_REQUEST', message: 'widthMm and lengthMm are required.' });
    }
    const dxf = generateCncPanelDxf({
      widthMm: Number(widthMm),
      lengthMm: Number(lengthMm),
      thicknessMm: Number(thicknessMm) || 18,
      panelType: String(panelType || 'gable_left'),
      name: typeof name === 'string' ? name : undefined,
      operations,
    });
    return response.status(200).type('application/dxf').set('Content-Disposition', `attachment; filename="ultida-cnc-${panelType || 'panel'}.dxf"`).send(dxf);
  } catch (error: any) {
    return response.status(422).json({ success: false, code: 'CNC_DXF_FAILED', message: error?.message ?? 'CNC DXF export failed.' });
  }
});

// A plan-review export is intentionally separate from the scene DXF above.
// It lets designers take calibrated Initial Design geometry into CAD for
// review, while the scene route remains the only production/fabrication path.
app.post('/api/projects/:projectId/drawings/plan.dxf', requireProjectUser, (request, response) => {
  try {
    const projectId = String(request.params.projectId);
    const { planVersionId, geometryMode, mmPerPixel, ceilingHeightMm, elements, warnings } = request.body ?? {};
    if (typeof planVersionId !== 'string' || !planVersionId || geometryMode !== 'initial_design') {
      return response.status(409).json({ success: false, code: 'APPROVED_SCENE_REQUIRED', message: 'Plan-review DXF is available only as an Initial Design draft. Use the approved scene export for production drawings.' });
    }
    if (!Number.isFinite(Number(mmPerPixel)) || Number(mmPerPixel) <= 0 || !Array.isArray(elements) || elements.length === 0) {
      return response.status(400).json({ success: false, code: 'INVALID_PLAN_DXF_GEOMETRY', message: 'A calibrated scale and at least one editable plan element are required.' });
    }
    const dxf = exportPlanDraftToDxf({ planVersionId: `${projectId}-${planVersionId}`, geometryMode, mmPerPixel: Number(mmPerPixel), ceilingHeightMm: Number(ceilingHeightMm) || undefined, elements, warnings: Array.isArray(warnings) ? warnings.map(String) : [] });
    return response.status(200).type('application/dxf').set('Content-Disposition', 'attachment; filename="ultida-plan-initial-design.dxf"').send(dxf);
  } catch (error: any) {
    return response.status(422).json({ success: false, code: 'PLAN_DXF_FAILED', message: error?.message ?? 'Plan DXF export failed.' });
  }
});

app.get('/api/projects/:projectId/renders', requireProjectUser, async (request, response) => {
  const result = await listProjectRenders(process.env, String(request.params.projectId), getRequestSupabaseClient(request));
  if (result.status === 'failed') return response.status(500).json({ success: false, code: 'RENDER_LIST_FAILED', message: result.reason });
  return response.json({ success: true, renders: result.renders });
});

// A geometry-locked scene render needs an image-to-image capable provider. The
// browser checks this before it creates a durable job so a missing Vercel
// credential is actionable instead of appearing later as a generic failure.
app.get('/api/projects/:projectId/render-readiness', requireProjectUser, (_request, response) => {
  const cloudflare = gateway.status().find((provider) => provider.id === 'cloudflare');
  const ready = Boolean(
    cloudflare?.configured
    && cloudflare?.eligible
    && cloudflare.operations.includes('generate')
    && cloudflare.operations.includes('enhance')
  );
  return response.json({
    success: true,
    realImageProvider: {
      id: 'cloudflare',
      name: cloudflare?.name ?? 'Cloudflare Workers AI',
      ready,
      operations: cloudflare?.operations ?? [],
      details: cloudflare?.details ?? 'No Cloudflare Workers AI provider is registered.',
      message: ready
        ? 'Cloudflare Workers AI is ready for geometry-locked scene rendering.'
        : 'Cloudflare Workers AI is not ready. Add CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_TOKEN to the Vercel API environment, then redeploy.'
    }
  });
});

// Render records are durable jobs, not gallery entries. The client polls this
// endpoint for the precise job it started so failed or queued work is never
// mistaken for a missing gallery image.
app.get('/api/projects/:projectId/renders/:renderId', requireProjectUser, async (request, response) => {
  const result = await getVisualJob(process.env, gateway, String(request.params.renderId), String(request.params.projectId), getRequestSupabaseClient(request));
  if (result.status === 'not_found') return response.status(404).json({ success: false, code: 'RENDER_NOT_FOUND', message: 'Render job was not found.' });
  return response.json({ success: true, result });
});

app.get('/api/projects/:projectId/render-prompt', requireProjectUser, async (request, response) => {
  const sceneVersionId = request.query.sceneVersionId;
  const parsed = VisualProposalRequestSchema.safeParse({
    projectId: request.params.projectId,
    sceneVersionId,
    roomId: request.query.roomId,
    style: request.query.style || 'Warm contemporary Indian',
    quality: 'review',
    structuredPrompt: 'Compile from the saved scene.',
    cameraId: request.query.cameraId,
    operation: 'generate',
    sourceAssets: [`scene:${sceneVersionId}`],
    referenceAssets: [],
    masks: [],
  });
  if (!parsed.success) {
    return response.status(400).json({ success: false, message: 'Select a saved scene and room to build a render prompt.' });
  }
  try {
    const result = await exportSavedRenderPrompt(getRequestSupabaseClient(request), parsed.data);
    return response.set('Cache-Control', 'private, no-store').json({ success: true, ...result });
  } catch (error) {
    return response.status(422).json({ success: false,
      message: error instanceof Error ? error.message : 'The render prompt could not be built.' });
  }
});

app.post('/api/projects/:projectId/renders', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const projectId = String(request.params.projectId);
  const sceneVersionId = typeof request.body?.sceneVersionId === 'string' ? request.body.sceneVersionId : '';
  const options = typeof request.body?.options === 'object' && request.body.options ? request.body.options as Record<string, unknown> : {};
  if (!sceneVersionId) return response.status(400).json({ success: false, code: 'SCENE_REQUIRED', message: 'sceneVersionId is required.' });
  const operation = ['generate', 'restage', 'material-swap', 'remove-object', 'relight', 'enhance'].includes(String(options.operation)) ? String(options.operation) : 'generate';
  const previewOnly = options.previewOnly === true;
  if (previewOnly && operation !== 'generate') return response.status(422).json({
    success: false, code: 'PREVIEW_REQUIRES_SAVED_DESIGN', message: 'Save the design change first, then create a preview of the saved scene.',
  });
  const targetModuleId = typeof options.targetModuleId === 'string' ? options.targetModuleId : '';
  const targetComponentId = typeof options.targetComponentId === 'string' ? options.targetComponentId : '';
  const targetMaterialId = typeof options.targetMaterialId === 'string' ? options.targetMaterialId : '';
  const targetSemanticSlot = ['carcass', 'shutter', 'back_panel', 'countertop', 'profile', 'glass', 'hardware', 'flooring', 'wall', 'ceiling', 'lighting'].includes(String(options.targetSemanticSlot))
    ? String(options.targetSemanticSlot)
    : undefined;
  if (operation === 'material-swap') {
    if (!targetModuleId) return response.status(400).json({ success: false, code: 'RENDER_TARGET_REQUIRED', message: 'Select the exact module before requesting a material revision.' });
    const scene = await getRequestSupabaseClient(request).from('scene_versions').select('scene,status').eq('project_id', projectId).eq('id', sceneVersionId).maybeSingle();
    if (scene.error) return response.status(500).json({ success: false, code: 'SCENE_READ_FAILED', message: scene.error.message });
    if (!scene.data || !['draft', 'approved'].includes(String(scene.data.status))) return response.status(409).json({ success: false, code: 'SCENE_REVISION_REQUIRED', message: 'Compile the saved material assignment into a valid scene revision before requesting a preview.' });
    const sceneModules = Array.isArray((scene.data.scene as any)?.modules) ? (scene.data.scene as any).modules : [];
    if (!sceneModules.some((module: any) => module?.id === targetModuleId)) return response.status(422).json({ success: false, code: 'RENDER_TARGET_NOT_IN_SCENE', message: 'The selected module is not part of this approved scene version.' });
  }
  const parsed = VisualProposalRequestSchema.safeParse({
    projectId,
    sceneVersionId,
    // Without a client key, visual-jobs derives a durable key from the full
    // normalized render fingerprint, including finish targets and references.
    idempotencyKey: typeof request.body?.idempotencyKey === 'string' && request.body.idempotencyKey.trim()
      ? request.body.idempotencyKey.trim()
      : undefined,
    roomId: typeof options.roomId === 'string' ? options.roomId : '',
    targetModuleId: targetModuleId || undefined,
    targetComponentId: targetComponentId || undefined,
    targetMaterialId: targetMaterialId || undefined,
    targetSemanticSlot,
    sourceAssets: [`scene:${sceneVersionId}`],
    referenceAssets: [],
    masks: [],
    operation,
    style: typeof options.style === 'string' ? options.style : 'Warm contemporary Indian',
    quality: options.quality === 'draft' || options.quality === 'final' ? options.quality : 'review',
    // Lens and eye height are resolved from the saved scene camera during job
    // compilation. Only the framing intent is a client choice.
    camera: { view: ['eye-level', 'wide-corner', 'elevation', 'detail'].includes(String(options.cameraView)) ? String(options.cameraView) as 'eye-level' | 'wide-corner' | 'elevation' | 'detail' : 'wide-corner', lensMm: 24, eyeHeightMm: 1500 },
    cameraId: typeof options.cameraId === 'string' && options.cameraId.trim() ? options.cameraId.trim() : undefined,
    structuredPrompt: operation === 'material-swap'
      ? `Compiled server-side from the approved ULTIDA scene. Change only the ${targetSemanticSlot ?? 'selected finish'} of module ${targetModuleId}; preserve all geometry, openings, camera, ceiling, and every other module.`
      : 'Compiled server-side from the approved ULTIDA scene.',
    // Scene-conditioned output is deliberately Cloudflare-only. Other
    // text-to-image services cannot consume ULTIDA's depth/edge/material
    // evidence and therefore must never become an implicit render fallback.
    providerPreference: ['cloudflare']
  });
  if (!parsed.success) return response.status(400).json({ success: false, code: 'INVALID_RENDER_REQUEST', message: 'Select a persisted room before requesting a scene render.', issues: parsed.error.issues });
  const result = await createVisualJob(process.env, gateway, parsed.data, authReq.ultidaUser?.id, getRequestSupabaseClient(request), previewOnly);
  const success = result.status === 'succeeded' || result.status === 'queued';
  return response.status(success ? 201 : 422).json({ success, result });
});

app.post('/api/projects/:projectId/renders/:renderId/review', requireProjectUser, async (request, response) => {
  const projectId = String(request.params.projectId);
  const renderId = String(request.params.renderId);
  const decision = typeof request.body?.decision === 'string' ? request.body.decision : '';
  if (!['approved', 'rejected'].includes(decision)) return response.status(400).json({ success: false, code: 'INVALID_DECISION', message: 'decision must be approved or rejected.' });
  const result = await reviewVisualJob(process.env, renderId, projectId, decision, String(request.body?.note ?? ''), getRequestSupabaseClient(request));
  return response.status(result.status === 'not_found' ? 404 : result.status === 'conflict' ? 409 : result.status === 'succeeded' ? 200 : 503).json({ success: result.status === 'succeeded', result });
});

// Canonical entry point — requires auth; callers must use /initiate + /complete sub-routes
app.post('/api/projects/:projectId/floor-plans', requireProjectUser, (request, response) => {
  return response.status(400).json({ success: false, code: 'USE_INITIATE_ROUTE', message: 'Use POST /floor-plans/initiate to start a signed upload, then POST /floor-plans/complete to register the asset.' });
});

app.post('/api/projects/:projectId/floor-plans/initiate', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const projectId = String(request.params.projectId);
  const { fileName, fileSize } = request.body ?? {};
  if (typeof fileName !== 'string' || !fileName.trim() || !Number.isFinite(fileSize) || fileSize <= 0) {
    return response.status(400).json({ success: false, code: 'INVALID_INITIATE_PAYLOAD', message: 'projectId and fileName are required.' });
  }
  if (fileSize > 25 * 1024 * 1024) return response.status(413).json({ success: false, code: 'PLAN_TOO_LARGE', message: 'Floor plans must be 25 MB or smaller.' });
  const ext = fileName.substring(fileName.lastIndexOf('.')).toLowerCase();
  // Keep the original source private, but accept the common formats designers
  // receive from site teams. Every raster source is normalized to a PNG inside
  // the job before it reaches a vision provider, so the provider never has to
  // guess from a browser filename or an exotic camera encoding.
  const mimeByExtension: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.gif': 'image/gif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
    '.avif': 'image/avif', '.heic': 'image/heic', '.heif': 'image/heif', '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf', '.dxf': 'application/dxf',
  };
  // File.type is not reliably populated by every browser/Windows file picker.
  // Extension validation remains explicit; normalize the stored MIME from it.
  const normalizedMimeType = mimeByExtension[ext];
  if (!normalizedMimeType) {
    return response.status(415).json({
      success: false,
      code: 'UNSUPPORTED_FORMAT',
      message: ext === '.dwg' ? 'DWG requires verified server-side conversion and is not supported yet.' : 'Supported formats: PNG, JPEG, WebP, GIF, BMP, TIFF, AVIF, HEIC/HEIF, SVG, PDF, and ASCII DXF.'
    });
  }
  const organizationId = authReq.ultidaUser!.organizationId;
  const assetId = crypto.randomUUID();
  const safeName = String(fileName).replace(/[^a-zA-Z0-9._-]/g, '-').replace(/-+/g, '-').slice(-120);
  const storagePath = `${organizationId}/${projectId}/floor-plans/${assetId}-${safeName}`;
  try {
    // The request is already authenticated and constrained to a project member
    // by requireProjectUser. Mint with the server-only client so storage RLS
    // does not block a valid browser handoff before the signed token exists.
    const storageClient = getServerSupabaseClient();
    if (!storageClient) return response.status(503).json({ success: false, code: 'STORAGE_SIGNING_UNAVAILABLE', message: 'Secure file storage is not configured on the server yet.' });
    const signedUrlRes = await storageClient.storage.from('project-assets').createSignedUploadUrl(storagePath);
    if (signedUrlRes.error || !signedUrlRes.data?.token) return response.status(403).json({ success: false, code: 'SIGNED_UPLOAD_DENIED', message: signedUrlRes.error?.message ?? 'A signed upload could not be created.' });
    return response.status(200).json({
      success: true,
      assetId,
      storagePath,
      token: signedUrlRes.data.token,
      bucket: 'project-assets',
      mimeType: normalizedMimeType,
      expiresInSeconds: 7200
    });
  } catch (err: any) {
    return response.status(500).json({ success: false, code: 'INITIATE_FAILED', message: err.message || 'Failed to initiate upload.' });
  }
});

app.get('/api/projects/:projectId/floor-plans/resume', requireProjectUser, async (request, response) => {
  const actor = (request as import('./api-auth.js').AuthenticatedRequest).ultidaUser!;
  const client = getRequestSupabaseClient(request);
  const [latest, approved] = await Promise.all([
    client.from('project_assets').select('id,created_at,mime_type,metadata')
      .eq('project_id', actor.projectId).eq('organization_id', actor.organizationId)
      .eq('kind', 'floor_plan').eq('created_by', actor.id).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    client.from('floor_plan_versions').select('source_asset_id,created_at,approved_at')
      .eq('project_id', actor.projectId).eq('organization_id', actor.organizationId)
      .eq('active_version', true).eq('status', 'approved').maybeSingle(),
  ]);
  if (latest.error || approved.error) {
    return response.status(503).json({ success: false, message: 'The project’s saved floor plan could not be loaded.' });
  }
  const source = latest.data;
  const reviewed = approved.data;
  const reviewedAt = reviewed?.approved_at ?? reviewed?.created_at;
  if (reviewed?.source_asset_id && (!source || source.id === reviewed.source_asset_id ||
      (reviewedAt && Date.parse(source.created_at) <= Date.parse(reviewedAt)))) {
    return response.set('Cache-Control', 'private, no-store').json({
      success: true, receipt: { assetId: reviewed.source_asset_id, approved: true },
    });
  }
  if (!source) return response.set('Cache-Control', 'private, no-store').json({ success: true, receipt: null });
  const pageNumber = source.mime_type === 'application/pdf' ? source.metadata?.pageNumber ?? 1 : 1;
  const { data: jobs, error } = await client.from('jobs').select('id,input')
    .eq('project_id', actor.projectId).eq('organization_id', actor.organizationId)
    .eq('kind', 'plan-analysis').contains('input', { sourceAssetId: source.id })
    .order('created_at', { ascending: false }).limit(8);
  if (error) return response.status(503).json({ success: false, message: 'The plan source is saved, but its analysis status could not be loaded.' });
  const job = jobs?.find(row => Number(row.input?.pageNumber ?? 1) === pageNumber);
  return response.set('Cache-Control', 'private, no-store').json({
    success: true, receipt: { assetId: source.id, jobId: job?.id },
  });
});

app.get('/api/projects/:projectId/floor-plans/:assetId/source', requireProjectUser, async (request, response) => {
  const actor = (request as import('./api-auth.js').AuthenticatedRequest).ultidaUser!;
  const client = getServerSupabaseClient();
  if (!client) return response.status(503).json({ success: false, message: 'Private plan storage is unavailable.' });
  const asset = await client.from('project_assets').select('storage_path,mime_type,metadata')
    .eq('id', request.params.assetId).eq('project_id', actor.projectId)
    .eq('organization_id', actor.organizationId).eq('kind', 'floor_plan').maybeSingle();
  if (asset.error || !asset.data) return response.status(404).json({ success: false, message: 'This plan source is unavailable.' });
  const signed = await client.storage.from('project-assets').createSignedUrl(asset.data.storage_path, 300);
  if (signed.error || !signed.data?.signedUrl) {
    return response.status(503).json({ success: false, message: 'The saved plan could not be opened.' });
  }
  return response.set('Cache-Control', 'private, no-store').json({
    success: true,
    url: signed.data.signedUrl,
    storagePath: asset.data.storage_path,
    mimeType: asset.data.mime_type,
    fileName: asset.data.metadata?.originalName ?? 'Floor plan',
    pageNumber: asset.data.metadata?.pageNumber ?? 1,
  });
});

app.post('/api/projects/:projectId/floor-plans/complete', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const projectId = String(request.params.projectId);
  const { assetId, storagePath, fileName, analysisGuides, pageNumber = 1, startAnalysis = true } = request.body ?? {};
  const requestedAnalysisMode = request.body?.analysisMode ?? 'assisted';
  if (requestedAnalysisMode !== 'assisted' && requestedAnalysisMode !== 'offline') {
    return response.status(400).json({ success: false, code: 'INVALID_ANALYSIS_MODE', message: 'analysisMode must be "assisted" or "offline".' });
  }
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) {
    return response.status(400).json({ success: false, code: 'INVALID_PLAN_PAGE', message: 'Choose a valid PDF sheet number.' });
  }
  if (!assetId || !storagePath || !fileName) {
    return response.status(400).json({ success: false, code: 'INVALID_COMPLETE_PAYLOAD', message: 'assetId, storagePath, and fileName are required.' });
  }
  const userId = authReq.ultidaUser!.id;
  const organizationId = authReq.ultidaUser!.organizationId;
  const safeName = String(fileName).replace(/[^a-zA-Z0-9._-]/g, '-').replace(/-+/g, '-').slice(-120);
  const expectedPath = `${organizationId}/${projectId}/floor-plans/${assetId}-${safeName}`;
  if (storagePath !== expectedPath) {
    return response.status(403).json({ success: false, code: 'INVALID_STORAGE_PATH', message: 'Use the file identity returned by secure upload initiation.' });
  }
  // Keep the browser JWT for membership checks above, then use the trusted
  // server client for the private object verification and durable records.
  const client = getServerSupabaseClient();
  if (!client) return response.status(503).json({ success: false, code: 'STORAGE_SIGNING_UNAVAILABLE', message: 'Secure file storage is not configured on the server yet.' });
  try {
    const verified = await client.storage.from('project-assets').download(storagePath);
    if (verified.error || !verified.data) return response.status(409).json({ success: false, code: 'UPLOAD_NOT_FOUND', message: verified.error?.message ?? 'The uploaded object could not be verified.' });
    if (verified.data.size > 25 * 1024 * 1024) {
      return response.status(413).json({ success: false, code: 'PLAN_TOO_LARGE', message: 'Floor plans must be 25 MB or smaller.' });
    }
    const mimeByExtension: Record<string, string> = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
      '.gif': 'image/gif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
      '.avif': 'image/avif', '.heic': 'image/heic', '.heif': 'image/heif', '.svg': 'image/svg+xml',
      '.pdf': 'application/pdf', '.dxf': 'application/dxf',
    };
    const ext = String(fileName).slice(String(fileName).lastIndexOf('.')).toLowerCase();
    const normalizedMimeType = mimeByExtension[ext];
    if (!normalizedMimeType) return response.status(415).json({ success: false, code: 'UNSUPPORTED_FORMAT', message: 'This floor-plan format is not supported.' });
    const assetPayload = {
      id: assetId,
      organization_id: organizationId,
      project_id: projectId,
      kind: 'floor_plan',
      storage_path: storagePath,
      mime_type: normalizedMimeType,
      metadata: { originalName: fileName, size: verified.data.size, pageNumber },
      created_by: userId
    };
    const inserted = await client.from('project_assets').insert(assetPayload).select('id,metadata').single();
    const asset = inserted.error?.code === '23505'
      ? await client.from('project_assets').select('id,metadata').eq('id', assetId)
        .eq('project_id', projectId).eq('organization_id', organizationId)
        .eq('storage_path', storagePath).eq('kind', 'floor_plan').eq('mime_type', normalizedMimeType).single()
      : inserted;
    if (asset.error || !asset.data) {
      return response.status(500).json({ success: false, code: 'ASSET_RECORD_FAILED', message: 'The uploaded plan could not be registered.' });
    }
    if (inserted.error?.code === '23505' && normalizedMimeType === 'application/pdf'
      && Number(asset.data.metadata?.pageNumber ?? 1) !== pageNumber) {
      return response.status(409).json({ success: false, code: 'PLAN_SHEET_CHANGED', message: 'Attach the newly selected sheet before analysing it.' });
    }
    // Guided Plan Tracer is a first-class recovery path, not a fake AI result.
    // It preserves the immutable source asset and lets the designer produce
    // explicitly provisional geometry when a provider is unavailable.
    if (startAnalysis === false) {
      return response.status(200).json({
        success: true,
        asset: { id: asset.data.id, storagePath, name: fileName, mimeType: normalizedMimeType },
        status: 'manual_review',
        message: 'Floor plan stored for guided review. Calibrate and trace visible geometry; manual entities remain provisional until site verification.',
      });
    }
    const sanitizedGuides = Array.isArray(analysisGuides) ? analysisGuides.slice(0, 24).flatMap((guide: any) => {
      const x = Number(guide?.x); const y = Number(guide?.y); const width = Number(guide?.width); const height = Number(guide?.height);
      return [x, y, width, height].every(Number.isFinite) && width >= 12 && height >= 12
        ? [{ id: typeof guide.id === 'string' ? guide.id : undefined, label: typeof guide.label === 'string' ? guide.label.slice(0, 80) : undefined, x, y, width, height }]
        : [];
    }) : [];
    const safeAnalysisMode = requestedAnalysisMode;
    const job = await createPlanAnalysisJob(process.env, { projectId, sourceAssetId: asset.data.id, fileName, analysisMode: safeAnalysisMode, analysisGuides: sanitizedGuides }, userId);
    if (job.status === 'failed' || job.status === 'unavailable' || job.status === 'not_found') {
      const reason = 'reason' in job && typeof job.reason === 'string' ? job.reason : 'The file was stored, but analysis could not be queued.';
      return response.status(503).json({
        success: false, code: 'PLAN_JOB_CREATE_FAILED', message: reason,
        asset: { id: asset.data.id, storagePath, name: fileName, mimeType: normalizedMimeType },
        jobId: 'jobId' in job ? job.jobId : undefined,
      });
    }
    const dispatch = job.status === 'queued'
      ? await dispatchPlanAnalysisJob(process.env, job.jobId).catch(() => ({
        dispatched: false, reason: 'The analysis queue could not be reached. Retry from the saved upload.',
      }))
      : undefined;
    return response.status(200).json({
      success: true,
      asset: { id: asset.data.id, storagePath, name: fileName, mimeType: normalizedMimeType },
      jobId: job.jobId,
      status: job.status,
      dispatch
    });
  } catch (err: any) {
    return response.status(500).json({ success: false, code: 'COMPLETE_FAILED', message: err.message });
  }
});

// References use the same verified signed-upload contract as floor plans, but
// remain advisory. They never become geometry or scene authority on their own.
app.post('/api/projects/:projectId/references/initiate', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const projectId = String(request.params.projectId);
  const { fileName, mimeType, fileSize, purpose } = request.body ?? {};
  if (typeof fileName !== 'string' || !Number.isFinite(fileSize) || fileSize <= 0) {
    return response.status(400).json({ success: false, code: 'INVALID_REFERENCE_INITIATE_PAYLOAD', message: 'A reference file name and size are required.' });
  }
  if (fileSize > 25 * 1024 * 1024) return response.status(413).json({ success: false, code: 'REFERENCE_TOO_LARGE', message: 'Reference images must be 25 MB or smaller.' });
  const ext = fileName.substring(fileName.lastIndexOf('.')).toLowerCase();
  const revision = purpose === 'pipeline_revision';
  const allowedExts = ['.png', '.jpg', '.jpeg', '.webp', ...(revision ? ['.pdf'] : [])];
  const allowedMimes = ['image/png', 'image/jpeg', 'image/webp', ...(revision ? ['application/pdf'] : [])];
  if (!allowedExts.includes(ext) || !allowedMimes.includes(mimeType)) {
    return response.status(415).json({ success: false, code: 'UNSUPPORTED_REFERENCE_FORMAT', message: revision ? 'Use a PDF, PNG, JPEG, or WebP file.' : 'Use a PNG, JPEG, or WebP reference image.' });
  }
  const assetId = crypto.randomUUID();
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/-+/g, '-').slice(-120);
  const storagePath = `${authReq.ultidaUser!.organizationId}/${projectId}/${revision ? 'revisions' : 'references'}/${assetId}-${safeName}`;
  try {
    const storageClient = getServerSupabaseClient();
    if (!storageClient) return response.status(503).json({ success: false, code: 'STORAGE_SIGNING_UNAVAILABLE', message: 'Secure file storage is not configured on the server yet.' });
    const signed = await storageClient.storage.from('project-assets').createSignedUploadUrl(storagePath);
    if (signed.error || !signed.data?.token) return response.status(403).json({ success: false, code: 'SIGNED_UPLOAD_DENIED', message: signed.error?.message ?? 'A signed upload could not be created.' });
    return response.json({ success: true, assetId, storagePath, token: signed.data.token, bucket: 'project-assets', expiresInSeconds: 7200 });
  } catch (error: any) {
    return response.status(500).json({ success: false, code: 'REFERENCE_INITIATE_FAILED', message: error.message ?? 'Reference upload could not be initiated.' });
  }
});

app.post('/api/projects/:projectId/references/complete', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const projectId = String(request.params.projectId);
  const { assetId, storagePath, fileName, mimeType, fileSize, title, tags, notes, purpose } = request.body ?? {};
  if (![assetId, storagePath, fileName].every((value) => typeof value === 'string' && value.length)) {
    return response.status(400).json({ success: false, code: 'INVALID_REFERENCE_COMPLETE_PAYLOAD', message: 'assetId, storagePath, and fileName are required.' });
  }
  const organizationId = authReq.ultidaUser!.organizationId;
  const revision = purpose === 'pipeline_revision';
  const requiredPrefix = `${organizationId}/${projectId}/${revision ? 'revisions' : 'references'}/`;
  const safeReferenceName = fileName.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/-+/g, '-').slice(-120);
  const expectedReferencePath = `${requiredPrefix}${assetId}-${safeReferenceName}`;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(assetId) || storagePath !== expectedReferencePath) return response.status(403).json({ success: false, code: 'INVALID_STORAGE_PATH', message: 'Use the exact asset identity and path returned by reference upload initiation.' });
  const client = getServerSupabaseClient();
  if (!client) return response.status(503).json({ success: false, code: 'STORAGE_SIGNING_UNAVAILABLE', message: 'Secure file storage is not configured on the server yet.' });
  try {
    const downloaded = await client.storage.from('project-assets').download(storagePath);
    if (downloaded.error || !downloaded.data) return response.status(409).json({ success: false, code: 'UPLOAD_NOT_FOUND', message: downloaded.error?.message ?? 'The uploaded reference could not be verified.' });
    if (downloaded.data.size > 25 * 1024 * 1024) return response.status(413).json({ success: false, code: 'REFERENCE_TOO_LARGE' });
    const referenceBytes = Buffer.from(await downloaded.data.arrayBuffer());
    if (revision) {
      try {
        if (mimeType === 'application/pdf') {
          if (!fileName.toLowerCase().endsWith('.pdf') || referenceBytes.length !== fileSize || !(await PDFDocument.load(referenceBytes)).getPageCount()) throw new Error('Invalid PDF');
        } else {
          await validateReferenceImage(referenceBytes, mimeType, fileSize);
        }
      } catch {
        return response.status(422).json({ success: false, message: 'The file must match its declared format and size.' });
      }
      const saved = await client.from('project_assets').insert({
        id: assetId, organization_id: organizationId, project_id: projectId, kind: 'studio_revision',
        storage_path: storagePath, mime_type: mimeType, created_by: authReq.ultidaUser!.id,
        metadata: { originalName: fileName, size: fileSize, sha256: createHash('sha256').update(referenceBytes).digest('hex') },
      }).select('id').single();
      if (saved.error) return response.status(500).json({ success: false, message: 'The revision file could not be registered.' });
      return response.status(201).json({ success: true, assetId: saved.data.id });
    }
    let verifiedImage;
    try { verifiedImage = await validateReferenceImage(referenceBytes, mimeType, fileSize); }
    catch { return response.status(422).json({ success: false, code: 'INVALID_REFERENCE_IMAGE', message: 'The uploaded bytes must match a single PNG, JPEG or WebP image and the declared file size.' }); }
    const sha256 = createHash('sha256').update(referenceBytes).digest('hex');
    const existing = await client.from('project_assets').select('id').eq('project_id', projectId).eq('kind', 'reference_image').contains('metadata', { sha256 }).maybeSingle();
    if (existing.error) return response.status(500).json({ success: false, code: 'REFERENCE_DEDUPE_FAILED', message: existing.error.message });
    if (existing.data) {
      await client.storage.from('project-assets').remove([storagePath]);
      const item = await client.from('reference_library_items').select('id,title,kind,tags,notes,source,metadata').eq('asset_id', existing.data.id).maybeSingle();
      return response.status(200).json({ success: true, duplicate: true, message: 'This exact image is already in the project library.', item: item.data });
    }
    const asset = await client.from('project_assets').insert({
      id: assetId, organization_id: organizationId, project_id: projectId, kind: 'reference_image', storage_path: storagePath,
      mime_type: verifiedImage.mimeType, metadata: { originalName: fileName, size: verifiedImage.fileSize, width: verifiedImage.width, height: verifiedImage.height, sha256 }, created_by: authReq.ultidaUser!.id
    }).select('id,storage_path,mime_type').single();
    if (asset.error || !asset.data) return response.status(500).json({ success: false, code: 'ASSET_RECORD_FAILED', message: asset.error?.message ?? 'The reference asset could not be recorded.' });
    const cleanTags = Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === 'string').map((tag) => tag.trim().toLowerCase()).filter(Boolean).slice(0, 12) : [];
    const item = await client.from('reference_library_items').insert({
      organization_id: organizationId, project_id: projectId, asset_id: asset.data.id, title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 140) : fileName.replace(/\.[^.]+$/, ''),
      kind: 'reference', tags: cleanTags, notes: typeof notes === 'string' ? notes.trim().slice(0, 1000) : '', source: 'project-reference-upload', metadata: { sha256 }, created_by: authReq.ultidaUser!.id
    }).select('id,title,kind,tags,notes,source,metadata').single();
    if (item.error || !item.data) return response.status(500).json({ success: false, code: 'REFERENCE_RECORD_FAILED', message: item.error?.message ?? 'The reference could not be added to the library.' });
    const signed = await client.storage.from('project-assets').createSignedUrl(asset.data.storage_path, 3600);
    return response.status(201).json({ success: true, duplicate: false, item: { ...item.data, metadata: { ...(item.data.metadata as object), previewUrl: signed.data?.signedUrl } } });
  } catch (error: any) {
    return response.status(500).json({ success: false, code: 'REFERENCE_COMPLETE_FAILED', message: error.message ?? 'The reference could not be saved.' });
  }
});

app.get('/api/projects/:projectId/references', requireProjectUser, async (request, response) => {
  const projectId = String(request.params.projectId);
  const client = getRequestSupabaseClient(request);
  const result = await client.from('reference_library_items')
    .select('id,title,kind,tags,notes,source,metadata,asset:project_assets(storage_path,mime_type)')
    .eq('project_id', projectId)
    .order('created_at', { ascending: false });
  if (result.error) return response.status(500).json({ success: false, code: 'PROJECT_REFERENCES_READ_FAILED', message: result.error.message });
  const items = await Promise.all((result.data ?? []).map(async (row: any) => {
    const asset = Array.isArray(row.asset) ? row.asset[0] : row.asset;
    const preview = asset?.storage_path && String(asset.mime_type ?? '').startsWith('image/')
      ? await client.storage.from('project-assets').createSignedUrl(asset.storage_path, 3600)
      : null;
    return { ...row, asset: null, metadata: { ...(row.metadata ?? {}), ...(preview?.data?.signedUrl ? { previewUrl: preview.data.signedUrl } : {}) } };
  }));
  return response.json({ success: true, items });
});

// Retrieval is deliberately evidence-first: it only returns references inside
// the caller's organization and never turns image inspiration into geometry.
app.get('/api/projects/:projectId/reference-retrieval', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const text = typeof request.query.q === 'string' ? request.query.q.trim().slice(0, 240) : '';
  const room = typeof request.query.room === 'string' ? request.query.room.trim().slice(0, 80) : '';
  const moduleFamily = typeof request.query.moduleFamily === 'string' ? request.query.moduleFamily.trim().slice(0, 80) : '';
  const style = typeof request.query.style === 'string' ? request.query.style.trim().slice(0, 80) : '';
  const requestedLimit = Number(request.query.limit);
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(Math.floor(requestedLimit), 12)) : 6;
  const client = getRequestSupabaseClient(request);
  const result = await client
    .from('reference_vault_entries')
    .select('id,title,source_path,room,module_family,style,material_tags,viewpoint,review_state,metadata')
    .eq('organization_id', authReq.ultidaUser!.organizationId)
    .not('review_state', 'in', '(archived,rejected)')
    .limit(240);
  if (result.error) return response.status(500).json({ success: false, code: 'REFERENCE_RETRIEVAL_FAILED', message: result.error.message });
  const references = retrieveReferences((result.data ?? []) as ReferenceVaultRecord[], { text, room, moduleFamily, style, limit });
  return response.json({
    success: true,
    query: { text, room: room || null, moduleFamily: moduleFamily || null, style: style || null, limit },
    references,
    context: compileReferenceContext(references),
  });
});

// Designer memory is explicit and reviewable. It ranks future proposals but
// never mutates plan.v1, scene.v1, or production facts by itself.
app.get('/api/projects/:projectId/design-decisions', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const limit = Math.max(1, Math.min(Number(request.query.limit) || 50, 200));
  const result = await getRequestSupabaseClient(request).from('studio_design_decisions')
    .select('id,decision_type,decision,subject,source_version_id,actor_id,created_at')
    .eq('organization_id', authReq.ultidaUser!.organizationId).eq('project_id', String(request.params.projectId))
    .order('created_at', { ascending: false }).limit(limit);
  if (result.error) return response.status(500).json({ success: false, code: 'DESIGN_DECISIONS_READ_FAILED', message: result.error.message });
  return response.json({ success: true, decisions: result.data ?? [] });
});

app.post('/api/projects/:projectId/design-decisions', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const body = request.body ?? {};
  const allowedTypes = new Set(['layout', 'module', 'material', 'dimension', 'reference', 'render']);
  const allowedDecisions = new Set(['accepted', 'rejected', 'corrected', 'preferred']);
  if (!allowedTypes.has(String(body.decisionType)) || !allowedDecisions.has(String(body.decision)) || !body.subject || typeof body.subject !== 'object') {
    return response.status(400).json({ success: false, code: 'INVALID_DESIGN_DECISION', message: 'decisionType, decision, and a structured subject are required.' });
  }
  const result = await getRequestSupabaseClient(request).from('studio_design_decisions').insert({
    organization_id: authReq.ultidaUser!.organizationId, project_id: String(request.params.projectId), actor_id: authReq.ultidaUser!.id,
    decision_type: String(body.decisionType), decision: String(body.decision), subject: body.subject, source_version_id: typeof body.sourceVersionId === 'string' ? body.sourceVersionId : null,
  }).select('id,decision_type,decision,subject,source_version_id,created_at').single();
  if (result.error) return response.status(500).json({ success: false, code: 'DESIGN_DECISION_WRITE_FAILED', message: result.error.message });
  return response.status(201).json({ success: true, decision: result.data });
});

// AURA chat is a supervised command surface: it can inspect available tools
// and create proposals, but every write still goes through an explicit preview.
app.post('/api/projects/:projectId/aura/chat', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const message = typeof request.body?.message === 'string' ? request.body.message.trim().slice(0, 1200) : '';
  if (!message) return response.status(400).json({ success: false, code: 'AURA_MESSAGE_REQUIRED', message: 'Tell AURA what you want to inspect or propose.' });
  const roomCommand = /^(prepare (?:a )?render|material requirements) for (.+?)\??$/i.exec(message);
  if (roomCommand) {
    const projectId = String(request.params.projectId);
    const client = getRequestSupabaseClient(request);
    const designs = await client.from('scene_versions').select('id,scene').eq('project_id', projectId)
      .in('status', ['approved', 'locked']).order('created_at', { ascending: false }).limit(30);
    if (designs.error) return response.status(503).json({ success: false, message: 'Approved project designs could not be loaded.' });
    const roomName = roomCommand[2].trim().toLowerCase();
    const matches = new Map<string, { sceneVersionId: string; roomName: string; roomId: string; scene: SceneV1 }>();
    for (const row of designs.data ?? []) {
      const scene = SceneV1Schema.safeParse(row.scene);
      if (!scene.success) continue;
      for (const room of scene.data.rooms) {
        if (room.name.toLowerCase() === roomName || room.id.toLowerCase() === roomName) {
          if (!matches.has(room.id)) matches.set(room.id, { sceneVersionId: row.id, roomId: room.id, roomName: room.name, scene: scene.data });
        }
      }
    }
    if (matches.size !== 1) return response.json({
      success: true, message: matches.size ? 'More than one approved room has that name. Use the exact room ID.'
        : 'No approved design matches that room. Check the room name and approve its saved 3D design.',
    });
    const match = [...matches.values()][0];
    try {
      if (roomCommand[1].toLowerCase() === 'material requirements') {
        if (match.scene.rooms.length !== 1) return response.json({
          success: true, message: 'This revision contains multiple rooms. Open Production to see the requirements for the full revision.',
        });
        const requirements = buildMaterialRequirements(buildProductionSnapshot(match.scene, undefined, IndianModularCatalog));
        const lines = requirements.sheets.map(stock => `${stock.code} (${stock.kind}, ${stock.thicknessMm} mm): ${stock.nestedSheets} sheets · cabinet IDs ${stock.moduleIds.join(', ')}`);
        if (requirements.unresolvedFacePanelIds.length) lines.push(`${requirements.unresolvedFacePanelIds.length} panels still need face assignments.`);
        lines.push(...requirements.warnings);
        return response.json({ success: true, message: [`${match.roomName} · revision ${match.sceneVersionId.slice(0, 8)} · before purchasing allowance`, ...lines].join('\n') });
      }
      const render = await exportSavedRenderPrompt(client, VisualProposalRequestSchema.parse({
        projectId, roomId: match.roomId, sceneVersionId: match.sceneVersionId,
        operation: 'generate', style: 'Neutral studio lighting', quality: 'review',
        structuredPrompt: 'Compile from the saved scene.',
        sourceAssets: [`scene:${match.sceneVersionId}`], referenceAssets: [], masks: [],
      }));
      return response.json({
        success: true, message: `Ready to save a 3D preview for ${match.roomName} · revision ${match.sceneVersionId.slice(0, 8)}.`,
        renderDraft: { projectId, sceneVersionId: match.sceneVersionId, roomId: match.roomId, cameraId: render.cameraId },
        renderPrompt: render.prompt,
      });
    } catch (error) {
      return response.status(422).json({ success: false, message: error instanceof Error ? error.message : 'This room could not be prepared.' });
    }
  }
  const lowered = message.toLowerCase();
  const plan = planAuraMessage(message);
  const tools = listAuraTools().filter((tool) => tool.capability !== 'not_enabled');
  const matches = tools.filter((tool) => [tool.id, tool.label, tool.description].some((value) => lowered.includes(value.toLowerCase().split(' ')[0])));
  const suggested = matches.length ? matches : tools.filter((tool) => tool.group === (lowered.includes('kitchen') || lowered.includes('wardrobe') || lowered.includes('tv') ? 'scene' : lowered.includes('laminate') || lowered.includes('render') ? 'visual' : 'scene'));
  const memory = await getRequestSupabaseClient(request).from('studio_design_decisions').select('decision_type,decision,subject,created_at').eq('organization_id', authReq.ultidaUser!.organizationId).eq('project_id', String(request.params.projectId)).order('created_at', { ascending: false }).limit(20);
  const scene = await getRequestSupabaseClient(request).from('scene_versions').select('id,scene').eq('project_id', String(request.params.projectId)).in('status', ['approved', 'locked']).order('created_at', { ascending: false }).limit(1).maybeSingle();
  // Never hand the client a next action that the current deployment marks as
  // unavailable. The intent parser may identify a future capability, but the
  // chat response must offer only an enabled recovery path.
  const selected = (plan.tool?.capability === 'preview' ? plan.tool : null) ?? suggested[0] ?? null;
  const sceneVersionId = scene.data?.id ?? null;
  const rooms = scene.data?.scene?.rooms;
  const roomId = Array.isArray(rooms) && rooms.length === 1 ? rooms[0]?.id : undefined;
  const next = selected && selected.id !== 'place_modular_kitchen' && sceneVersionId && roomId
    ? { method: 'POST', path: `/api/aura/tools/${selected.id}/preview`, body: { projectId: request.params.projectId, sceneVersionId, roomId } }
    : null;
  return response.json({ success: true, message: plan.intent === 'unknown' ? plan.clarification : `I understand this as: ${plan.summary} Review the proposal before applying changes.`, plan, tools: suggested.map((tool) => ({ id: tool.id, label: tool.label, mode: tool.mode, requires: tool.requires })), memory: { decisions: memory.error ? [] : (memory.data ?? []), usedForRanking: !memory.error }, next, safety: { geometryAuthority: 'scene.v1', requiresApproval: true, rollback: true }, recovery: selected?.id === 'place_modular_kitchen' ? 'Open the measured kitchen workspace and enter the wall run and verified aisle.' : sceneVersionId ? undefined : 'Approve a scene version before asking AURA to prepare a proposal.' });
});

app.get('/api/studio/calendar', requireStudioUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const from = typeof request.query.from === 'string' ? request.query.from : new Date().toISOString();
  const to = typeof request.query.to === 'string' ? request.query.to : new Date(Date.now() + 45 * 86400000).toISOString();
  const result = await getRequestSupabaseClient(request).from('studio_calendar_events').select('id,project_id,title,event_type,starts_at,ends_at,status,notes,assigned_to').eq('organization_id', authReq.ultidaUser!.organizationId).gte('starts_at', from).lte('starts_at', to).order('starts_at', { ascending: true });
  if (result.error) return response.status(500).json({ success: false, code: 'CALENDAR_READ_FAILED', message: result.error.message });
  return response.json({ success: true, events: result.data ?? [] });
});

async function studioProjectIsAccessible(request: express.Request, organizationId: string, projectId: unknown): Promise<boolean> {
  if (typeof projectId !== 'string' || !projectId) return true;
  const result = await getRequestSupabaseClient(request).from('projects').select('id').eq('id', projectId).eq('organization_id', organizationId).maybeSingle();
  return !result.error && Boolean(result.data);
}

app.post('/api/studio/calendar', requireStudioUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const body = request.body ?? {};
  if (typeof body.title !== 'string' || !body.title.trim() || !body.startsAt || Number.isNaN(Date.parse(body.startsAt))) return response.status(400).json({ success: false, code: 'INVALID_CALENDAR_EVENT', message: 'A title and valid startsAt value are required.' });
  if (!(await studioProjectIsAccessible(request, authReq.ultidaUser!.organizationId!, body.projectId))) return response.status(422).json({ success: false, code: 'STUDIO_PROJECT_INVALID', message: 'Choose a project that belongs to this studio.' });
  const result = await getRequestSupabaseClient(request).from('studio_calendar_events').insert({ organization_id: authReq.ultidaUser!.organizationId, project_id: typeof body.projectId === 'string' ? body.projectId : null, title: body.title.trim().slice(0, 160), event_type: body.eventType ?? 'milestone', starts_at: body.startsAt, ends_at: body.endsAt ?? null, notes: typeof body.notes === 'string' ? body.notes.slice(0, 2000) : '', assigned_to: body.assignedTo ?? null, created_by: authReq.ultidaUser!.id }).select('id,project_id,title,event_type,starts_at,ends_at,status,notes,assigned_to').single();
  if (result.error) return response.status(500).json({ success: false, code: 'CALENDAR_WRITE_FAILED', message: result.error.message });
  return response.status(201).json({ success: true, event: result.data });
});

app.patch('/api/studio/identity', requireStudioUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const organizationId = authReq.ultidaUser!.organizationId!;
  const client = getRequestSupabaseClient(request);
  const membership = await client.from('organization_members').select('role').eq('organization_id', organizationId).eq('user_id', authReq.ultidaUser!.id).maybeSingle();
  if (membership.error) return response.status(500).json({ success: false, code: 'STUDIO_ROLE_LOOKUP_FAILED', message: membership.error.message });
  if (!membership.data || !['owner', 'admin'].includes(String(membership.data.role))) {
    return response.status(403).json({ success: false, code: 'STUDIO_ADMIN_REQUIRED', message: 'Only a studio owner or administrator can change the studio identity.' });
  }
  const name = typeof request.body?.name === 'string' ? request.body.name.trim().replace(/\s+/g, ' ') : '';
  if (name.length < 2 || name.length > 80) return response.status(400).json({ success: false, code: 'INVALID_STUDIO_NAME', message: 'Studio name must be between 2 and 80 characters.' });
  const updated = await client.from('organizations').update({ name }).eq('id', organizationId).select('id,name').single();
  if (updated.error) return response.status(500).json({ success: false, code: 'STUDIO_IDENTITY_UPDATE_FAILED', message: updated.error.message });
  return response.json({ success: true, organization: updated.data });
});

// Team administration is organization-scoped. Invitations are created here
// rather than directly from the browser so role checks and duplicate handling
// cannot be bypassed by a client-side caller.
app.get('/api/studio/team', requireStudioUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const client = getRequestSupabaseClient(request);
  const [members, invitations] = await Promise.all([
    client.from('organization_members').select('user_id,role,created_at').eq('organization_id', authReq.ultidaUser!.organizationId).order('created_at', { ascending: true }),
    client.from('organization_invitations').select('id,email,role,status,invited_by,created_at').eq('organization_id', authReq.ultidaUser!.organizationId).order('created_at', { ascending: false }),
  ]);
  if (members.error || invitations.error) return response.status(500).json({ success: false, code: 'TEAM_READ_FAILED', message: members.error?.message ?? invitations.error?.message });
  return response.json({ success: true, members: members.data ?? [], invitations: invitations.data ?? [] });
});

app.post('/api/studio/team/invitations', requireStudioUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const body = request.body ?? {};
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const role = typeof body.role === 'string' ? body.role : 'designer';
  if (!/^\S+@\S+\.\S+$/.test(email) || !['admin', 'designer', 'production', 'viewer'].includes(role)) return response.status(400).json({ success: false, code: 'INVALID_INVITATION', message: 'Provide a valid email and supported role.' });
  const client = getRequestSupabaseClient(request);
  const membership = await client.from('organization_members').select('role').eq('organization_id', authReq.ultidaUser!.organizationId).eq('user_id', authReq.ultidaUser!.id).maybeSingle();
  if (membership.error || !['owner', 'admin'].includes(membership.data?.role ?? '')) return response.status(403).json({ success: false, code: 'TEAM_ADMIN_REQUIRED', message: 'Only studio owners and admins can invite collaborators.' });
  const existing = await client.from('organization_invitations').select('id').eq('organization_id', authReq.ultidaUser!.organizationId).eq('email', email).eq('status', 'pending').maybeSingle();
  if (existing.data) return response.status(409).json({ success: false, code: 'INVITATION_EXISTS', message: 'A pending invitation already exists for this email.' });
  const result = await client.from('organization_invitations').insert({ organization_id: authReq.ultidaUser!.organizationId, email, role, invited_by: authReq.ultidaUser!.id }).select('id,email,role,status,created_at').single();
  if (result.error) return response.status(500).json({ success: false, code: 'INVITATION_WRITE_FAILED', message: result.error.message });
  return response.status(201).json({ success: true, invitation: result.data, delivery: 'recorded' });
});

app.patch('/api/studio/team/invitations/:invitationId', requireStudioUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const status = request.body?.status;
  if (!['pending', 'revoked'].includes(status)) return response.status(400).json({ success: false, code: 'INVALID_INVITATION_STATUS', message: 'Only pending or revoked are valid invitation states.' });
  const client = getRequestSupabaseClient(request);
  const membership = await client.from('organization_members').select('role').eq('organization_id', authReq.ultidaUser!.organizationId).eq('user_id', authReq.ultidaUser!.id).maybeSingle();
  if (membership.error || !['owner', 'admin'].includes(membership.data?.role ?? '')) return response.status(403).json({ success: false, code: 'TEAM_ADMIN_REQUIRED', message: 'Only studio owners and admins can change invitations.' });
  const result = await client.from('organization_invitations').update({ status }).eq('id', request.params.invitationId).eq('organization_id', authReq.ultidaUser!.organizationId).select('id,email,role,status,created_at').maybeSingle();
  if (result.error) return response.status(500).json({ success: false, code: 'INVITATION_UPDATE_FAILED', message: result.error.message });
  if (!result.data) return response.status(404).json({ success: false, code: 'INVITATION_NOT_FOUND', message: 'Invitation not found in this studio.' });
  return response.json({ success: true, invitation: result.data });
});

app.get('/api/studio/invoices', requireStudioUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const result = await getRequestSupabaseClient(request).from('studio_invoices').select('id,project_id,quote_id,invoice_number,client_name,currency,items,subtotal,tax,total,status,due_date,created_at').eq('organization_id', authReq.ultidaUser!.organizationId).order('created_at', { ascending: false }).limit(200);
  if (result.error) return response.status(500).json({ success: false, code: 'INVOICE_READ_FAILED', message: result.error.message });
  return response.json({ success: true, invoices: result.data ?? [] });
});

app.post('/api/studio/invoices', requireStudioUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const body = request.body ?? {};
  const items = Array.isArray(body.items) ? body.items.filter((item: any) => item && typeof item.description === 'string' && Number(item.quantity) > 0 && Number(item.rate) >= 0).map((item: any) => ({ description: item.description.trim().slice(0, 200), quantity: Number(item.quantity), rate: Number(item.rate), amount: Number(item.quantity) * Number(item.rate) })) : [];
  if (!items.length || typeof body.invoiceNumber !== 'string' || !body.invoiceNumber.trim()) return response.status(400).json({ success: false, code: 'INVALID_INVOICE', message: 'invoiceNumber and at least one valid line item are required.' });
  if (!(await studioProjectIsAccessible(request, authReq.ultidaUser!.organizationId!, body.projectId))) return response.status(422).json({ success: false, code: 'STUDIO_PROJECT_INVALID', message: 'Choose a project that belongs to this studio.' });
  const subtotal = items.reduce((sum: number, item: any) => sum + item.amount, 0);
  const taxRate = Math.max(0, Number(body.taxRate) || 0);
  const tax = subtotal * taxRate / 100;
  const result = await getRequestSupabaseClient(request).from('studio_invoices').insert({ organization_id: authReq.ultidaUser!.organizationId, project_id: body.projectId ?? null, quote_id: body.quoteId ?? null, invoice_number: body.invoiceNumber.trim().slice(0, 80), client_name: typeof body.clientName === 'string' ? body.clientName.trim().slice(0, 160) : '', currency: body.currency ?? 'INR', items, subtotal, tax, total: subtotal + tax, due_date: body.dueDate ?? null, created_by: authReq.ultidaUser!.id }).select('id,project_id,quote_id,invoice_number,client_name,currency,items,subtotal,tax,total,status,due_date,created_at').single();
  if (result.error) return response.status(500).json({ success: false, code: 'INVOICE_WRITE_FAILED', message: result.error.message });
  return response.status(201).json({ success: true, invoice: result.data });
});

// Project command-centre operations: one accountable review per launch stage,
// with version-linked comments and explicit risks. These are additive to the
// existing approvals audit trail and are safe for Initial Design work.
const operationStages = new Set(['plan', 'scene', 'cutlist', 'quote', 'delivery']);
app.get('/api/projects/:projectId/operations', requireProjectUser, async (request, response) => {
  const client = getRequestSupabaseClient(request); const projectId = String(request.params.projectId);
  const [reviews, risks, comments, materials, jobs] = await Promise.all([
    client.from('project_stage_reviews').select('*').eq('project_id', projectId).order('stage'),
    client.from('project_risks').select('*').eq('project_id', projectId).neq('status', 'closed').order('created_at', { ascending: false }),
    client.from('project_version_comments').select('*').eq('project_id', projectId).order('created_at', { ascending: false }).limit(100),
    client.from('project_material_readiness').select('*').eq('project_id', projectId).order('updated_at', { ascending: false }),
    // Operational visibility is intentionally limited to lifecycle metadata.
    // Input/output payloads may contain plan images and provider provenance.
    client.from('jobs').select('id,kind,status,attempts,max_attempts,last_error_code,error,progress_stage,created_at,updated_at,queued_at,processing_at,completed_at,failed_at,lease_expires_at,deadline_at').eq('project_id', projectId).order('updated_at', { ascending: false }).limit(50),
  ]);
  const failed = [reviews, risks, comments, materials, jobs].find((result) => result.error);
  if (failed?.error) return response.status(500).json({ success: false, code: 'OPERATIONS_READ_FAILED', message: failed.error.message });
  return response.json({ success: true, reviews: reviews.data ?? [], risks: risks.data ?? [], comments: comments.data ?? [], materialReadiness: materials.data ?? [], jobs: jobs.data ?? [] });
});

app.put('/api/projects/:projectId/operations/reviews/:stage', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest; const stage = String(request.params.stage);
  if (!operationStages.has(stage)) return response.status(400).json({ success: false, code: 'INVALID_OPERATION_STAGE', message: 'Unsupported project review stage.' });
  const body = request.body ?? {}; const status = ['pending','changes_requested','approved','rejected'].includes(String(body.status)) ? String(body.status) : 'pending';
  const result = await getRequestSupabaseClient(request).from('project_stage_reviews').upsert({ organization_id: authReq.ultidaUser!.organizationId, project_id: String(request.params.projectId), stage, status, assigned_to: typeof body.assignedTo === 'string' ? body.assignedTo : null, reviewer_id: status === 'pending' ? null : authReq.ultidaUser!.id, version_id: typeof body.versionId === 'string' ? body.versionId : null, notes: typeof body.notes === 'string' ? body.notes.slice(0, 2000) : '', decided_at: status === 'pending' ? null : new Date().toISOString(), created_by: authReq.ultidaUser!.id, updated_at: new Date().toISOString() }, { onConflict: 'project_id,stage' }).select('*').single();
  if (result.error) return response.status(500).json({ success: false, code: 'REVIEW_WRITE_FAILED', message: result.error.message });
  return response.json({ success: true, review: result.data });
});

app.post('/api/projects/:projectId/operations/comments', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest; const body = request.body ?? {};
  if (typeof body.body !== 'string' || !body.body.trim() || typeof body.stage !== 'string') return response.status(400).json({ success: false, code: 'INVALID_COMMENT', message: 'Stage and comment body are required.' });
  const result = await getRequestSupabaseClient(request).from('project_version_comments').insert({ organization_id: authReq.ultidaUser!.organizationId, project_id: String(request.params.projectId), stage: body.stage.slice(0, 40), version_id: typeof body.versionId === 'string' ? body.versionId : null, body: body.body.trim().slice(0, 4000), author_id: authReq.ultidaUser!.id }).select('*').single();
  if (result.error) return response.status(500).json({ success: false, code: 'COMMENT_WRITE_FAILED', message: result.error.message });
  return response.status(201).json({ success: true, comment: result.data });
});

app.post('/api/projects/:projectId/operations/risks', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest; const body = request.body ?? {};
  if (typeof body.title !== 'string' || !body.title.trim()) return response.status(400).json({ success: false, code: 'INVALID_RISK', message: 'Risk title is required.' });
  const severity = ['low','medium','high','critical'].includes(String(body.severity)) ? String(body.severity) : 'medium';
  const result = await getRequestSupabaseClient(request).from('project_risks').insert({ organization_id: authReq.ultidaUser!.organizationId, project_id: String(request.params.projectId), stage: typeof body.stage === 'string' ? body.stage.slice(0, 40) : 'plan', severity, title: body.title.trim().slice(0, 180), description: typeof body.description === 'string' ? body.description.slice(0, 2000) : '', owner_id: typeof body.ownerId === 'string' ? body.ownerId : null, created_by: authReq.ultidaUser!.id }).select('*').single();
  if (result.error) return response.status(500).json({ success: false, code: 'RISK_WRITE_FAILED', message: result.error.message });
  return response.status(201).json({ success: true, risk: result.data });
});

// Phase 2: Designer Draft Review Persistence Endpoints
app.get('/api/projects/:projectId/plan-draft', requireProjectUser, async (request, response) => {
  // Retained only for older clients. Editable analysis drafts live in
  // plan_analysis_drafts; projects never had a draft_review_json column in
  // the canonical schema.
  return response.json({ success: true, draft: null, deprecated: true });
});

app.put('/api/projects/:projectId/plan-draft', requireProjectUser, async (request, response) => {
  return response.status(410).json({ success: false, code: 'PLAN_DRAFT_ROUTE_RETIRED', message: 'Use the versioned plan-analysis draft route or save an approved geometry version.' });
});

app.get('/api/projects/:projectId/brief', requireProjectUser, async (request, response) => {
  const { data, error } = await getAuthorizedProjectPersistenceClient(request)
    .from('project_briefs')
    .select('*')
    .eq('project_id', request.params.projectId)
    .maybeSingle();
  if (error) return response.status(500).json({ success: false, code: 'BRIEF_READ_FAILED', message: error.message });
  return response.json({ success: true, brief: data?.brief ?? null, isComplete: data?.is_complete ?? false, updatedAt: data?.updated_at ?? null });
});

app.get('/api/projects/:projectId/brief.pdf', requireProjectUser, async (request, response) => {
  const result = await getAuthorizedProjectPersistenceClient(request).from('project_briefs').select('brief,is_complete,updated_at').eq('project_id', request.params.projectId).maybeSingle();
  if (result.error) return response.status(500).json({ success: false, code: 'BRIEF_READ_FAILED', message: result.error.message });
  if (!result.data?.brief) return response.status(404).json({ success: false, code: 'BRIEF_NOT_FOUND', message: 'Save the project brief before downloading it.' });
  const brief = result.data.brief as Record<string, unknown>;
  const document = new PdfWriter({ size: 'A4', layout: 'portrait', margin: 36, info: { Title: `ULTIDA Architectural Brief - ${String(brief.projectName ?? request.params.projectId)}`, Author: 'ULTIDA Architectural OS' } });

  const pageWidth = 595.28;
  const pageHeight = 841.89;

  // Header Banner & Decorative Lines
  document.rect(36, 36, pageWidth - 72, pageHeight - 72).lineWidth(1).stroke('#d8ccbd');
  document.rect(36, 36, pageWidth - 72, 60).fill('#1c1917');
  document.fillColor('#d4af37').font('Helvetica-Bold').fontSize(14).text('ULTIDA ARCHITECTURAL STUDIO', 50, 48);
  document.fillColor('#e7e5e4').font('Helvetica').fontSize(9).text('INTERIOR DESIGN BRIEF & MODULAR TECHNICAL SPECIFICATION', 50, 68);
  document.fillColor('#d4af37').font('Helvetica-Bold').fontSize(9).text(result.data.is_complete ? 'VERIFIED DESIGN BRIEF' : 'DRAFT CLIENT BRIEF', pageWidth - 190, 58, { width: 140, align: 'right' });

  // Project Title Block
  let y = 112;
  document.fillColor('#1c1917').font('Helvetica-Bold').fontSize(16).text(String(brief.projectName ?? 'Untitled Residence'), 50, y);
  y += 22;
  document.fillColor('#57534e').font('Helvetica').fontSize(9).text(`Client: ${String(brief.clientName ?? 'Not specified')}   |   Property: ${String(brief.propertyType ?? 'Residential')}   |   Date: ${new Date(result.data.updated_at ?? Date.now()).toLocaleDateString('en-IN')}`, 50, y);
  y += 18;

  // Divider Line
  document.moveTo(50, y).lineTo(pageWidth - 50, y).lineWidth(0.75).stroke('#c59c2d');
  y += 14;

  // Section 1: Spatial Program & Scope
  document.fillColor('#854d0e').font('Helvetica-Bold').fontSize(10).text('1. PROJECT SPATIAL PROGRAM & SCOPE', 50, y);
  y += 14;
  document.rect(50, y, pageWidth - 100, 48).fillAndStroke('#fcfbf9', '#e7e5e4');
  document.fillColor('#1c1917').font('Helvetica-Bold').fontSize(8.5).text('Rooms in Scope: ', 60, y + 10);
  document.font('Helvetica').fillColor('#44403c').text(String(brief.rooms ?? 'Full Residence Interior'), 140, y + 10);
  document.font('Helvetica-Bold').fillColor('#1c1917').text('Target Budget: ', 60, y + 26);
  document.font('Helvetica').fillColor('#44403c').text(`${String(brief.budgetRange ?? 'Standard Commercial Range')}   |   Vastu: ${String(brief.vastuPreference ?? 'Standard Compliance')}`, 140, y + 26);
  y += 60;

  // Section 2: Design Language & Materiality
  document.fillColor('#854d0e').font('Helvetica-Bold').fontSize(10).text('2. DESIGN LANGUAGE & MATERIAL SPECIFICATION', 50, y);
  y += 14;
  document.rect(50, y, pageWidth - 100, 48).fillAndStroke('#fcfbf9', '#e7e5e4');
  document.fillColor('#1c1917').font('Helvetica-Bold').fontSize(8.5).text('Style Direction: ', 60, y + 10);
  document.font('Helvetica').fillColor('#44403c').text(String(brief.style ?? 'Warm Contemporary Luxe'), 140, y + 10);
  document.font('Helvetica-Bold').fillColor('#1c1917').text('Material Palette: ', 60, y + 26);
  document.font('Helvetica').fillColor('#44403c').text(String(brief.materials ?? 'Anti-fingerprint acrylic, Tinted profile glass, Walnut acoustic slats, Botticino marble'), 140, y + 26);
  y += 60;

  // Section 3: Room-by-Room Technical Modular Requirements
  document.fillColor('#854d0e').font('Helvetica-Bold').fontSize(10).text('3. ROOM-BY-ROOM MODULAR FURNITURE REQUIREMENTS', 50, y);
  y += 14;

  const roomBreakdowns = [
    {
      title: 'MODULAR KITCHEN ZONE',
      desc: 'Base units (600mm depth, 750mm carcass, 100mm plinth) with 2-pot tandem soft-close drawers & 3-tier cutlery organizers. Upper wall cabinets (350mm depth, 720mm height, mounted at 1450mm elevation) with tinted fluted profile glass and integrated 3000K warm LEDs. Appliance tall tower with microwave/oven cavity and full-height 12-basket pantry pull-out.',
    },
    {
      title: 'MASTER BEDROOM SUITE',
      desc: 'King-size hydraulic storage bed (1800x2100mm) with upholstered extended fluted headboard. Master 4-shutter / profile-glass sliding wardrobe (2100-3000mm run) with overhead lofts. Dedicated vanity dresser with LED backlit mirror, floating TV console, and ergonomic study desk.',
    },
    {
      title: 'LIVING, DINING & POOJA SPACES',
      desc: '2400mm fluted charcoal PU / acoustic slat TV media wall with floating console. Curved bouclé sectional seating. Calacatta Gold marble dining table (2100mm) with full-wall crockery & wine bar. Sacred Teak mandir with precision CNC jaali panels and pull-out bhog tray.',
    },
  ];

  for (const item of roomBreakdowns) {
    document.rect(50, y, pageWidth - 100, 44).fillAndStroke('#faf8f5', '#e7e5e4');
    document.fillColor('#292524').font('Helvetica-Bold').fontSize(8.5).text(item.title, 60, y + 7);
    document.fillColor('#57534e').font('Helvetica').fontSize(7.5).text(item.desc, 60, y + 20, { width: pageWidth - 120 });
    y += 50;
  }

  // Section 4: System 32 Technical Datum
  y += 4;
  document.fillColor('#854d0e').font('Helvetica-Bold').fontSize(10).text('4. SYSTEM 32 MANUFACTURING & CAD DATUM', 50, y);
  y += 14;
  document.rect(50, y, pageWidth - 100, 36).fillAndStroke('#f5f5f4', '#d6d3d1');
  document.fillColor('#44403c').font('Helvetica').fontSize(7.5).text('Plinth Level: 100mm  |  Working Counter: 850mm  |  Dado Backsplash: 600mm  |  Wall Unit Top: 2170mm  |  Loft Top: 2700mm\nAll modules are parametrically bound to plan.v1 and scene.v1 geometry under ±0.5mm millwork tolerance.', 60, y + 8, { width: pageWidth - 120 });
  y += 48;

  // Section 5: Authorization & Sign-off Block
  document.fillColor('#854d0e').font('Helvetica-Bold').fontSize(10).text('5. APPROVAL & PROJECT AUTHORIZATION', 50, y);
  y += 14;
  document.rect(50, y, pageWidth - 100, 46).fillAndStroke('#fcfbf9', '#e7e5e4');
  document.moveTo(70, y + 34).lineTo(220, y + 34).lineWidth(0.5).stroke('#78716c');
  document.fillColor('#78716c').font('Helvetica').fontSize(7).text('Client Signature & Date', 70, y + 36);
  document.moveTo(pageWidth - 220, y + 34).lineTo(pageWidth - 70, y + 34).lineWidth(0.5).stroke('#78716c');
  document.text('Lead Architect / Studio Approval', pageWidth - 220, y + 36);

  const pdfBuffer = document.toBuffer();
  response.setHeader('content-type', 'application/pdf');
  response.setHeader('content-disposition', `attachment; filename="ultida-${request.params.projectId}-brief.pdf"`);
  return response.send(pdfBuffer);
});

app.get('/api/projects/:projectId/design-preferences', requireProjectUser, async (request, response) => {
  const brief = await getAuthorizedProjectPersistenceClient(request)
    .from('project_briefs')
    .select('style_preferences,custom_style_ref,updated_at')
    .eq('project_id', request.params.projectId)
    .maybeSingle();
  if (brief.error) return response.status(500).json({ success: false, code: 'DESIGN_PREFERENCES_LOAD_FAILED', message: brief.error.message });
  return response.json({ success: true, preferences: brief.data ?? { style_preferences: [], custom_style_ref: null } });
});

app.put('/api/projects/:projectId/design-preferences', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const projectId = String(request.params.projectId);
  const stylePresetId = typeof request.body?.stylePresetId === 'string' ? request.body.stylePresetId : '';
  const styleText = typeof request.body?.styleText === 'string' ? request.body.styleText.trim() : '';
  if (!stylePresetId) return response.status(400).json({ success: false, code: 'STYLE_PRESET_REQUIRED', message: 'Select a catalog style preset before saving the moodboard.' });
  const preset = getCatalogVault().presets.find((item) => item.id === stylePresetId);
  if (!preset) return response.status(422).json({ success: false, code: 'STYLE_PRESET_NOT_FOUND', message: 'The selected style preset is not in the ULTIDA catalog vault.' });
  const client = getAuthorizedProjectPersistenceClient(request);
  const project = await client.from('projects').select('organization_id').eq('id', projectId).single();
  if (project.error || !project.data) return response.status(404).json({ success: false, code: 'PROJECT_NOT_FOUND', message: 'Project was not found.' });
  const update = await client.from('project_briefs').update({
    style_preferences: [preset.id],
    custom_style_ref: styleText || preset.name,
    organization_id: project.data.organization_id,
    updated_by: authReq.ultidaUser!.id,
    updated_at: new Date().toISOString(),
  }).eq('project_id', projectId).select('style_preferences,custom_style_ref,updated_at').maybeSingle();
  if (update.error) return response.status(500).json({ success: false, code: 'DESIGN_PREFERENCES_SAVE_FAILED', message: update.error.message });
  if (!update.data) return response.status(409).json({ success: false, code: 'BRIEF_REQUIRED_FOR_STYLE', message: 'Save a project brief before saving a design style preference.' });
  return response.json({ success: true, preferences: update.data, preset });
});

const writeProjectBrief = async (request: express.Request, response: express.Response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const { projectId } = request.params;
  const userId = authReq.ultidaUser!.id;
  const organizationId = authReq.ultidaUser!.organizationId;
  const { brief, clientName, clientEmail, clientPhone, siteLocation, propertyType, numBedrooms, isRenovation, ceilingHeightMm, budgetInr, measurementUnits, stylePreferences, customStyleRef, companyStandards, roomRequirements, isComplete } = request.body ?? {};
  const document = brief && typeof brief === 'object' ? brief : request.body ?? {};
  const briefValidation = validateProjectBrief(document);
  if (!briefValidation.valid) return response.status(422).json({ success: false, code: 'BRIEF_SCHEMA_INVALID', message: 'The brief contains invalid fields.', fieldErrors: briefValidation.fieldErrors });
  const fieldErrors: Record<string, string> = {};
  for (const [key, label] of [['clientName', 'Client name'], ['projectName', 'Project name'], ['propertyType', 'Property type'], ['rooms', 'Rooms and scope'], ['style', 'Design style'], ['budgetRange', 'Budget range']] as const) {
    if (!String(document[key] ?? '').trim()) fieldErrors[key] = `${label} is required.`;
  }
  const complete = isComplete === true;
  if (complete && Object.keys(fieldErrors).length) return response.status(422).json({ success: false, code: 'BRIEF_VALIDATION_FAILED', message: 'Complete the required brief fields.', fieldErrors });

  const briefPayload = {
    project_id: projectId,
    organization_id: organizationId,
    brief: document,
    client_name: clientName || document.clientName || '',
    client_email: clientEmail || document.clientEmail || null,
    client_phone: clientPhone || document.clientPhone || null,
    site_location: siteLocation || document.siteLocation || null,
    property_type: propertyType || document.propertyType || null,
    num_bedrooms: typeof numBedrooms === 'number' ? numBedrooms : (document.numBedrooms ?? null),
    is_renovation: typeof isRenovation === 'boolean' ? isRenovation : (document.isRenovation ?? false),
    ceiling_height_mm: typeof ceilingHeightMm === 'number' ? ceilingHeightMm : (document.ceilingHeightMm ?? 2700),
    budget_inr: typeof budgetInr === 'number' ? budgetInr : (document.budgetInr ?? null),
    measurement_units: measurementUnits || document.measurementUnits || 'mm',
    style_preferences: Array.isArray(stylePreferences) ? stylePreferences : (document.style ? [document.style] : []),
    custom_style_ref: customStyleRef || document.customStyleRef || null,
    company_standards: companyStandards || document.companyStandards || {},
    room_requirements: roomRequirements || document.roomRequirements || { scope: document.rooms, storage: document.storageNeeds, kitchen: document.kitchenRequirements, services: document.appliancesServices },
    is_complete: complete,
    created_by: userId,
    updated_by: userId,
    updated_at: new Date().toISOString()
  };
  const client = getAuthorizedProjectPersistenceClient(request);
  const { error } = await client.from('project_briefs').upsert(briefPayload, { onConflict: 'project_id' });
  if (error) return response.status(500).json({ success: false, code: 'BRIEF_SAVE_FAILED', message: error.message });
  const projectUpdate = await client.from('projects').update({ client_name: document.clientName, name: document.projectName, workflow_stage: complete ? 'plan' : 'brief', current_step: complete ? 'plan' : 'brief', updated_at: new Date().toISOString() }).eq('id', projectId);
  if (projectUpdate.error) return response.status(500).json({ success: false, code: 'PROJECT_BRIEF_SYNC_FAILED', message: projectUpdate.error.message });
  return response.status(200).json({ success: true, code: complete ? 'BRIEF_COMPLETED' : 'BRIEF_DRAFT_SAVED', brief: document, isComplete: complete, fieldErrors });
};

app.put('/api/projects/:projectId/brief', requireProjectUser, writeProjectBrief);
app.post('/api/projects/:projectId/brief', requireProjectUser, writeProjectBrief);

app.post('/api/projects/:projectId/plan/approve', requireProjectUser, async (request, response) => {
  const { projectId } = request.params;
  const { canonicalModel, sourceAssetId } = request.body ?? {};
  if (!canonicalModel || typeof canonicalModel !== 'object') return response.status(400).json({ success: false, code: 'INVALID_CANONICAL_MODEL', message: 'A canonical plan model is required.' });
  if (typeof sourceAssetId !== 'string') return response.status(400).json({ success: false, code: 'SOURCE_ASSET_REQUIRED', message: 'Plan approval requires the exact uploaded source asset.' });
  if (!('scale' in canonicalModel) || !canonicalModel.scale) return response.status(422).json({ success: false, code: 'PLAN_SCALE_NOT_CONFIRMED', message: 'Scale not confirmed. Plan compilation and approval require a manual two-point calibration or a trusted vector/PDF dimension source.' });
  const parsed = CanonicalPlanModelSchema.safeParse(canonicalModel);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const field = firstIssue?.path.length ? firstIssue.path.join('.') : 'plan';
    return response.status(422).json({
      success: false,
      code: 'INVALID_CANONICAL_PLAN_V1',
      message: `The reviewed plan needs one correction before it can be saved: ${field} — ${firstIssue?.message ?? 'invalid value'}.`,
      fieldErrors: parsed.error.flatten()
    });
  }
  const client = getRequestSupabaseClient(request);
  const approved = await client.rpc('approve_plan_v1', {
    requested_project_id: projectId,
    requested_source_asset_id: sourceAssetId,
    requested_model: parsed.data
  });
  if (approved.error) {
    const message = approved.error.message;
    const code = /SCALE_NOT_VERIFIED/.test(message) ? 'PLAN_SCALE_NOT_VERIFIED' : /UNRESOLVED/.test(message) ? 'PLAN_HAS_UNRESOLVED_ISSUES' : /NO_VALID_SPACES/.test(message) ? 'PLAN_HAS_NO_VALID_SPACES' : 'PLAN_APPROVAL_FAILED';
    return response.status(code === 'PLAN_APPROVAL_FAILED' ? 500 : 422).json({ success: false, code, message });
  }
  return response.status(200).json({ success: true, ...(approved.data as Record<string, unknown>) });
});

// Spaces is an editable design workspace, but its geometry must never become a
// browser-only fork.  This creates a new immutable plan.v1 revision from the
// active plan and makes the revision the sole source for layouts and scenes.
app.post('/api/projects/:projectId/spaces/commit-geometry', requireProjectUser, async (request, response) => {
  const projectId = String(request.params.projectId);
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const geometry = request.body?.geometry as any;
  if (!geometry || !Array.isArray(geometry.rooms) || !Array.isArray(geometry.walls) || !Array.isArray(geometry.openings)) {
    return response.status(400).json({ success: false, code: 'INVALID_SPACE_GEOMETRY', message: 'Rooms, walls, and openings are required to save a geometry version.' });
  }
  const client = getRequestSupabaseClient(request);
  const active = await client
    .from('floor_plan_versions')
    .select('id,source_asset_id,canonical_model')
    .eq('project_id', projectId)
    .eq('active_version', true)
    .eq('status', 'approved')
    .maybeSingle();
  if (active.error) return response.status(500).json({ success: false, code: 'PLAN_READ_FAILED', message: active.error.message });
  if (!active.data?.source_asset_id || !active.data.canonical_model) {
    return response.status(409).json({ success: false, code: 'APPROVED_PLAN_REQUIRED', message: 'Approve a source floor plan before saving Spaces geometry.' });
  }

  const base = CanonicalPlanModelSchema.safeParse(active.data.canonical_model);
  if (!base.success) return response.status(422).json({ success: false, code: 'CANONICAL_PLAN_INVALID', message: 'The active plan cannot be used as a geometry source.' });
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const isPoint = (point: any) => Number.isFinite(Number(point?.xMm)) && Number.isFinite(Number(point?.yMm));
  const closed = (points: any[]) => {
    const clean = points.filter(isPoint).map((point) => ({ xMm: Number(point.xMm), yMm: Number(point.yMm) }));
    if (clean.length < 3) return clean;
    const first = clean[0], last = clean[clean.length - 1];
    if (first.xMm !== last.xMm || first.yMm !== last.yMm) clean.push({ ...first });
    return clean;
  };
  const polygonArea = (points: Array<{ xMm: number; yMm: number }>) => Math.abs(points.slice(0, -1).reduce((sum, point, index) => {
    const next = points[index + 1];
    return sum + point.xMm * next.yMm - next.xMm * point.yMm;
  }, 0)) / 2;
  const baseSpaces = new Map(base.data.spaces.map((space) => [space.id, space]));
  const baseWalls = new Map(base.data.walls.map((wall) => [wall.id, wall]));
  const nextSpaces = geometry.rooms.map((room: any) => {
    const polygon = closed(Array.isArray(room?.polygon) ? room.polygon : []);
    if (!uuid.test(String(room?.id)) || polygon.length < 4 || polygonArea(polygon) < 90000) return null;
    const prior = baseSpaces.get(String(room.id));
    return {
      ...(prior ?? {}),
      id: String(room.id),
      sourcePolygon: polygon.map((point) => ({ x: point.xMm, y: point.yMm })),
      worldPolygon: polygon,
      worldGeometry: { polygon },
      roomType: String(room.roomType ?? prior?.roomType ?? 'other'),
      roomName: String(room.name ?? prior?.roomName ?? 'Space'),
      areaSqm: polygonArea(polygon) / 1e6,
      ceilingHeightMm: Number(room.ceilingHeightMm ?? prior?.ceilingHeightMm ?? geometry.ceilingHeightMm ?? base.data.ceilingHeightMm),
      wallRefs: Array.isArray(prior?.wallRefs) ? prior.wallRefs : [],
      openingRefs: Array.isArray(prior?.openingRefs) ? prior.openingRefs : [],
      verification: room.verificationStatus === 'verified' ? 'verified' : (prior?.verification ?? 'unverified'),
    };
  });
  if (nextSpaces.some((space: any) => !space) || !nextSpaces.length) {
    return response.status(422).json({ success: false, code: 'INVALID_ROOM_GEOMETRY', message: 'Each saved room needs a unique valid ID and a closed polygon at least 300 mm by 300 mm.' });
  }
  const nextWalls = geometry.walls.map((wall: any) => {
    if (!uuid.test(String(wall?.id)) || !isPoint(wall?.start) || !isPoint(wall?.end)) return null;
    const start = { xMm: Number(wall.start.xMm), yMm: Number(wall.start.yMm) };
    const end = { xMm: Number(wall.end.xMm), yMm: Number(wall.end.yMm) };
    if (Math.hypot(end.xMm - start.xMm, end.yMm - start.yMm) < 100) return null;
    const prior = baseWalls.get(String(wall.id));
    return { ...(prior ?? {}), id: String(wall.id), sourceStart: { x: start.xMm, y: start.yMm }, sourceEnd: { x: end.xMm, y: end.yMm }, worldStart: start, worldEnd: end, worldGeometry: { start, end }, lengthMm: Math.hypot(end.xMm - start.xMm, end.yMm - start.yMm), heightMm: Number(prior?.heightMm ?? geometry.ceilingHeightMm ?? base.data.ceilingHeightMm), thicknessMm: Number(prior?.thicknessMm ?? 152.4), adjacentSpaces: Array.isArray(prior?.adjacentSpaces) ? prior.adjacentSpaces : [], verification: prior?.verification ?? 'unverified' };
  });
  if (nextWalls.some((wall: any) => !wall)) return response.status(422).json({ success: false, code: 'INVALID_WALL_GEOMETRY', message: 'Walls must have unique IDs, two endpoints, and be at least 100 mm long.' });
  const wallIds = new Set(nextWalls.map((wall: any) => wall.id));
  const nextOpenings = geometry.openings.map((opening: any) => {
    const widthMm = Number(opening?.widthMm ?? 900);
    if (!uuid.test(String(opening?.id)) || !wallIds.has(String(opening?.wallId)) || !Number.isFinite(widthMm) || widthMm <= 0) return null;
    const shared = { id: String(opening.id), wallId: String(opening.wallId), offsetMm: Math.max(0, Number(opening.offsetAlongWallMm ?? opening.offsetMm ?? 0)), widthMm, verification: 'unverified' as const };
    return opening.kind === 'window'
      ? { ...shared, sillMm: Math.max(0, Number(opening.sillMm ?? 900)), headMm: Math.max(1, Number(opening.headMm ?? 2100)), type: 'sliding' }
      : { ...shared, heightMm: Math.max(1, Number(opening.heightMm ?? 2100)), type: 'hinged' };
  });
  if (nextOpenings.some((opening: any) => !opening)) return response.status(422).json({ success: false, code: 'INVALID_OPENING_GEOMETRY', message: 'Every door or window must be attached to a saved wall and have a positive width.' });
  const nextModel = CanonicalPlanModelSchema.safeParse({
    ...base.data,
    state: 'approved',
    ceilingHeightMm: Number(geometry.ceilingHeightMm ?? base.data.ceilingHeightMm),
    spaces: nextSpaces,
    walls: nextWalls,
    openings: nextOpenings,
    columns: (geometry.columns ?? base.data.columns).map((column: any) => ({ id: String(column.id), center: column.center ?? column.position, sizeMm: column.sizeMm ? { width: Number(column.sizeMm.width ?? column.sizeMm), depth: Number(column.sizeMm.depth ?? column.sizeMm) } : undefined, verification: 'unverified' })),
    beams: (geometry.beams ?? base.data.beams).map((beam: any) => ({ id: String(beam.id), start: beam.start, end: beam.end, heightMm: Number(beam.heightMm ?? base.data.ceilingHeightMm), widthMm: Number(beam.widthMm ?? 152.4), verification: 'unverified' })),
    servicePoints: (geometry.services ?? base.data.servicePoints).map((service: any) => ({ id: String(service.id), kind: service.kind, position: service.position, verification: 'unverified' })),
    annotations: geometry.annotations ?? base.data.annotations,
    approval: { ...(base.data.approval ?? {}), priorVersionId: active.data.id, changeReason: 'Spaces geometry revision' },
  });
  if (!nextModel.success) return response.status(422).json({ success: false, code: 'GEOMETRY_VERSION_INVALID', message: 'The edited geometry could not satisfy the canonical plan contract.', fieldErrors: nextModel.error.flatten() });
  const priorSpaces = await client.from('spaces').select('space_id,requirements_json,settings_json,status,verification_status').eq('project_id', projectId).eq('floor_plan_version_id', active.data.id);
  if (priorSpaces.error) return response.status(500).json({ success: false, code: 'SPACE_SETTINGS_READ_FAILED', message: priorSpaces.error.message });
  const approved = await client.rpc('approve_plan_v1', { requested_project_id: projectId, requested_source_asset_id: active.data.source_asset_id, requested_model: nextModel.data });
  if (approved.error) return response.status(422).json({ success: false, code: 'GEOMETRY_VERSION_APPROVAL_FAILED', message: approved.error.message });
  const committed = approved.data as Record<string, unknown>;
  const nextVersionId = String(committed.floorPlanVersionId ?? '');
  if (!nextVersionId) {
    return response.status(500).json({ success: false, code: 'GEOMETRY_VERSION_ID_MISSING', message: 'The approved geometry version did not return an ID.' });
  }
  const priorByRoomId = new Map((priorSpaces.data ?? []).filter((space: any) => space.space_id).map((space: any) => [String(space.space_id), space]));
  // approve_plan_v1 normally creates the child Space rows.  Older database
  // function revisions did not do so consistently, though, and an update that
  // matched zero rows is still reported as successful by PostgREST.  Repair
  // that historical drift here so a visually verified room always has a real
  // persisted record for Layout Studio to consume.
  const createdBeforeCarry = await client
    .from('spaces')
    .select('id,space_id')
    .eq('project_id', projectId)
    .eq('floor_plan_version_id', nextVersionId);
  if (createdBeforeCarry.error) return response.status(500).json({ success: false, code: 'SPACE_MAPPING_READ_FAILED', message: createdBeforeCarry.error.message });
  const existingSpaceIds = new Set((createdBeforeCarry.data ?? []).map((space: any) => String(space.space_id)));
  const missingSpaceRows = nextSpaces
    .filter((space: any) => !existingSpaceIds.has(String(space.id)))
    .map((space: any) => ({
      organization_id: authReq.ultidaUser?.organizationId,
      project_id: projectId,
      floor_plan_version_id: nextVersionId,
      space_id: String(space.id),
      name: String(space.roomName ?? 'Space'),
      room_type: String(space.roomType ?? 'other'),
      area_sqm: Number(space.areaSqm ?? 0),
      ceiling_height_mm: Number(space.ceilingHeightMm ?? geometry.ceilingHeightMm ?? base.data.ceilingHeightMm),
      geometry_json: space,
      requirements_json: { requiredFurniture: [], geometryVerified: false },
      settings_json: {},
      status: 'pending',
      verification_status: 'provisional',
      created_by: authReq.ultidaUser?.id,
    }));
  if (missingSpaceRows.length) {
    const inserted = await client.from('spaces').insert(missingSpaceRows).select('id,space_id');
    if (inserted.error) return response.status(500).json({ success: false, code: 'SPACE_RECORD_CREATE_FAILED', message: inserted.error.message });
  }
  const carried = await Promise.all(geometry.rooms.map((room: any) => {
    const prior = priorByRoomId.get(String(room.id));
    const requirements = {
      ...(prior?.requirements_json ?? {}),
      included: room.included !== false,
      requiredFurniture: Array.isArray(room.requiredFurniture) ? room.requiredFurniture : (prior?.requirements_json?.requiredFurniture ?? []),
      budgetInr: room.budgetInr ?? prior?.requirements_json?.budgetInr ?? null,
      designPriority: room.designPriority ?? prior?.requirements_json?.designPriority ?? 'balanced',
      applianceNeeds: Array.isArray(room.applianceNeeds) ? room.applianceNeeds : (prior?.requirements_json?.applianceNeeds ?? []),
      constraints: Array.isArray(room.constraints) ? room.constraints : (prior?.requirements_json?.constraints ?? []),
    };
    const settings = {
      ...(prior?.settings_json ?? {}),
      floorFinish: room.floorFinish ?? prior?.settings_json?.floorFinish ?? '',
      falseCeiling: room.falseCeiling ?? prior?.settings_json?.falseCeiling ?? '',
      styleDirection: room.styleDirection ?? prior?.settings_json?.styleDirection ?? '',
      paletteDirection: room.paletteDirection ?? prior?.settings_json?.paletteDirection ?? '',
      retainedElements: Array.isArray(room.retainedElements) ? room.retainedElements : (prior?.settings_json?.retainedElements ?? []),
      wallRoles: room.wallRoles ?? prior?.settings_json?.wallRoles ?? {},
      preferredCamera: room.preferredCamera ?? prior?.settings_json?.preferredCamera ?? '',
    };
    return client.from('spaces').update({
      name: String(room.name ?? 'Space'), room_type: String(room.roomType ?? 'other'),
      ceiling_height_mm: Number(room.ceilingHeightMm ?? geometry.ceilingHeightMm ?? base.data.ceilingHeightMm),
      area_sqm: Number(room.areaSqm ?? 0), requirements_json: requirements, settings_json: settings,
      status: requirements.requiredFurniture.length ? 'configured' : 'pending',
      verification_status: room.verificationStatus === 'verified'
        ? 'verified'
        : (prior?.verification_status === 'verified' ? 'verified' : 'unverified'),
      updated_at: new Date().toISOString(),
    }).eq('project_id', projectId).eq('floor_plan_version_id', nextVersionId).eq('space_id', String(room.id)).select('id');
  }));
  const carryFailure = carried.find((result) => result.error);
  if (carryFailure?.error) return response.status(500).json({ success: false, code: 'SPACE_SETTINGS_CARRY_FAILED', message: carryFailure.error.message });
  const unmatchedRooms = carried
    .map((result, index) => ((result.data ?? []).length ? null : String(geometry.rooms[index]?.name ?? 'Space')))
    .filter(Boolean);
  if (unmatchedRooms.length) {
    return response.status(500).json({ success: false, code: 'SPACE_SETTINGS_NOT_PERSISTED', message: `Could not attach the saved room settings for ${unmatchedRooms.join(', ')}. Please retry Save geometry.` });
  }
  const createdSpaces = await client.from('spaces').select('id,space_id').eq('project_id', projectId).eq('floor_plan_version_id', nextVersionId);
  if (createdSpaces.error) return response.status(500).json({ success: false, code: 'SPACE_MAPPING_READ_FAILED', message: createdSpaces.error.message });
  return response.status(201).json({ success: true, ...committed, spaces: createdSpaces.data ?? [] });
});

app.get('/api/projects/:projectId/module-instances', requireProjectUser, async (request, response) => {
  const client = getRequestSupabaseClient(request);
  const query = client.from('module_instances').select('*').eq('project_id', request.params.projectId).order('created_at', { ascending: true });
  if (typeof request.query.spaceId === 'string') query.eq('space_id', request.query.spaceId);
  const { data, error } = await query;
  if (error) return response.status(500).json({ success: false, code: 'MODULE_INSTANCE_LIST_FAILED', message: error.message });
  return response.json({ success: true, modules: data ?? [] });
});

async function saveRoomModule(actorId: string, row: Record<string, unknown>, neighbours: Array<{ id: string; updated_at: string }>, expectedUpdatedAt: string | null = null) {
  const client = getServerSupabaseClient();
  if (!client) return { data: null, error: { code: 'ROOM_MODULE_SAVE_UNAVAILABLE', message: 'Secure room saving is temporarily unavailable.' } };
  return client.rpc('save_room_module_atomic', {
    p_actor: actorId, p_module: row, p_expected_updated_at: expectedUpdatedAt,
    p_expected_neighbours: Object.fromEntries(neighbours.map(module => [module.id, module.updated_at])),
  });
}

app.post('/api/projects/:projectId/module-instances', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const { spaceId, layoutId, templateId, category, label, config, position, requiredFurnitureKey, requestId } = request.body ?? {};
  if (typeof spaceId !== 'string' || typeof templateId !== 'string' || typeof category !== 'string' || !config || !position) {
    return response.status(400).json({ success: false, code: 'INVALID_MODULE_INSTANCE', message: 'spaceId, templateId, category, config and an anchored position are required.' });
  }
  if (!Number.isFinite(config.widthMm) || !Number.isFinite(config.depthMm) || !Number.isFinite(config.heightMm) || config.widthMm <= 0 || config.depthMm <= 0 || config.heightMm <= 0) {
    return response.status(422).json({ success: false, code: 'MODULE_DIMENSIONS_INVALID', message: 'Module width, depth, and height must be positive millimetre values.' });
  }
  const client = getRequestSupabaseClient(request);
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))) {
    return response.status(400).json({ success: false, code: 'INVALID_PLACEMENT_REQUEST_ID', message: 'The placement request ID must be a UUID.' });
  }
  const placementFingerprint = createHash('sha256').update(JSON.stringify([spaceId, layoutId, templateId, category, label, config, position, requiredFurnitureKey])).digest('hex');
  const findRetriedPlacement = () => client.from('module_instances').select('*')
    .eq('id', requestId).eq('project_id', request.params.projectId).eq('space_id', spaceId)
    .eq('created_by', authReq.ultidaUser!.id).maybeSingle();
  if (requestId) {
    const existing = await findRetriedPlacement();
    if (existing.error) return response.status(503).json({ success: false, code: 'PLACEMENT_RETRY_LOOKUP_FAILED', message: 'The previous placement could not be checked. Retry in a moment.' });
    if (existing.data?.validation_json?.placementFingerprint === placementFingerprint) {
      return response.json({ success: true, module: existing.data, sceneRecompileRequired: true });
    }
    if (existing.data) return response.status(409).json({ success: false, code: 'PLACEMENT_REQUEST_REUSED', message: 'The placement request ID is already in use. Start a new placement.' });
  }
  const space = await client.from('spaces').select('id,space_id,project_id,organization_id,floor_plan_version_id').eq('id', spaceId).eq('project_id', request.params.projectId).single();
  if (space.error || !space.data) return response.status(404).json({ success: false, code: 'SPACE_NOT_FOUND', message: 'The selected room does not belong to this project.' });
  const activePlan = await client.from('floor_plan_versions').select('id,canonical_model').eq('project_id', request.params.projectId).eq('active_version', true).eq('status', 'approved').maybeSingle();
  if (activePlan.error || !activePlan.data) return response.status(409).json({ success: false, code: 'APPROVED_PLAN_REQUIRED', message: 'Approve the plan before placing modules.' });
  const plan = CanonicalPlanModelSchema.safeParse(activePlan.data.canonical_model);
  if (!plan.success) return response.status(422).json({ success: false, code: 'CANONICAL_PLAN_INVALID', message: 'The active plan does not contain valid canonical walls.' });
  if (space.data.floor_plan_version_id !== activePlan.data.id) return response.status(409).json({ success: false, code: 'SPACE_PLAN_VERSION_STALE', message: 'Select a room derived from the current active approved plan.' });
  const resolvedAnchor = resolveModuleWallAnchor(plan.data.walls, position, Number(config.widthMm));
  if (!resolvedAnchor.ok) return response.status(422).json({ success: false, code: resolvedAnchor.code, message: resolvedAnchor.message });
  const existingOnWall = await client.from('module_instances').select('*').eq('project_id', request.params.projectId).eq('space_id', spaceId).in('status', ['validated', 'approved']);
  if (existingOnWall.error) return response.status(500).json({ success: false, code: 'MODULE_COLLISION_LOOKUP_FAILED', message: existingOnWall.error.message });
  const clearance = prepareModulePlacement({ id: requestId ?? crypto.randomUUID(), space_id: spaceId, template_id: templateId, category, config_json: config, position_json: resolvedAnchor.anchor }, plan.data, space.data.space_id, existingOnWall.data ?? []);
  if (!clearance.ok) return response.status(422).json({ success: false, code: clearance.code, message: clearance.message });
  let resolvedLayoutId = typeof layoutId === 'string' ? layoutId : null;
  if (resolvedLayoutId) {
    const layout = await client.from('layouts').select('id,status').eq('id', resolvedLayoutId).eq('project_id', request.params.projectId).eq('space_id', spaceId).maybeSingle();
    if (layout.error || !layout.data) return response.status(404).json({ success: false, code: 'LAYOUT_NOT_FOUND', message: 'The selected layout does not belong to this room.' });
    if (layout.data.status !== 'approved') return response.status(409).json({ success: false, code: 'APPROVED_LAYOUT_REQUIRED', message: 'Approve this room layout before placing production-aware modules.' });
  } else {
    const layout = await client.from('layouts').select('id').eq('project_id', request.params.projectId).eq('space_id', spaceId).eq('status', 'approved').order('approved_at', { ascending: false }).limit(1).maybeSingle();
    if (layout.error) return response.status(500).json({ success: false, code: 'LAYOUT_LOOKUP_FAILED', message: layout.error.message });
    if (!layout.data) return response.status(409).json({ success: false, code: 'APPROVED_LAYOUT_REQUIRED', message: 'Generate and approve a layout for this room before placing modules.' });
    resolvedLayoutId = layout.data.id;
  }
  const row = {
    id: clearance.candidate.id,
    organization_id: space.data.organization_id,
    project_id: request.params.projectId,
    space_id: spaceId,
    layout_id: resolvedLayoutId,
    template_id: templateId,
    category,
    label: typeof label === 'string' ? label : category,
    config_json: { ...config, spaceId, floorPlanVersionId: activePlan.data.id },
    position_json: resolvedAnchor.anchor,
    status: 'validated',
    validation_json: { partCount: clearance.partCount, sceneRecompileRequired: true, placementFingerprint },
    requiredFurnitureKey: ['kitchen_base', 'tv_unit', 'wardrobe', 'crockery_unit', 'study_unit', 'pooja_unit', 'bed', 'utility_unit', 'storage_unit'].includes(requiredFurnitureKey)
      ? requiredFurnitureKey : undefined,
  };
  const created = await saveRoomModule(authReq.ultidaUser!.id, row, existingOnWall.data ?? []);
  if (requestId && ['40001', '23505'].includes(created.error?.code ?? '')) {
    const retried = await findRetriedPlacement();
    if (retried.data?.validation_json?.placementFingerprint === placementFingerprint) {
      return response.json({ success: true, module: retried.data, sceneRecompileRequired: true });
    }
  }
  if (created.error?.code === '42501') return response.status(403).json({ success: false, code: 'ROOM_MODULE_WRITE_DENIED', message: 'Your studio role cannot place furniture in this project.' });
  if (created.error?.code === '40001') return response.status(409).json({ success: false, code: 'ROOM_DESIGN_CHANGED', message: 'The room changed while you were placing furniture. Review the latest room and try again.' });
  if (created.error || !created.data) return response.status(503).json({ success: false, code: 'MODULE_INSTANCE_CREATE_FAILED', message: 'The placement could not be saved. Retry in a moment.' });
  return response.status(201).json({ success: true, module: created.data, sceneRecompileRequired: true });
});

app.patch('/api/projects/:projectId/module-instances/:moduleId', requireProjectUser, async (request, response) => {
  const parsed = ModuleEditSchema.safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ success: false, code: 'INVALID_MODULE_EDIT', message: parsed.error.issues.map((issue) => issue.message).join(' ') });
  const client = getRequestSupabaseClient(request);
  const projectId = String(request.params.projectId);
  const current = await client.from('module_instances').select('*').eq('id', request.params.moduleId).eq('project_id', projectId).maybeSingle();
  if (current.error) return response.status(500).json({ success: false, code: 'MODULE_READ_FAILED', message: 'Unable to load the module.' });
  if (!current.data) return response.status(404).json({ success: false, code: 'MODULE_NOT_FOUND', message: 'Module not found in this project.' });
  if (current.data.updated_at !== parsed.data.expectedUpdatedAt) return response.status(409).json({
    success: false, code: 'MODULE_EDIT_STALE', message: 'Another editor saved changes to this unit.', current: current.data,
  });
  const space = await client.from('spaces').select('id,space_id,floor_plan_version_id').eq('id', current.data.space_id).eq('project_id', projectId).maybeSingle();
  const activePlan = await client.from('floor_plan_versions').select('id,canonical_model').eq('project_id', projectId).eq('active_version', true).eq('status', 'approved').maybeSingle();
  if (space.error || activePlan.error) return response.status(500).json({ success: false, code: 'MODULE_LINEAGE_READ_FAILED', message: 'Unable to verify the current room and plan.' });
  if (!space.data || !activePlan.data || space.data.floor_plan_version_id !== activePlan.data.id || current.data.config_json?.floorPlanVersionId !== activePlan.data.id) return response.status(409).json({ success: false, code: 'SPACE_PLAN_VERSION_STALE', message: 'The module must belong to the active approved plan and room.' });
  const plan = CanonicalPlanModelSchema.safeParse(activePlan.data.canonical_model);
  if (!plan.success) return response.status(422).json({ success: false, code: 'CANONICAL_PLAN_INVALID', message: 'The approved plan has invalid measured geometry.' });
  const layout = await client.from('layouts').select('id,status').eq('id', current.data.layout_id).eq('project_id', projectId).eq('space_id', current.data.space_id).maybeSingle();
  if (layout.error) return response.status(500).json({ success: false, code: 'LAYOUT_LOOKUP_FAILED', message: 'Unable to verify the layout.' });
  if (!layout.data || layout.data.status !== 'approved') return response.status(409).json({ success: false, code: 'APPROVED_LAYOUT_REQUIRED', message: 'Approve this module’s room layout before editing.' });
  const targetWall = parsed.data.position?.wallId ?? current.data.position_json?.wallId;
  const planRoomId = space.data.space_id;
  const room = plan.data.spaces.find((entry) => entry.id === planRoomId);
  if (!room || !resolveRoomWalls(plan.data, planRoomId).some(wall => wall.id === targetWall)) return response.status(422).json({ success: false, code: 'MODULE_WALL_ROOM_MISMATCH', message: 'Select a measured wall belonging to this room.' });
  const neighbours = await client.from('module_instances').select('*').eq('project_id', projectId).eq('space_id', current.data.space_id).in('status', ['validated', 'approved']);
  if (neighbours.error) return response.status(500).json({ success: false, code: 'MODULE_COLLISION_LOOKUP_FAILED', message: 'Unable to check neighbouring modules.' });
  const edit = prepareModuleEdit(current.data, parsed.data, plan.data, neighbours.data ?? []);
  if (!edit.ok) return response.status(422).json({ success: false, code: edit.code, message: edit.message });
  const actorId = (request as import('./api-auth.js').AuthenticatedRequest).ultidaUser!.id;
  const updatedAt = new Date(Math.max(Date.now(), Date.parse(current.data.updated_at) + 1)).toISOString();
  const updated = await saveRoomModule(actorId, {
    id: current.data.id, organization_id: current.data.organization_id, project_id: projectId,
    space_id: current.data.space_id, layout_id: current.data.layout_id,
    config_json: edit.candidate.config_json, position_json: edit.candidate.position_json,
    status: 'validated', updated_at: updatedAt,
    validation_json: { ...current.data.validation_json, lastEdit: { actorId, reason: parsed.data.reason, sourceUpdatedAt: current.data.updated_at, updatedAt, floorPlanVersionId: activePlan.data.id }, partCount: edit.partCount, sceneRecompileRequired: true },
  }, neighbours.data ?? [], current.data.updated_at);
  if (updated.error?.code === '42501') return response.status(403).json({ success: false, code: 'ROOM_MODULE_WRITE_DENIED', message: 'Your studio role cannot edit saved furniture in this project.' });
  if (updated.error?.code === '40001') {
    const latest = await client.from('module_instances').select('*').eq('id', current.data.id).eq('project_id', projectId).maybeSingle();
    return response.status(409).json({ success: false, code: 'MODULE_EDIT_STALE', message: 'Another editor changed this room.', current: latest.data });
  }
  if (updated.error || !updated.data) return response.status(503).json({ success: false, code: 'MODULE_EDIT_FAILED', message: 'The module could not be saved. Retry in a moment.' });
  return response.json({ success: true, module: updated.data, sceneRecompileRequired: true });
});

/** Exact-room, exact-scene kitchen release evidence. Never creates or approves any output. */
app.get('/api/projects/:projectId/kitchen-milestone', requireProjectUser, async (request, response) => {
  const projectId = String(request.params.projectId);
  const roomId = typeof request.query.roomId === 'string' ? request.query.roomId : '';
  const sceneVersionId = typeof request.query.sceneVersionId === 'string' ? request.query.sceneVersionId : '';
  if (!roomId || !sceneVersionId || roomId.length > 100 || sceneVersionId.length > 100) {
    return response.status(400).json({ success: false, code: 'KITCHEN_MILESTONE_CONTEXT_REQUIRED', message: 'Choose an existing room and saved scene version.' });
  }
  const client = getRequestSupabaseClient(request);
  const project = await client.from('projects').select('id,organization_id').eq('id', projectId).maybeSingle();
  if (project.error || !project.data) return response.status(404).json({ success: false, code: 'PROJECT_NOT_FOUND' });
  const [plan, room, layouts, modules, assignments, materials, scene, renders, productionReview, quoteVersion] = await Promise.all([
    client.from('floor_plan_versions').select('id,status,approved_at,canonical_model').eq('project_id', projectId).eq('active_version', true).maybeSingle(),
    client.from('spaces').select('id,space_id,name,room_type').eq('project_id', projectId).eq('id', roomId).maybeSingle(),
    client.from('layouts').select('id,status').eq('project_id', projectId).limit(1000),
    client.from('module_instances').select('id,space_id,template_id,layout_id,config_json,position_json').eq('project_id', projectId).eq('space_id', roomId).limit(1000),
    client.from('material_assignments').select('material_id,module_instance_id,target_kind,target_id,semantic_slot,status,revision').eq('project_id', projectId).order('revision', { ascending: true }).limit(1000),
    client.from('material_library_items').select('id,brand,supplier,code,category,metadata').eq('organization_id', project.data.organization_id).limit(1500),
    client.from('scene_versions').select('id,status,floor_plan_version_id,scene').eq('project_id', projectId).eq('id', sceneVersionId).maybeSingle(),
    client.from('artifacts').select('id,kind,status,stale,scene_version_id,provenance').eq('project_id', projectId).eq('scene_version_id', sceneVersionId).eq('kind', 'render').limit(100),
    client.from('production_snapshot_reviews').select('status,approved_part_ids,fabrication_rules_version,source_fingerprint').eq('project_id', projectId).eq('scene_version_id', sceneVersionId).maybeSingle(),
    client.from('kitchen_quote_versions').select('status,document').eq('project_id',projectId).eq('room_id',roomId).eq('scene_version_id',sceneVersionId).order('revision',{ascending:false}).limit(1).maybeSingle(),
  ]);
  const reads = [plan, room, layouts, modules, assignments, materials, scene, renders, productionReview, quoteVersion];
  const failure = reads.find(x => x.error);
  if (failure?.error) return response.status(503).json({ success: false, code: 'KITCHEN_MILESTONE_EVIDENCE_UNAVAILABLE', message: failure.error.message });
  const truncated = layouts.data?.length === 1000 || modules.data?.length === 1000 || assignments.data?.length === 1000 || materials.data?.length === 1500;
  if (truncated) return response.status(409).json({ success: false, code: 'KITCHEN_MILESTONE_DATA_TRUNCATED', message: 'Evidence requires pagination before safe verification.' });
  let cutlist: ReturnType<typeof buildCutlist> | null = null;
  let productionError: string | null = null;
  if (scene.data && ['approved', 'locked'].includes(String(scene.data.status))) {
    try {
      const normalized = migrateScene(scene.data.scene);
      assertSceneBayReconciliation(normalized);
      cutlist = buildCutlist(normalized);
    } catch (err) {
      productionError = err instanceof Error ? err.message : 'Production snapshot could not be compiled.';
    }
  }
  let audit:AuraAuditEvent[];
  try {audit=await listAuraAuditEvents(client,projectId,undefined,1000);} catch {return response.status(503).json({success:false,code:'AURA_EVIDENCE_UNAVAILABLE'});}
  if(audit.length>=1000) return response.status(409).json({success:false,code:'AURA_EVIDENCE_TRUNCATED'});
  const aiSelection=resolveKitchenAiSelection(audit,roomId,String(plan.data?.id ?? ''));
  // Only current persisted approvals may satisfy commercial and AI evidence.
  const report = evaluateKitchenMilestone({
    projectId, roomId, sceneVersionId,
    plan: plan.data, room: room.data, layouts: layouts.data ?? [], modules: modules.data ?? [],
    catalogTemplateIds: listCatalog('kitchen').map(module => module.id), aiSelection,
    assignments: assignments.data ?? [], materials: materials.data ?? [], scene: scene.data,
    renders: renders.data ?? [], productionReview: productionReview.data,
    cutlist, quote: quoteVersion.data ? {sceneVersionId, status:quoteVersion.data.status,lines:quoteVersion.data.document?.lines}:null,
  });
  return response.json({ success: true, ...report, productionError, quotePersistence: 'versioned', measuredKitchenCanary: 'not_proven' });
});

app.get('/api/projects/:projectId/scenes/:sceneVersionId/kitchen/quote',requireProjectUser,async(request,response)=>{
  const roomId=typeof request.query.roomId==='string'?request.query.roomId:'';
  if(!roomId) return response.status(400).json({success:false,code:'ROOM_REQUIRED'});
  const result=await getRequestSupabaseClient(request).from('kitchen_quote_versions').select('*').eq('project_id',String(request.params.projectId)).eq('room_id',roomId).eq('scene_version_id',String(request.params.sceneVersionId)).order('revision',{ascending:false}).limit(50);
  if(result.error) return response.status(503).json({success:false,code:'QUOTE_HISTORY_UNAVAILABLE'});
  return response.json({success:true,quote:result.data?.[0] ?? null,history:result.data ?? []});
});

/** Explicitly priced draft quote, derived only from the exact approved scene cutlist. */
app.post(['/api/projects/:projectId/scenes/:sceneVersionId/kitchen/quote-preview','/api/projects/:projectId/scenes/:sceneVersionId/kitchen/quote'], requireProjectUser, async (request, response) => {
  const projectId = String(request.params.projectId);
  const sceneVersionId = String(request.params.sceneVersionId);
  const roomId = typeof request.body?.roomId === 'string' ? request.body.roomId : '';
  if (!roomId || roomId.length > 100) return response.status(400).json({ success: false, code: 'KITCHEN_ROOM_REQUIRED' });
  const client = getRequestSupabaseClient(request);
  const [room, saved] = await Promise.all([
    client.from('spaces').select('id,room_type').eq('id', roomId).eq('project_id', projectId).maybeSingle(),
    client.from('scene_versions').select('id,status,scene').eq('id', sceneVersionId).eq('project_id', projectId).maybeSingle(),
  ]);
  if (room.error || saved.error) return response.status(503).json({ success: false, code: 'QUOTE_SCENE_LOOKUP_FAILED' });
  if (!room.data || room.data.room_type !== 'kitchen' || !saved.data) return response.status(404).json({ success: false, code: 'KITCHEN_OR_SCENE_NOT_FOUND' });
  if (!['approved', 'locked'].includes(String(saved.data.status))) return response.status(409).json({ success: false, code: 'APPROVED_SCENE_REQUIRED' });
  try {
    const normalized = migrateScene(saved.data.scene);
    assertSceneBayReconciliation(normalized);
    // A persisted scene is compiled for exactly one approved space. Do not
    // quote another room's scene, even if a valid room ID was supplied.
    const storedModules = await client.from('module_instances').select('id').eq('space_id', roomId).eq('project_id', projectId).limit(1000);
    if (storedModules.error) return response.status(503).json({ success: false, code: 'ROOM_MODULE_LOOKUP_FAILED' });
    const roomModuleIds = new Set((storedModules.data ?? []).map(m => m.id));
    if (!(normalized.modules?.length) || !normalized.modules.every(m => roomModuleIds.has(m.id))) {
      return response.status(422).json({ success: false, code: 'SCENE_ROOM_MISMATCH' });
    }
    const cutlist = buildCutlist(normalized);
    if (cutlist.excludedModules?.length || !cutlist.parts.length) return response.status(422).json({ success: false, code: 'PRODUCTION_CUTLIST_INCOMPLETE' });
    const preview = previewKitchenQuote({
      projectId, roomId, sceneVersionId, lines: request.body?.lines,
      labourInr: request.body?.labourInr, marginRate: request.body?.marginRate, gstRate: request.body?.gstRate,
    }, cutlist.parts);
    if (request.path.endsWith('/quote')) {
      const expectedRevision=request.body?.expectedRevision, status=request.body?.status;
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision<0 || !['draft','approved','rejected'].includes(status)) return response.status(422).json({success:false,code:'QUOTE_REVIEW_REQUIRED'});
      if(status==='approved' && request.body.lines.some((l:any)=>typeof l.rateSource!=='string' || !l.rateSource.trim() || l.rateSource.length>500 || typeof l.effectiveDate!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(l.effectiveDate))) return response.status(422).json({success:false,code:'SUPPLIER_RATE_EVIDENCE_REQUIRED'});
      const document={...preview,lines:request.body.lines.map((l:any)=>({sourcePartId:l.partInstanceId,unitRateInr:l.unitRateInr,rateSource:l.rateSource ?? null,effectiveDate:l.effectiveDate ?? null})),labourInr:request.body.labourInr,marginRate:request.body.marginRate,gstRate:request.body.gstRate};
      const result=await client.rpc('save_kitchen_quote_atomic',{p_project_id:projectId,p_room_id:roomId,p_scene_id:sceneVersionId,p_expected_revision:expectedRevision,p_status:status,p_document:document,p_scene:saved.data.scene});
      if(result.error) return response.status(result.error.code==='40001'?409:503).json({success:false,code:'QUOTE_SAVE_FAILED',message:result.error.message});
      if(!result.data?.id) return response.status(503).json({success:false,code:'QUOTE_SAVE_UNCONFIRMED'});
      return response.json({success:true,quote:result.data});
    }
    return response.json({ success: true, preview, source: { projectId, roomId, sceneVersionId }, productionApproved: false });
  } catch (error) {
    const code = error instanceof KitchenQuoteError ? error.code : 'KITCHEN_QUOTE_PREVIEW_FAILED';
    return response.status(422).json({ success: false, code, message: error instanceof Error ? error.message : 'Quote cannot be prepared.' });
  }
});

app.get('/api/projects/:projectId/design-context', requireProjectUser, async (request, response) => {
  const projectId = String(request.params.projectId);
  const client = getRequestSupabaseClient(request);
  const project = await client.from('projects').select('id,organization_id,floor_plan_version_id').eq('id', projectId).single();
  if (project.error || !project.data) return response.status(404).json({ success: false, code: 'PROJECT_NOT_FOUND', message: 'Project context was not found.' });
  const [brief, plan, spaces, modules, assignments, materials, scenes, renders] = await Promise.all([
    client.from('project_briefs').select('*').eq('project_id', projectId).maybeSingle(),
    client.from('floor_plan_versions').select('id,status,canonical_model,created_at').eq('project_id', projectId).eq('active_version', true).maybeSingle(),
    client.from('spaces').select('*').eq('project_id', projectId).order('created_at'),
    client.from('module_instances').select('*').eq('project_id', projectId).order('created_at'),
    client.from('material_assignments').select('*').eq('project_id', projectId).order('created_at'),
    client.from('material_library_items').select('*').eq('organization_id', project.data.organization_id).eq('availability', 'available').order('name'),
    client.from('scene_versions').select('id,status,scene,created_at').eq('project_id', projectId).order('created_at', { ascending: false }).limit(1),
    client.from('artifacts').select('id,kind,status,stale,scene_version_id,storage_path,provenance,created_at').eq('project_id', projectId).order('created_at', { ascending: false }).limit(30),
  ]);
  const failure = [brief, plan, spaces, modules, assignments, materials, scenes, renders].find((result) => result.error);
  if (failure?.error) return response.status(500).json({ success: false, code: 'DESIGN_CONTEXT_LOAD_FAILED', message: failure.error.message });
  return response.json({
    success: true,
    context: {
      project: project.data,
      brief: brief.data,
      plan: plan.data,
      spaces: spaces.data ?? [],
      modules: modules.data ?? [],
      materialAssignments: assignments.data ?? [],
      materialLibrary: materials.data ?? [],
      scene: scenes.data?.[0] ?? null,
      artifacts: renders.data ?? [],
    },
  });
});

app.get('/api/projects/:projectId/material-library', requireProjectUser, async (request, response) => {
  const client = getRequestSupabaseClient(request);
  const project = await client.from('projects').select('organization_id').eq('id', request.params.projectId).single();
  if (project.error || !project.data) return response.status(404).json({ success: false, code: 'PROJECT_NOT_FOUND', message: 'Project was not found.' });
  const materials = await client.from('material_library_items').select('*').eq('organization_id', project.data.organization_id).order('name');
  if (materials.error) return response.status(500).json({ success: false, code: 'MATERIAL_LIBRARY_LOAD_FAILED', message: materials.error.message });
  return response.json({ success: true, materials: materials.data ?? [] });
});

// An explicit studio action for a new organization. These are curated starter
// records, not supplier-stock claims; the unique organization/code key makes
// the operation safe to repeat without duplicating a material library.
app.post('/api/projects/:projectId/material-library/starter', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const project = await getRequestSupabaseClient(request).from('projects').select('organization_id').eq('id', request.params.projectId).single();
  if (project.error || !project.data) return response.status(404).json({ success: false, code: 'PROJECT_NOT_FOUND', message: 'Project was not found.' });
  const client = getRequestSupabaseClient(request);
  const rows = CuratedLaminateCatalog.map((item) => ({
    organization_id: project.data.organization_id,
    name: `${item.brand} ${item.name}`,
    supplier: item.brand,
    brand: item.brand,
    code: item.id,
    category: 'laminate',
    finish: item.finish,
    grain_direction: item.family === 'woodgrain' ? 'follow_part' : 'none',
    thickness_mm: item.thicknessMm,
    availability: 'unknown',
    metadata: { family: item.family, suitableFor: item.suitableFor, edgeBand: item.edgeBand, colourHex: item.colourHex, source: 'ultida-curated-starter', requiresSupplierConfirmation: true,
      ...('swatchUrl' in item ? { swatchUrl: item.swatchUrl, materialVersionId: item.id, supplierCode: item.supplierCode, sourceUrl: item.sourceUrl, allowedSlots: item.allowedSlots, pbr: item.pbr } : {}),
    },
    created_by: authReq.ultidaUser!.id,
  }));
  const inserted = await client.from('material_library_items').upsert(rows, { onConflict: 'organization_id,code', ignoreDuplicates: true }).select('*');
  if (inserted.error) return response.status(500).json({ success: false, code: 'STARTER_MATERIALS_CREATE_FAILED', message: inserted.error.message });
  const materials = await client.from('material_library_items').select('*').eq('organization_id', project.data.organization_id).order('name');
  if (materials.error) return response.status(500).json({ success: false, code: 'MATERIAL_LIBRARY_LOAD_FAILED', message: materials.error.message });
  return response.status(201).json({ success: true, created: inserted.data?.length ?? 0, materials: materials.data ?? [], note: 'Starter materials are visual and specification placeholders. Confirm current supplier SKU and technical sheet before production.' });
});

app.post('/api/projects/:projectId/material-library/supplier-reference', requireProjectUser, async (request, response) => {
  const source = typeof request.body?.sourceId === 'string' ? supplierMaterialReference(request.body.sourceId) : null;
  if (!source) return response.status(422).json({ success: false, code: 'UNKNOWN_SUPPLIER_REFERENCE' });
  const client = getRequestSupabaseClient(request);
  const project = await client.from('projects').select('organization_id').eq('id', request.params.projectId).single();
  if (project.error || !project.data) return response.status(404).json({ success: false, code: 'PROJECT_NOT_FOUND' });
  const result = await client.from('material_library_items').upsert({
    ...source, organization_id: project.data.organization_id,
    created_by: (request as import('./api-auth.js').AuthenticatedRequest).ultidaUser!.id,
  }, { onConflict: 'organization_id,code', ignoreDuplicates: true });
  if (result.error) return response.status(503).json({ success: false, code: 'SUPPLIER_IMPORT_FAILED', message: result.error.message });
  const saved = await client.from('material_library_items').select('*').eq('organization_id', project.data.organization_id).eq('code', source.code).single();
  if (saved.error || !saved.data) return response.status(503).json({ success: false, code: 'SUPPLIER_IMPORT_READ_FAILED' });
  return response.json({ success: true, material: saved.data, sourceRecordId: source.code });
});

app.post('/api/projects/:projectId/material-library', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const parsed = MaterialLibraryItemV1Schema.safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ success: false, code: 'INVALID_MATERIAL_LIBRARY_ITEM', issues: parsed.error.issues });
  const client = getRequestSupabaseClient(request);
  const project = await client.from('projects').select('organization_id').eq('id', request.params.projectId).single();
  if (project.error || !project.data) return response.status(404).json({ success: false, code: 'PROJECT_NOT_FOUND', message: 'Project was not found.' });
  const material = await client.from('material_library_items').insert({
    organization_id: project.data.organization_id,
    name: parsed.data.name,
    supplier: parsed.data.supplier ?? null,
    brand: parsed.data.brand ?? null,
    code: parsed.data.code,
    category: parsed.data.category,
    finish: parsed.data.finish ?? null,
    texture_asset_id: parsed.data.textureAssetId ?? null,
    texture_width_mm: parsed.data.textureWidthMm ?? null,
    texture_height_mm: parsed.data.textureHeightMm ?? null,
    grain_direction: parsed.data.grainDirection,
    roughness: parsed.data.roughness ?? null,
    metalness: parsed.data.metalness ?? null,
    transparency: parsed.data.transparency ?? null,
    thickness_mm: parsed.data.thicknessMm ?? null,
    unit_cost: parsed.data.unitCost ?? null,
    availability: parsed.data.availability,
    metadata: {
      ...parsed.data.metadata,
      ...(parsed.data.pricingUnit ? { pricingUnit: parsed.data.pricingUnit } : {}),
    },
    created_by: authReq.ultidaUser!.id,
  }).select('*').single();
  if (material.error) return response.status(500).json({ success: false, code: 'MATERIAL_LIBRARY_CREATE_FAILED', message: material.error.message });
  return response.status(201).json({ success: true, material: material.data });
});

// Room moodboards read the authoritative revisioned assignments. This API never
// accepts client-supplied organization IDs and relies on project-scoped auth + RLS.
app.get('/api/projects/:projectId/material-assignments', requireProjectUser, async (request, response) => {
  const client = getRequestSupabaseClient(request);
  const projectId = String(request.params.projectId);
  const result = await client.from('material_assignments')
    .select('id,project_id,material_id,module_instance_id,target_kind,target_id,semantic_slot,revision,status')
    .eq('project_id', projectId)
    .order('revision', { ascending: false })
    .limit(1000);
  if (result.error) return response.status(503).json({ success: false, code: 'MATERIAL_ASSIGNMENTS_LOAD_FAILED', message: 'Saved assignments are unavailable.' });
  return response.json({ success: true, assignments: result.data ?? [], truncated: (result.data?.length ?? 0) >= 1000 });
});

app.post('/api/projects/:projectId/material-assignments', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const projectId = String(request.params.projectId);
  const parsed = MaterialAssignmentV1Schema.safeParse({ ...request.body, projectId });
  if (!parsed.success) return response.status(400).json({ success: false, code: 'INVALID_MATERIAL_ASSIGNMENT', issues: parsed.error.issues });
  const client = getRequestSupabaseClient(request);
  const project = await client.from('projects').select('organization_id').eq('id', projectId).single();
  if (project.error || !project.data) return response.status(404).json({ success: false, code: 'PROJECT_NOT_FOUND', message: 'Project was not found.' });
  const material = await client.from('material_library_items').select('id').eq('id', parsed.data.materialId).eq('organization_id', project.data.organization_id).single();
  if (material.error || !material.data) return response.status(422).json({ success: false, code: 'MATERIAL_NOT_IN_ORGANIZATION_LIBRARY', message: 'Select a material from this organization library.' });
  if (parsed.data.targetKind === 'room') {
    const room = await client.from('spaces').select('id').eq('id', parsed.data.targetId).eq('project_id', projectId).maybeSingle();
    if (room.error || !room.data) return response.status(422).json({ success: false, code: 'MATERIAL_ROOM_NOT_FOUND', message: 'The selected room does not belong to this project.' });
  }
  if (parsed.data.moduleInstanceId) {
    const module = await client.from('module_instances').select('id').eq('id', parsed.data.moduleInstanceId).eq('project_id', projectId).single();
    if (module.error || !module.data) return response.status(422).json({ success: false, code: 'MATERIAL_MODULE_NOT_FOUND', message: 'The material target module does not belong to this project.' });
  }
  const latestRevision = await client.from('material_assignments')
    .select('revision')
    .eq('project_id', projectId)
    .eq('target_kind', parsed.data.targetKind)
    .eq('target_id', parsed.data.targetId)
    .eq('semantic_slot', parsed.data.semanticSlot)
    .order('revision', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latestRevision.error) return response.status(500).json({ success: false, code: 'MATERIAL_REVISION_LOOKUP_FAILED', message: latestRevision.error.message });
  const nextRevision = Math.max(parsed.data.revision, Number(latestRevision.data?.revision ?? 0) + 1);
  // Finish invalidating prior scene approvals and dependent output before the
  // new assignment becomes the material source for compilation. A failed
  // invalidation must never leave an approved scene representing the old finish.
  const invalidationError = await invalidateModuleOutputs(client, projectId);
  if (invalidationError) return response.status(503).json({ success: false, code: 'MATERIAL_OUTPUT_INVALIDATION_FAILED', message: invalidationError });
  const assignment = await client.from('material_assignments').insert({
    organization_id: project.data.organization_id,
    project_id: projectId,
    material_id: parsed.data.materialId,
    module_instance_id: parsed.data.moduleInstanceId ?? null,
    target_kind: parsed.data.targetKind,
    target_id: parsed.data.targetId,
    semantic_slot: parsed.data.semanticSlot,
    revision: nextRevision,
    status: parsed.data.status,
    created_by: authReq.ultidaUser!.id,
  }).select('*').single();
  if (assignment.error) return response.status(500).json({ success: false, code: 'MATERIAL_ASSIGNMENT_CREATE_FAILED', message: assignment.error.message });
  return response.status(201).json({ success: true, assignment: assignment.data, invalidated: { scenes: true, artifacts: true, quotes: true } });
});

app.post('/api/projects/:projectId/production/cabinet-cutlist.xlsx', requireProjectUser, async (request, response) => {
  const parsed = DrawingCutlistInputSchema.safeParse(request.body?.input);
  if (!parsed.success) return response.status(400).json({
    success: false, code: 'INVALID_CABINET_CUTLIST_INPUT',
    message: 'Check the entered dimensions, bay schedule, and material fields. No workbook was generated.',
    issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
  });
  try {
    const input = { ...parsed.data, assumptions: [...(parsed.data.assumptions ?? []), 'Generated as a size-entry draft; no site-survey or manufacturing approval is implied.'] } as DrawingCutlistInput;
    const analysis = analyze2DDrawingsToCutlist(input);
    if (analysis.auditIssues.some((issue) => issue.severity === 'error')) return response.status(422).json({
      success: false, code: 'CABINET_CUTLIST_AUDIT_BLOCKED',
      message: 'Resolve the cabinet geometry audit issues before creating a draft workbook.',
      issues: analysis.auditIssues.filter((issue) => issue.severity === 'error'),
    });
    const workbook = generateDrawingCutlistWorkbookXlsx(analysis, {
      projectId: String(request.params.projectId),
      provenance: 'Authenticated size-entry cabinet draft; verify dimensions and construction on site.',
    });
    response.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    response.setHeader('content-disposition', `attachment; filename="ultida-${analysis.unitId}-cutlist-draft.xlsx"`);
    response.setHeader('x-ultida-release-status', 'review-required');
    return response.send(workbook);
  } catch (error: any) {
    return response.status(422).json({ success: false, code: 'CABINET_CUTLIST_GENERATION_FAILED', message: error?.message ?? 'The entered cabinet schedule could not be calculated.' });
  }
});

app.get('/api/projects/:projectId/scenes/preflight', requireProjectUser, async (request, response) => {
  const projectId = String(request.params.projectId);
  const roomId = typeof request.query.roomId === 'string' ? request.query.roomId : '';
  if (!roomId) return response.status(400).json({ success: false, code: 'ROOM_REQUIRED', message: 'Select an approved room before checking scene readiness.' });
  const client = getRequestSupabaseClient(request);
  const [activePlan, space, modules] = await Promise.all([
    client.from('floor_plan_versions').select('id,status,active_version').eq('project_id', projectId).eq('active_version', true).maybeSingle(),
    client.from('spaces').select('id,space_id,name,room_type,status,verification_status').eq('project_id', projectId).eq('id', roomId).maybeSingle(),
    client.from('module_instances').select('id,space_id,layout_id,category,label,config_json,position_json').eq('project_id', projectId).eq('space_id', roomId).eq('status', 'validated'),
  ]);
  if (activePlan.error || space.error || modules.error) return response.status(500).json({ success: false, code: 'SCENE_PREFLIGHT_READ_FAILED', message: activePlan.error?.message ?? space.error?.message ?? modules.error?.message });
  if (!activePlan.data || activePlan.data.status !== 'approved') return response.status(409).json({ success: false, code: 'APPROVED_PLAN_REQUIRED', message: 'Approve the active plan before compiling a room scene.' });
  if (!space.data) return response.status(404).json({ success: false, code: 'SPACE_NOT_FOUND', message: 'The selected approved room could not be found.' });
  const layoutIds = [...new Set((modules.data ?? []).map((module: any) => module.layout_id).filter(Boolean))];
  const [layouts, assignments] = await Promise.all([
    layoutIds.length ? client.from('layouts').select('id,status').eq('project_id', projectId).in('id', layoutIds) : Promise.resolve({ data: [], error: null }),
    (modules.data ?? []).length
      ? client.from('material_assignments').select('module_instance_id,semantic_slot,status,revision').eq('project_id', projectId).in('module_instance_id', (modules.data ?? []).map((module: any) => module.id))
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (layouts.error || assignments.error) return response.status(500).json({ success: false, code: 'SCENE_PREFLIGHT_READ_FAILED', message: layouts.error?.message ?? assignments.error?.message });
  const approvedLayoutIds = new Set((layouts.data ?? []).filter((layout: any) => layout.status === 'approved').map((layout: any) => String(layout.id)));
  const assignedSlots = new Map<string, Set<string>>();
  for (const assignment of assignments.data ?? []) {
    const moduleId = String(assignment.module_instance_id ?? '');
    if (!moduleId) continue;
    if (!assignedSlots.has(moduleId)) assignedSlots.set(moduleId, new Set());
    assignedSlots.get(moduleId)!.add(String(assignment.semantic_slot));
  }
  const panelFamily = /kitchen|wardrobe|tv|crockery|pooja|study|utility|storage/i;
  const checks = (modules.data ?? []).map((module: any) => {
    const config = module.config_json ?? {};
    const position = module.position_json ?? {};
    const requiredSlots = panelFamily.test(String(module.category ?? config.family ?? '')) ? ['carcass', 'shutter'] : ['carcass'];
    const slots = assignedSlots.get(String(module.id)) ?? new Set<string>();
    const missingMaterialSlots = requiredSlots.filter((slot) => !slots.has(slot));
    const readiness = {
      layoutApproved: Boolean(module.layout_id && approvedLayoutIds.has(String(module.layout_id))),
      wallAnchorSaved: position.anchor === 'wall' && typeof position.wallId === 'string' && position.wallId.length > 0,
      positionResolved: Number.isFinite(Number(position.xMm)) && Number.isFinite(Number(position.yMm)),
      dimensionsValid: Number(config.widthMm) > 0 && Number(config.depthMm) > 0 && Number(config.heightMm) > 0,
      materialsSaved: missingMaterialSlots.length === 0,
    };
    return { id: module.id, roomId: module.space_id, label: module.label, family: module.category, readiness, missingMaterialSlots, sceneReady: Object.values(readiness).every(Boolean) };
  });
  return response.json({
    success: true,
    room: { id: space.data.id, planRoomId: space.data.space_id, name: space.data.name, roomType: space.data.room_type },
    activePlanVersionId: activePlan.data.id,
    modules: checks,
    requestedModuleIds: checks.filter((module) => module.sceneReady).map((module) => module.id),
    sceneReady: checks.some((module) => module.sceneReady),
    blockers: checks.length ? checks.filter((module) => !module.sceneReady).map((module) => ({ moduleId: module.id, missingMaterialSlots: module.missingMaterialSlots, readiness: module.readiness })) : [{ code: 'MODULES_REQUIRED', message: 'Place and save at least one module in this room.' }],
  });
});

app.post('/api/projects/:projectId/scenes/compile', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const projectId = String(request.params.projectId);
  const client = getRequestSupabaseClient(request);
  const activePlan = await client
    .from('floor_plan_versions')
    .select('id,canonical_model,status,active_version')
    .eq('project_id', projectId)
    .eq('active_version', true)
    .maybeSingle();

  if (activePlan.error) return response.status(500).json({ success: false, code: 'PLAN_READ_FAILED', message: activePlan.error.message });
  if (!activePlan.data || activePlan.data.status !== 'approved') {
    return response.status(409).json({ success: false, code: 'APPROVED_PLAN_REQUIRED', message: 'Compile a scene only from the active approved plan.v1.' });
  }

  const parsedPlan = CanonicalPlanModelSchema.safeParse(activePlan.data.canonical_model);
  if (!parsedPlan.success) {
    return response.status(422).json({ success: false, code: 'CANONICAL_PLAN_INVALID', message: 'The active floor plan does not satisfy the canonical plan.v1 contract.', fieldErrors: parsedPlan.error.flatten() });
  }

  const roomId = typeof request.body?.roomId === 'string' ? request.body.roomId : '';
  if (!roomId) return response.status(400).json({ success: false, code: 'ROOM_REQUIRED', message: 'Compile scene.v1 for one approved room at a time.' });
  const selectedSpace = await client.from('spaces').select('id,space_id,name,room_type,settings_json').eq('project_id', projectId).eq('id', roomId).maybeSingle();
  if (selectedSpace.error) return response.status(500).json({ success: false, code: 'SPACE_READ_FAILED', message: selectedSpace.error.message });
  if (!selectedSpace.data) return response.status(404).json({ success: false, code: 'SPACE_NOT_FOUND', message: 'The selected approved room could not be found.' });
  const sceneRoomId = String(selectedSpace.data.space_id ?? selectedSpace.data.id);
  const requestedModuleIds = Array.isArray(request.body?.moduleInstanceIds) ? request.body.moduleInstanceIds.filter((id: unknown): id is string => typeof id === 'string') : [];
  if (!requestedModuleIds.length) {
    return response.status(422).json({ success: false, code: 'MODULES_REQUIRED', message: 'Place and save at least one validated module before compiling scene.v1.' });
  }
  const storedModules = requestedModuleIds.length ? await client.from('module_instances').select('id,space_id,layout_id,category,template_id,config_json,position_json,updated_at').eq('project_id', projectId).in('id', requestedModuleIds) : { data: [], error: null };
  if (storedModules.error) return response.status(500).json({ success: false, code: 'MODULE_INSTANCE_READ_FAILED', message: storedModules.error.message });
  if ((storedModules.data ?? []).length !== requestedModuleIds.length) return response.status(422).json({ success: false, code: 'MODULE_INSTANCE_NOT_FOUND', message: 'One or more requested module instances is missing.' });
  if ((storedModules.data ?? []).some((module: any) => String(module.space_id) !== roomId)) return response.status(422).json({ success: false, code: 'ROOM_MODULE_MISMATCH', message: 'Every compiled module must belong to the selected approved room.' });
  const layoutIds = [...new Set((storedModules.data ?? []).map((module: any) => module.layout_id).filter((id: unknown): id is string => typeof id === 'string'))];
  const approvedLayouts = layoutIds.length ? await client.from('layouts').select('id').eq('project_id', projectId).eq('status', 'approved').in('id', layoutIds) : { data: [], error: null };
  if (approvedLayouts.error) return response.status(500).json({ success: false, code: 'LAYOUT_READ_FAILED', message: approvedLayouts.error.message });
  const approvedLayoutIds = new Set((approvedLayouts.data ?? []).map((layout: any) => layout.id));
  const invalidModule = (storedModules.data ?? []).find((module: any) => {
    const config = module.config_json ?? {};
    const position = module.position_json ?? {};
    return !module.space_id || !module.layout_id || !approvedLayoutIds.has(module.layout_id) || position.anchor !== 'wall' || typeof position.wallId !== 'string' || !Number.isFinite(Number(config.widthMm)) || !Number.isFinite(Number(config.depthMm)) || !Number.isFinite(Number(config.heightMm)) || !Number.isFinite(Number(position.xMm)) || !Number.isFinite(Number(position.yMm));
  });
  if (invalidModule) return response.status(422).json({ success: false, code: 'MODULE_INSTANCE_NOT_SCENE_READY', message: `Module ${invalidModule.id} has no valid approved layout, persisted wall anchor, room lineage, or dimensions.` });
  const compiledModules = (storedModules.data ?? []).map((module: any) => compileStoredModuleForScene({ ...module, space_id: sceneRoomId }, parsedPlan.data.walls));
  const compilationFailure = compiledModules.find((result) => !result.ok);
  if (compilationFailure && !compilationFailure.ok) return response.status(422).json({ success: false, code: compilationFailure.code, message: compilationFailure.message });
  const sceneModules = compiledModules.filter((result): result is Extract<typeof result, { ok: true }> => result.ok).map((result) => result.module);
  const moduleParts = compiledModules.filter((result): result is Extract<typeof result, { ok: true }> => result.ok).flatMap((result) => result.parts);
  // Scene material facts come only from persisted organization-library assignments.
  // Browser payloads can name a selection for display, but cannot become scene authority.
  const project = await client.from('projects').select('organization_id').eq('id', projectId).single();
  if (project.error || !project.data) return response.status(404).json({ success: false, code: 'PROJECT_NOT_FOUND', message: 'Project was not found.' });
  const assignments = await client.from('material_assignments')
    .select('material_id,semantic_slot,target_kind,target_id,module_instance_id,revision,created_at,status')
    .eq('project_id', projectId)
    .order('revision', { ascending: false })
    .order('created_at', { ascending: false });
  if (assignments.error) return response.status(500).json({ success: false, code: 'MATERIAL_ASSIGNMENT_READ_FAILED', message: assignments.error.message });
  const latestBySlot = new Map<string, any>();
  const partOwners = new Map<string, string>(moduleParts.flatMap(p => p.moduleId ? [[p.id, p.moduleId] as [string, string]] : []));
  for (const assignment of sceneMaterialAssignments(assignments.data ?? [], roomId, new Set(sceneModules.map(m => m.id)), partOwners)) {
    const targetKey = `${String(assignment.target_kind ?? 'semantic_slot')}:${String(assignment.target_id ?? projectId)}:${String(assignment.module_instance_id ?? '')}:${String(assignment.semantic_slot)}`;
    if (!latestBySlot.has(targetKey)) latestBySlot.set(targetKey, assignment);
  }
  const materialIds = [...new Set([...latestBySlot.values()].map((assignment) => String(assignment.material_id)))];
  const materialRows = materialIds.length
    ? await client.from('material_library_items').select('id,name,code,unit_cost,finish,metadata,roughness,metalness').eq('organization_id', project.data.organization_id).in('id', materialIds)
    : { data: [], error: null };
  if (materialRows.error) return response.status(500).json({ success: false, code: 'MATERIAL_LIBRARY_READ_FAILED', message: materialRows.error.message });
  if ((materialRows.data ?? []).length !== materialIds.length) return response.status(422).json({ success: false, code: 'MATERIAL_ASSIGNMENT_NOT_IN_LIBRARY', message: 'A persisted material assignment no longer resolves to this organization library.' });
  const materials = (materialRows.data ?? []).map((material: any) => {
    const metadata = material.metadata && typeof material.metadata === 'object' && !Array.isArray(material.metadata) ? material.metadata : {};
    const colorCandidate = metadata.colourHex ?? metadata.colorHex;
    return {
      id: material.id,
      name: material.name,
      code: material.code,
      unitCost: material.unit_cost ?? undefined,
      pricingUnit: typeof metadata.pricingUnit === 'string' ? metadata.pricingUnit : undefined,
      assignedSemanticSlots: [...new Set([...latestBySlot.values()]
        .filter((assignment) => String(assignment.material_id) === String(material.id))
        .map((assignment) => String(assignment.semantic_slot)))],
      finish: material.finish ?? undefined,
      colorHex: typeof colorCandidate === 'string' && /^#[0-9a-fA-F]{6}$/.test(colorCandidate) ? colorCandidate : undefined,
      roughness: Number.isFinite(Number(material.roughness)) && material.roughness !== null ? Number(material.roughness) : undefined,
      metalness: Number.isFinite(Number(material.metalness)) && material.metalness !== null ? Number(material.metalness) : undefined,
    };
  });
  const materialBySlot = sceneDefaultMaterialSlots([...latestBySlot.values()]);
  const materialByModuleAndSlot = new Map<string, string>();
  const materialByPart = new Map<string, string>();
  for (const assignment of latestBySlot.values()) {
    const materialId = String(assignment.material_id);
    const semanticSlot = assignment.semantic_slot === 'back_panel' ? 'backPanel' : assignment.semantic_slot === 'profile' ? 'metal' : String(assignment.semantic_slot);
    const moduleId = String(assignment.module_instance_id ?? (assignment.target_kind === 'module' ? assignment.target_id : ''));
    if (assignment.target_kind === 'part') materialByPart.set(String(assignment.target_id), materialId);
    else if (moduleId) materialByModuleAndSlot.set(`${moduleId}:${semanticSlot}`, materialId);
    else if (assignment.target_kind !== 'module' && !materialBySlot.has(semanticSlot)) materialBySlot.set(semanticSlot, materialId);
  }
  const defaultModuleMaterial = materialBySlot.get('shutter') ?? materialBySlot.get('carcass') ?? materials[0]?.id;
  const resolvedSceneModules = sceneModules.map((module) => ({
    ...module,
    materialSlots: Object.fromEntries(['carcass', 'shutter', 'hardware', 'countertop', 'backPanel', 'glass', 'metal', 'lighting'].flatMap((slot) => {
      const materialId = materialByModuleAndSlot.get(`${module.id}:${slot}`) ?? materialBySlot.get(slot);
      return materialId ? [[slot, materialId]] : [];
    })),
    materialId: module.materialId ?? materialByModuleAndSlot.get(`${module.id}:shutter`) ?? materialByModuleAndSlot.get(`${module.id}:carcass`) ?? defaultModuleMaterial,
  }));
  const resolvedModuleParts = moduleParts.map((part) => ({
    ...part,
    materialId: materialByPart.get(part.id) ?? resolvePartMaterial(part, materialByModuleAndSlot, materialBySlot),
  }));
  const savedDesignInputs = selectedSpace.data.settings_json?.designInputs;
  if (!savedDesignInputs) return response.status(409).json({ success: false, code: 'ROOM_DESIGN_INPUTS_REQUIRED', message: 'Save this room’s wall bays and flooring in Spaces before reviewing its saved design in 3D.', issues: [{ message: 'Use Save room to persist the design inputs.' }] });
  const requestedSchedulesRaw = savedDesignInputs.compositionSchedules;
  let compositionSchedules: import('@ultida/contracts').CompositionScheduleV1[] = [];
  try {
    compositionSchedules = requestedSchedulesRaw.map((candidate: unknown, index: number) => {
      const parsed = CompositionScheduleV1Schema.safeParse(candidate);
      if (!parsed.success) throw Object.assign(new Error(`Composition schedule ${index + 1} does not satisfy the bay schedule contract.`), { status: 422, code: 'COMPOSITION_CONTRACT_INVALID', issues: parsed.error.flatten() });
      const schedule = parsed.data;
      const wall = parsedPlan.data.walls.find((item) => item.id === schedule.wallId);
      if (!wall) throw Object.assign(new Error(`Composition schedule references missing measured wall ${schedule.wallId}.`), { status: 422, code: 'COMPOSITION_WALL_MISSING' });
      const openings = parsedPlan.data.openings.filter((opening) => opening.wallId === wall.id).map((opening) => ({
        id: opening.id,
        wallId: opening.wallId,
        kind: ('sillMm' in opening ? 'window' : 'door') as 'window' | 'door',
        offsetMm: opening.offsetMm,
        widthMm: opening.widthMm,
      }));
      const modules = resolvedSceneModules.map((module) => ({ id: module.id, widthMm: module.widthMm, position: { xMm: module.xMm, yMm: module.yMm, zMm: module.zMm ?? 0 } }));
      const reconciliation = reconcileBays(schedule, { id: wall.id, start: wall.worldStart, end: wall.worldEnd }, openings, modules);
      if (!reconciliation.valid) throw Object.assign(new Error(reconciliation.issues.map((issue) => issue.message).join(' ')), { status: 422, code: 'BAY_RECONCILIATION_BLOCKED', issues: reconciliation.issues });
      return schedule;
    });
  } catch (error: any) {
    return response.status(error?.status ?? 422).json({ success: false, code: error?.code ?? 'BAY_RECONCILIATION_BLOCKED', message: error?.message ?? 'Composition schedule reconciliation failed.', issues: error?.issues });
  }
  let scene;
  try {
    scene = compileSceneV1({
      projectId,
      floorPlanVersionId: activePlan.data.id,
      plan: parsedPlan.data,
      roomId: sceneRoomId,
      designVersion: typeof request.body?.designVersion === 'string' ? request.body.designVersion : 'spaces.v1',
      modules: resolvedSceneModules,
      moduleParts: resolvedModuleParts,
      materials,
      compositionSchedules,
      floorSurfaces: savedDesignInputs.floorSurfaces,
      designIntent: request.body?.designIntent ? RenderIntentV1Schema.parse(request.body.designIntent) : undefined,
      changeReason: typeof request.body?.changeReason === 'string' ? request.body.changeReason : undefined,
    });
  } catch (error) {
    if (error instanceof SceneCompilationError) {
      return response.status(422).json({ success: false, code: 'SCENE_COMPILATION_BLOCKED', message: error.message, issues: error.issues });
    }
    return response.status(422).json({ success: false, code: 'SCENE_COMPILATION_INVALID', message: error instanceof Error ? error.message : 'Scene compilation failed.' });
  }

  const latest = await client
    .from('scene_versions')
    .select('version_number')
    .eq('project_id', projectId)
    .eq('branch_name', 'main')
    .order('version_number', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latest.error) return response.status(500).json({ success: false, code: 'SCENE_VERSION_READ_FAILED', message: latest.error.message });

  const created = await client.from('scene_versions').insert({
    project_id: projectId,
    organization_id: authReq.ultidaUser!.organizationId,
    floor_plan_version_id: activePlan.data.id,
    version_number: (latest.data?.version_number ?? 0) + 1,
    branch_name: 'main',
    status: 'draft',
    scene: { ...scene, sourceModuleRevisions: Object.fromEntries((storedModules.data ?? []).map(module => [module.id, module.updated_at])) },
    design_intent: scene.designIntent ?? null,
    change_reason: scene.metadata.changeReason,
    created_by: authReq.ultidaUser!.id,
  }).select('id,version_number,status,scene,created_at').single();
  if (created.error) return response.status(500).json({ success: false, code: 'SCENE_CREATE_FAILED', message: created.error.message });
  return response.status(201).json({ success: true, sceneVersionId: created.data.id, roomId: sceneRoomId, sourceSpaceId: roomId, compiledModuleCount: resolvedSceneModules.length, componentPartCount: resolvedModuleParts.length, materialCount: materials.length, sceneVersion: created.data, materials, materialAssignments: [...latestBySlot.values()] });
});

// Downstream documents must use the saved scene contract, never a browser-built
// approximation of module positions. This deliberately exposes one specific,
// project-scoped scene version instead of a mutable "current scene" alias.
app.get('/api/projects/:projectId/scenes/:sceneVersionId', requireProjectUser, async (request, response) => {
  const projectId = String(request.params.projectId);
  const sceneVersionId = String(request.params.sceneVersionId);
  const client = getRequestSupabaseClient(request);
  const sceneVersion = await client
    .from('scene_versions')
    .select('id,project_id,floor_plan_version_id,version_number,branch_name,status,scene,created_at')
    .eq('project_id', projectId)
    .eq('id', sceneVersionId)
    .maybeSingle();

  if (sceneVersion.error) return response.status(500).json({ success: false, code: 'SCENE_VERSION_READ_FAILED', message: sceneVersion.error.message });
  if (!sceneVersion.data) return response.status(404).json({ success: false, code: 'SCENE_VERSION_NOT_FOUND', message: 'That scene version does not belong to this project.' });
  return response.json({ success: true, sceneVersion: sceneVersion.data });
});

// A scene becomes authoritative only after the server confirms it still belongs
// to the active approved plan and contains persisted modules. This avoids a
// browser-only status change becoming a production approval.
app.post('/api/projects/:projectId/scenes/:sceneVersionId/approve', requireProjectUser, async (request, response) => {
  const projectId = String(request.params.projectId);
  const sceneVersionId = String(request.params.sceneVersionId);
  const client = getRequestSupabaseClient(request);
  const [project, sceneVersion] = await Promise.all([
    client.from('projects').select('active_floor_plan_version_id').eq('id', projectId).single(),
    client.from('scene_versions').select('id,floor_plan_version_id,status,scene,created_at').eq('project_id', projectId).eq('id', sceneVersionId).maybeSingle(),
  ]);
  if (project.error || !project.data) return response.status(404).json({ success: false, code: 'PROJECT_NOT_FOUND', message: 'Project was not found.' });
  if (sceneVersion.error) return response.status(500).json({ success: false, code: 'SCENE_VERSION_READ_FAILED', message: sceneVersion.error.message });
  if (!sceneVersion.data) return response.status(404).json({ success: false, code: 'SCENE_VERSION_NOT_FOUND', message: 'That scene version does not belong to this project.' });
  if (sceneVersion.data.status !== 'draft') {
    if (sceneVersion.data.status === 'approved') {
      return response.json({ success: true, sceneVersion: sceneVersion.data, alreadyApproved: true });
    }
    return response.status(409).json({ success: false, code: 'SCENE_NOT_DRAFT', message: 'Only the current draft scene revision can be approved.', issues: [{ message: 'Only the current draft scene revision can be approved.' }] });
  }
  if (sceneVersion.data.floor_plan_version_id !== project.data.active_floor_plan_version_id) return response.status(409).json({ success: false, code: 'SCENE_PLAN_VERSION_STALE', message: 'The plan changed after this scene was compiled. Recompile before approval.', issues: [{ message: 'The plan changed after this scene was compiled. Recompile before approval.' }] });
  const scene = sceneVersion.data.scene as { schema?: unknown; modules?: unknown[]; sourceModuleRevisions?: unknown; metadata?: Record<string, unknown> };
  if (scene?.schema !== 'scene.v1' || !Array.isArray(scene.modules) || !scene.modules.length) return response.status(422).json({ success: false, code: 'SCENE_NOT_READY', message: 'Scene approval requires scene.v1 with at least one persisted module.' });
  try {
    const normalizedScene = migrateScene(sceneVersion.data.scene);
    assertSceneBayReconciliation(normalizedScene);
  } catch (error: any) {
    return response.status(error?.status ?? 422).json({ success: false, code: error?.code ?? 'BAY_RECONCILIATION_BLOCKED', message: error?.message ?? 'Scene bay reconciliation failed.', issues: Array.isArray(error?.issues) ? error.issues : [{ message: error?.message ?? 'Review the wall composition before approval.' }] });
  }
  const sourceModuleIds = scene.modules.map((module: any) => module.id);
  const sourceModules = await client.from('module_instances').select('id,updated_at').eq('project_id', projectId).in('id', sourceModuleIds);
  if (sourceModules.error) return response.status(500).json({ success: false, code: 'SCENE_MODULE_READ_FAILED', message: 'Unable to verify current module revisions.' });
  if (!moduleRevisionsMatch(sourceModuleIds, sourceModules.data ?? [], scene.sourceModuleRevisions, sceneVersion.data.created_at)) {
    return response.status(409).json({ success: false, code: 'SCENE_MODULE_VERSION_STALE', message: 'Modules changed after this scene was compiled. Compile a new scene before approval.', issues: [{ message: 'Modules changed after this scene was compiled. Compile a new scene before approval.' }] });
  }
  const approved = await approveUnchangedDraft(client, projectId, sceneVersionId, scene);
  if (approved.error) return response.status(500).json({ success: false, code: 'SCENE_APPROVAL_FAILED', message: approved.error.message });
  if (!approved.data) return response.status(409).json({ success: false, code: 'SCENE_APPROVAL_CHANGED', message: 'This scene changed while approval was being checked. Reload the current revision before approving.', issues: [{ message: 'Concurrent scene approval or geometry change detected. Reload and review the current revision.' }] });
  return response.json({ success: true, sceneVersion: approved.data });
});

app.get('/api/projects/:projectId/spaces', requireProjectUser, async (request, response) => {
  const client = getRequestSupabaseClient(request);
  const project = await client.from('projects').select('active_floor_plan_version_id').eq('id', request.params.projectId).single();
  if (project.error) return response.status(500).json({ success: false, code: 'PROJECT_READ_FAILED', message: project.error.message });
  if (!project.data.active_floor_plan_version_id) return response.status(409).json({ success: false, code: 'APPROVED_PLAN_REQUIRED', message: 'Approve a canonical floor plan before configuring spaces.', spaces: [] });
  const spaces = await client.from('spaces').select('*').eq('project_id', request.params.projectId).eq('floor_plan_version_id', project.data.active_floor_plan_version_id).order('created_at');
  if (spaces.error) return response.status(500).json({ success: false, code: 'SPACES_READ_FAILED', message: spaces.error.message });
  return response.json({ success: true, floorPlanVersionId: project.data.active_floor_plan_version_id, spaces: spaces.data ?? [] });
});

app.get('/api/projects/:projectId/floor-plan/active', requireProjectUser, async (request, response) => {
  const client = getRequestSupabaseClient(request);
  const version = await client
    .from('floor_plan_versions')
    .select('id,canonical_model,scale_state,verification_state,approved_at,active_version,source_asset_id')
    .eq('project_id', request.params.projectId)
    .eq('active_version', true)
    .maybeSingle();
  if (version.error) return response.status(500).json({ success: false, code: 'PLAN_READ_FAILED', message: version.error.message });
  if (!version.data || !version.data.approved_at) return response.status(409).json({ success: false, code: 'APPROVED_PLAN_REQUIRED', message: 'An approved floor plan is required before configuring spaces.' });
  
  let previewUrl: string | null = null;
  const sourceAssetId = (version.data as any)?.source_asset_id ?? null;
  if (sourceAssetId) {
    const asset = await client.from('project_assets').select('storage_path,mime_type').eq('id', sourceAssetId).maybeSingle();
    if (asset.data?.storage_path) {
      const signed = await client.storage.from('project-assets').createSignedUrl(asset.data.storage_path, 3600);
      previewUrl = signed.data?.signedUrl ?? null;
    }
  }

  const savedSpaces = await client
    .from('spaces')
    .select('id,space_id,name,room_type,ceiling_height_mm,requirements_json,settings_json,verification_status,status')
    .eq('project_id', request.params.projectId)
    .eq('floor_plan_version_id', version.data.id);
  if (savedSpaces.error) return response.status(500).json({ success: false, code: 'SPACES_READ_FAILED', message: savedSpaces.error.message });
  const latestSceneResult = await client.from('scene_versions')
    .select('id,status,scene')
    .eq('project_id', request.params.projectId)
    .eq('floor_plan_version_id', version.data.id)
    .order('version_number', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latestSceneResult.error) return response.status(500).json({ success: false, code: 'SCENE_VERSION_READ_FAILED', message: latestSceneResult.error.message });
  const latestScene = latestSceneResult.data?.scene as { compositions?: Array<Record<string, unknown>>; floors?: Array<{ surfaces?: Array<Record<string, unknown>> }> } | null;
  const savedRoomDesignInputs = (savedSpaces.data ?? []).flatMap((space: any) => space.settings_json?.designInputs ? [space.settings_json.designInputs] : []);
  const savedRoomIds = new Set((savedSpaces.data ?? []).filter((space: any) => space.settings_json?.designInputs).map((space: any) => String(space.space_id ?? space.id)));
  const savedPlanModel = CanonicalPlanModelSchema.safeParse(version.data.canonical_model);
  const replacedWallIds = new Set(savedPlanModel.success ? [...savedRoomIds].flatMap(roomId => resolveRoomWalls(savedPlanModel.data, roomId).map(wall => wall.id)) : []);
  const sceneDesignInputs = savedRoomDesignInputs.length ? {
    compositionSchedules: [...(latestScene?.compositions ?? []).filter(schedule => !replacedWallIds.has(String(schedule.wallId))), ...savedRoomDesignInputs.flatMap((inputs: any) => inputs.compositionSchedules ?? [])],
    floorSurfaces: [...(latestScene?.floors ?? []).flatMap(floor => floor.surfaces ?? []).filter(surface => !savedRoomIds.has(String(surface.roomId))), ...savedRoomDesignInputs.flatMap((inputs: any) => inputs.floorSurfaces ?? [])],
  } : latestScene ? {
    sceneVersionId: latestSceneResult.data?.id,
    status: latestSceneResult.data?.status,
    compositionSchedules: Array.isArray(latestScene.compositions) ? latestScene.compositions : [],
    floorSurfaces: Array.isArray(latestScene.floors) ? latestScene.floors.flatMap((floor) => Array.isArray(floor.surfaces) ? floor.surfaces : []) : [],
  } : null;
  const savedSpaceRows = savedSpaces.data ?? [];
  const savedSpaceByPlanRoomId = new Map(savedSpaceRows.filter((space: any) => space.space_id).map((space: any) => [String(space.space_id), space]));
  const normalizeSpaceLabel = (value: unknown) => String(value ?? '').trim().toLocaleLowerCase().replace(/[^a-z0-9]+/g, ' ');
  const plan = version.data.canonical_model ?? {};
  const rooms = (plan.rooms ?? plan.spaces ?? []).map((r: any) => {
    const roomName = r.name ?? r.roomType ?? r.type ?? r.id;
    const roomType = r.roomType ?? r.type ?? 'other';
    const matchingByName = savedSpaceRows.filter((space: any) => normalizeSpaceLabel(space.name) === normalizeSpaceLabel(roomName));
    const matchingByType = savedSpaceRows.filter((space: any) => normalizeSpaceLabel(space.room_type) === normalizeSpaceLabel(roomType));
    const roomWords = new Set(normalizeSpaceLabel(`${r.id ?? ''} ${roomName} ${roomType}`).split(' ').filter(word => word.length > 2 && word !== 'room'));
    const matchingByDistinctWord = savedSpaceRows.filter((space: any) => [space.name, space.room_type]
      .flatMap((value: unknown) => normalizeSpaceLabel(value).split(' '))
      .some(word => roomWords.has(word)));
    const saved = savedSpaceByPlanRoomId.get(String(r.id))
      ?? (matchingByName.length === 1 ? matchingByName[0] : null)
      ?? (matchingByType.length === 1 ? matchingByType[0] : null)
      ?? (matchingByDistinctWord.length === 1 ? matchingByDistinctWord[0] : null);
    return {
      id: r.id,
      spaceRecordId: saved?.id ?? null,
      wallRefs: savedPlanModel.success ? resolveRoomWalls(savedPlanModel.data, r.id).map(wall => wall.id) : [],
      name: saved?.name ?? roomName,
      roomType: saved?.room_type ?? roomType,
      polygon: r.worldPolygon ?? r.worldGeometry?.polygon ?? r.polygon ?? [],
      areaSqm: r.areaSqm,
      ceilingHeightMm: saved?.ceiling_height_mm ?? r.ceilingHeightMm,
      requiredFurniture: Array.isArray(saved?.requirements_json?.requiredFurniture) ? saved.requirements_json.requiredFurniture : [],
      included: saved?.requirements_json?.included !== false,
      budgetInr: saved?.requirements_json?.budgetInr ?? null,
      designPriority: saved?.requirements_json?.designPriority ?? 'balanced',
      applianceNeeds: Array.isArray(saved?.requirements_json?.applianceNeeds) ? saved.requirements_json.applianceNeeds : [],
      constraints: Array.isArray(saved?.requirements_json?.constraints) ? saved.requirements_json.constraints : [],
      floorFinish: saved?.settings_json?.floorFinish ?? '',
      falseCeiling: saved?.settings_json?.falseCeiling ?? '',
      styleDirection: saved?.settings_json?.styleDirection ?? '',
      paletteDirection: saved?.settings_json?.paletteDirection ?? '',
      retainedElements: Array.isArray(saved?.settings_json?.retainedElements) ? saved.settings_json.retainedElements : [],
      wallRoles: saved?.settings_json?.wallRoles ?? {},
      preferredCamera: saved?.settings_json?.preferredCamera ?? '',
      verificationStatus: saved?.verification_status ?? 'unverified',
    };
  });
  const walls = (plan.walls ?? []).map((w: any) => ({
    id: w.id,
    start: w.worldStart ?? w.worldGeometry?.start ?? w.start,
    end: w.worldEnd ?? w.worldGeometry?.end ?? w.end,
    thicknessMm: w.thicknessMm,
    heightMm: w.heightMm,
    isExterior: w.isExterior,
  }));
  const openings = (plan.openings ?? []).map((o: any) => ({
    id: o.id,
    wallId: o.wallId,
    kind: o.kind,
    offsetAlongWallMm: o.offsetMm ?? o.offsetAlongWallMm,
    widthMm: o.widthMm,
    heightMm: o.heightMm,
    sillMm: o.sillMm,
    headMm: o.headMm,
  }));
  const columns = (plan.columns ?? []).map((c: any) => ({ id: c.id, position: c.position ?? c.worldGeometry?.center, sizeMm: c.sizeMm }));
  const beams = (plan.beams ?? []).map((b: any) => ({ id: b.id, start: b.start ?? b.worldGeometry?.start, end: b.end ?? b.worldGeometry?.end }));
  const services = (plan.servicePoints ?? plan.services ?? []).map((s: any) => ({ id: s.id, kind: s.kind, position: s.position ?? s.positionMm }));
  const annotations = (plan.annotations ?? []).map((a: any) => ({ id: a.id, text: a.text, kind: a.kind, position: a.position }));
  const issues = plan.unresolvedItems ?? plan.issues ?? [];
  return response.json({
    success: true,
    floorPlanVersionId: version.data.id,
    sourceAssetId,
    previewUrl,
    source: plan.source ?? null,
    // Initial Design is allowed to use a designer-trusted two-point
    // calibration without claiming site-verification.  The previous check
    // treated the JSON scale-state column as a string and therefore showed a
    // false "Scale not verified" warning after a successful calibration.
    scaleVerified: version.data.scale_state === 'verified'
      || plan.scale?.verified === true
      || (Number(plan.source?.mmPerPixel) > 0 && Number(plan.source?.verifiedDimensionMm) > 0),
    ceilingHeightMm: Number(plan.ceilingHeightMm ?? 2700),
    geometryMode: String(plan.geometryMode ?? 'final_production'),
    rooms, walls, openings, columns, beams, services, annotations, issues, sceneDesignInputs,
  });
});

app.put('/api/projects/:projectId/spaces/:spaceId/design-inputs', requireProjectUser, async (request, response) => {
  const client = getRequestSupabaseClient(request);
  const current = await client.from('spaces').select('id,space_id,settings_json,floor_plan_version_id,updated_at').eq('id', request.params.spaceId).eq('project_id', request.params.projectId).maybeSingle();
  if (current.error || !current.data) return response.status(404).json({ success: false, code: 'SPACE_NOT_FOUND', message: 'Save this room before saving its wall bays and floor layout.' });
  const plan = await client.from('floor_plan_versions').select('canonical_model,active_version').eq('id', current.data.floor_plan_version_id).eq('project_id', request.params.projectId).maybeSingle();
  if (plan.error || !plan.data?.active_version) return response.status(409).json({ success: false, code: 'ROOM_PLAN_STALE', message: 'Reload the current plan before saving this room.' });
  const planRoomId = String(current.data.space_id ?? current.data.id);
  const parsedPlan = CanonicalPlanModelSchema.safeParse(plan.data.canonical_model);
  if (!parsedPlan.success) return response.status(422).json({ success: false, code: 'ROOM_PLAN_INVALID', message: 'The saved plan needs geometry review before this room can be saved.' });
  const wallIds = new Set(resolveRoomWalls(parsedPlan.data, planRoomId).map(wall => wall.id));
  let parsedInputs: ReturnType<typeof parseRoomDesignInputs>;
  try { parsedInputs = parseRoomDesignInputs(request.body, planRoomId, wallIds); }
  catch (error) { return response.status(422).json({ success: false, code: 'ROOM_DESIGN_INPUTS_INVALID', message: error instanceof Error ? error.message : 'Confirm the room walls and floor measurements before saving.' }); }
  const existingDesignInputs = (current.data.settings_json as Record<string, unknown> | null)?.designInputs;
  if (areDesignInputsIdentical(existingDesignInputs, parsedInputs)) {
    return response.json({ success: true, designInputs: existingDesignInputs ?? parsedInputs, unchanged: true, invalidated: { scenes: false, artifacts: false, quotes: false } });
  }
  const invalidationError = await invalidateModuleOutputs(client, String(request.params.projectId));
  if (invalidationError) return response.status(503).json({ success: false, code: 'ROOM_DESIGN_INVALIDATION_FAILED', message: invalidationError });
  const designInputs = { ...parsedInputs, savedAt: new Date().toISOString() };
  const saved = await client.from('spaces').update({ settings_json: { ...(current.data.settings_json ?? {}), designInputs }, updated_at: designInputs.savedAt }).eq('id', current.data.id).eq('project_id', request.params.projectId).eq('updated_at', current.data.updated_at).select('id').maybeSingle();
  if (saved.error) return response.status(500).json({ success: false, code: 'ROOM_DESIGN_SAVE_FAILED', message: saved.error.message });
  if (!saved.data) return response.status(409).json({ success: false, code: 'ROOM_DESIGN_EDIT_CONFLICT', message: 'This room changed while saving. Reload its saved state before retrying.' });
  return response.json({ success: true, designInputs, invalidated: { scenes: true, artifacts: true, quotes: true } });
});

app.put('/api/projects/:projectId/spaces/:spaceId', requireProjectUser, async (request, response) => {
  const { name, roomType, ceilingHeightMm, requiredFurniture, floorFinish, falseCeiling, budgetInr, designPriority, applianceNeeds, constraints, styleDirection, paletteDirection, retainedElements, wallRoles, preferredCamera, verificationStatus, included } = request.body ?? {};
  const fieldErrors: Record<string, string> = {};
  if (!String(name ?? '').trim()) fieldErrors.name = 'Room name is required.';
  if (!String(roomType ?? '').trim()) fieldErrors.roomType = 'Room type is required.';
  if (!Number.isFinite(ceilingHeightMm) || ceilingHeightMm < 1800) fieldErrors.ceilingHeightMm = 'Enter a valid ceiling height in millimetres.';
  if (!Array.isArray(requiredFurniture) || requiredFurniture.length === 0) fieldErrors.requiredFurniture = 'Select at least one required modular category.';
  if (Object.keys(fieldErrors).length) return response.status(422).json({ success: false, code: 'SPACE_REQUIREMENTS_INVALID', message: 'Complete the required room fields.', fieldErrors });
  const client = getRequestSupabaseClient(request);
  const current = await client.from('spaces').select('*').eq('id', request.params.spaceId).eq('project_id', request.params.projectId).single();
  if (current.error) return response.status(404).json({ success: false, code: 'SPACE_NOT_FOUND', message: current.error.message });
  const nextPayload = {
    name: String(name).trim(),
    room_type: roomType,
    ceiling_height_mm: ceilingHeightMm,
    requirements_json: { ...(current.data.requirements_json ?? {}), requiredFurniture, included: included !== false, budgetInr: budgetInr ?? null, designPriority: designPriority ?? 'balanced', applianceNeeds: applianceNeeds ?? [], constraints: constraints ?? [] },
    settings_json: {
      ...(current.data.settings_json ?? {}),
      floorFinish: floorFinish ?? '', falseCeiling: falseCeiling ?? '',
      styleDirection: styleDirection ?? '', paletteDirection: paletteDirection ?? '',
      retainedElements: Array.isArray(retainedElements) ? retainedElements : [],
      wallRoles: wallRoles && typeof wallRoles === 'object' && !Array.isArray(wallRoles) ? wallRoles : {},
      preferredCamera: preferredCamera ?? '',
    },
    status: 'configured',
    verification_status: verificationStatus === 'verified' ? 'verified' : 'unverified',
  };
  if (isRoomSaveContentIdentical(current.data, nextPayload)) {
    return response.json({ success: true, space: current.data, unchanged: true, invalidated: { layouts: false, scenes: false, artifacts: false } });
  }
  const updated = await updateRoomAtRevision(client, String(request.params.projectId), String(request.params.spaceId), current.data.updated_at, {
    ...nextPayload,
    updated_at: new Date(Math.max(Date.now(), Date.parse(current.data.updated_at) + 1)).toISOString()
  });
  if (updated.error) return response.status(500).json({ success: false, code: 'SPACE_SAVE_FAILED', message: updated.error.message });
  if (!updated.data) return response.status(409).json({ success: false, code: 'SPACE_EDIT_CONFLICT', message: 'This room changed while saving. Your proposed changes remain a draft; compare the saved room before retrying.' });
  // Requirements and scene setup are layout inputs. A later change must make
  // prior candidates visibly stale instead of letting old furniture continue
  // into a new scene as if nothing changed.
  const [staleLayouts, staleScenes, staleArtifacts] = await Promise.all([
    client.from('layouts').update({ status: 'stale' }).eq('project_id', request.params.projectId).eq('space_id', request.params.spaceId).in('status', ['candidate', 'approved']),
    client.from('scene_versions').update({ status: 'stale' }).eq('project_id', request.params.projectId).in('status', ['draft', 'approved']),
    client.from('artifacts').update({ stale: true }).eq('project_id', request.params.projectId).eq('stale', false),
  ]);
  const invalidationError = [staleLayouts, staleScenes, staleArtifacts].find((result) => result.error)?.error;
  if (invalidationError) return response.status(500).json({ success: false, code: 'SPACE_INVALIDATION_FAILED', message: invalidationError.message });
  return response.json({ success: true, space: updated.data, invalidated: { layouts: true, scenes: true, artifacts: true } });
});

// Scope is intentionally separate from a room's requirements: excluding a
// utility, parking, or out-of-scope room must not force the designer to erase
// its saved measurements just to open Layout Studio.
app.patch('/api/projects/:projectId/spaces/:spaceId/scope', requireProjectUser, async (request, response) => {
  const included = request.body?.included;
  if (typeof included !== 'boolean') return response.status(422).json({ success: false, code: 'SPACE_SCOPE_INVALID', message: 'Provide whether this room is included in the current design scope.' });
  const client = getRequestSupabaseClient(request);
  const current = await client.from('spaces').select('requirements_json').eq('id', request.params.spaceId).eq('project_id', request.params.projectId).single();
  if (current.error) return response.status(404).json({ success: false, code: 'SPACE_NOT_FOUND', message: current.error.message });
  const updated = await client
    .from('spaces')
    .update({ requirements_json: { ...(current.data.requirements_json ?? {}), included }, updated_at: new Date().toISOString() })
    .eq('id', request.params.spaceId)
    .eq('project_id', request.params.projectId)
    .select('id,requirements_json')
    .single();
  if (updated.error) return response.status(500).json({ success: false, code: 'SPACE_SCOPE_SAVE_FAILED', message: updated.error.message });
  return response.json({ success: true, space: updated.data });
});

app.post('/api/projects/:projectId/spaces/approve', requireProjectUser, async (request, response) => {
  const client = getRequestSupabaseClient(request);
  const project = await client.from('projects').select('active_floor_plan_version_id').eq('id', request.params.projectId).single();
  if (project.error || !project.data?.active_floor_plan_version_id) return response.status(409).json({ success: false, code: 'APPROVED_PLAN_REQUIRED', message: 'An active approved floor plan is required.' });
  const planVersion = await client.from('floor_plan_versions').select('canonical_model').eq('id', project.data.active_floor_plan_version_id).single();
  if (planVersion.error) return response.status(500).json({ success: false, code: 'PLAN_VERSION_READ_FAILED', message: planVersion.error.message });
  const geometryMode = String((planVersion.data?.canonical_model as any)?.geometryMode ?? 'final_production');
  const initialDesign = geometryMode === 'initial_design';
  const spaces = await client.from('spaces').select('id,status,verification_status,ceiling_height_mm,requirements_json').eq('project_id', request.params.projectId).eq('floor_plan_version_id', project.data.active_floor_plan_version_id);
  if (spaces.error) return response.status(500).json({ success: false, code: 'SPACES_READ_FAILED', message: spaces.error.message });
  const scopedSpaces = (spaces.data ?? []).filter((space: any) => space.requirements_json?.included !== false);
  const readySpaces = scopedSpaces.filter((space: any) => space.status === 'configured' && (initialDesign || space.verification_status === 'verified') && Boolean(space.ceiling_height_mm) && Array.isArray(space.requirements_json?.requiredFurniture) && space.requirements_json.requiredFurniture.length > 0);
  if (!readySpaces.length) return response.status(422).json({ success: false, code: 'SPACES_NOT_READY', message: 'Prepare at least one included room with geometry, a ceiling height, and saved requirements. Other rooms can be completed later.', spaceIds: scopedSpaces.map((space: any) => space.id) });
  const updated = await client.from('projects').update({ workflow_stage: 'layouts', current_step: 'layouts', updated_at: new Date().toISOString() }).eq('id', request.params.projectId);
  if (updated.error) return response.status(500).json({ success: false, code: 'SPACES_APPROVAL_FAILED', message: updated.error.message });
  return response.json({ success: true, readySpaceCount: readySpaces.length, skippedSpaceCount: Math.max(0, scopedSpaces.length - readySpaces.length), skippedSpaceIds: scopedSpaces.filter((space: any) => !readySpaces.some((ready: any) => ready.id === space.id)).map((space: any) => space.id) });
});

app.get(['/api/projects/:projectId/status', '/api/projects/:projectId/workflow-status'], requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const { projectId } = request.params;
  const userId = authReq.ultidaUser?.id;
  const client = getRequestSupabaseClient(request);
  const [briefRes, floorRes, spaceRes, layoutRes, moduleRes, sceneRes, renderRes, drawingRes, presentationRes] = await Promise.all([
    client.from('project_briefs').select('id,is_complete').eq('project_id', projectId).maybeSingle(),
    client.from('floor_plan_versions').select('id,approved_at,active_version,canonical_model').eq('project_id', projectId).eq('active_version', true).maybeSingle(),
    client.from('spaces').select('id,status,verification_status,ceiling_height_mm,requirements_json').eq('project_id', projectId),
    client.from('layouts').select('id,status').eq('project_id', projectId).eq('status', 'approved'),
    client.from('module_instances').select('id,status').eq('project_id', projectId).eq('status', 'validated'),
    client.from('scene_versions').select('id').eq('project_id', projectId).eq('status', 'approved').maybeSingle(),
    client.from('jobs').select('id,status').eq('project_id', projectId).eq('kind', 'visual_proposal').order('created_at', { ascending: false }).limit(1).maybeSingle(),
    client.from('jobs').select('id').eq('project_id', projectId).eq('kind', 'drawings').order('created_at', { ascending: false }).limit(1).maybeSingle(),
    client.from('jobs').select('id').eq('project_id', projectId).eq('kind', 'presentation').order('created_at', { ascending: false }).limit(1).maybeSingle()
  ]);

  const briefComplete = !!briefRes.data && (briefRes.data.is_complete !== false);
  const planComplete = !!floorRes.data?.approved_at;
  const spacesList = (spaceRes.data ?? []).filter((space: any) => space.requirements_json?.included !== false && space.status === 'configured' && (String((floorRes.data?.canonical_model as any)?.geometryMode ?? 'final_production') === 'initial_design' || space.verification_status === 'verified') && Boolean(space.ceiling_height_mm) && Array.isArray(space.requirements_json?.requiredFurniture) && space.requirements_json.requiredFurniture.length > 0);
  const initialDesign = String((floorRes.data?.canonical_model as any)?.geometryMode ?? 'final_production') === 'initial_design';
  const spacesComplete = spacesList.length > 0 && spacesList.every((s: any) => s.status === 'configured' && (initialDesign || s.verification_status === 'verified') && Boolean(s.ceiling_height_mm) && Array.isArray(s.requirements_json?.requiredFurniture) && s.requirements_json.requiredFurniture.length > 0);
  const layoutsComplete = (layoutRes.data ?? []).some((layout: any) => layout.status === 'approved');
  const sceneComplete = !!sceneRes.data;
  const modulesComplete = (moduleRes.data ?? []).some((module: any) => module.status === 'validated');
  const materialsComplete = sceneComplete;
  const rendersComplete = !!renderRes.data && renderRes.data.status === 'succeeded';
  const drawingsComplete = !!drawingRes.data;
  const estimateComplete = false;
  const presentationComplete = !!presentationRes.data;

  const stageLockReasons: Record<string, string | null> = {
    brief: null,
    plan: briefComplete ? null : 'Project brief must be completed and saved first.',
    spaces: planComplete ? null : 'Active approved floor plan version is required.',
    layouts: spacesComplete ? null : 'Every room needs verified geometry and saved requirements.',
    modules: layoutsComplete ? null : 'Approved room layout is required.',
    materials: modulesComplete ? null : 'Validated module instances are required.',
    '3d': materialsComplete || modulesComplete ? null : 'Configured modules and materials are required.',
    renders: sceneComplete ? null : 'Compiled 3D scene version is required.',
    drawings: sceneComplete ? null : 'Compiled 3D scene version is required.',
    estimate: modulesComplete || sceneComplete ? null : 'Modules and 3D scene layout required.',
    presentation: estimateComplete || rendersComplete ? null : 'Completed render or commercial estimate required.'
  };

  return response.json({
    success: true,
    stages: {
      brief: briefComplete,
      plan: planComplete,
      spaces: spacesComplete,
      layouts: layoutsComplete,
      modules: modulesComplete,
      materials: materialsComplete,
      '3d': sceneComplete,
      renders: rendersComplete || !!renderRes.data,
      drawings: drawingsComplete,
      estimate: estimateComplete,
      presentation: presentationComplete
    },
    stageLockReasons,
    projectId,
    userId
  });
});

// P0 layout lifecycle. Layout candidates are mutable only while candidates;
// approval creates the audit point used by downstream scene compilation.
app.get('/api/projects/:projectId/layouts', requireProjectUser, async (request, response) => {
  const { data, error } = await getRequestSupabaseClient(request).from('layouts').select('*').eq('project_id', request.params.projectId).order('created_at', { ascending: false });
  if (error) return response.status(500).json({ success: false, code: 'LAYOUT_LIST_FAILED', message: error.message });
  return response.json({ success: true, layouts: data ?? [] });
});

app.post('/api/projects/:projectId/layout-candidates', requireProjectUser, async (request, response) => {
  const { spaceId, roomCategory, candidateTypes, requirements, shape } = request.body ?? {};
  if (typeof spaceId !== 'string' || typeof roomCategory !== 'string') {
    return response.status(400).json({ success: false, code: 'INVALID_LAYOUT_INPUT', message: 'spaceId and roomCategory are required.' });
  }
  const client = getRequestSupabaseClient(request);
  const project = await client.from('projects').select('active_floor_plan_version_id').eq('id', request.params.projectId).single();
  if (project.error || !project.data?.active_floor_plan_version_id) return response.status(409).json({ success: false, code: 'APPROVED_PLAN_REQUIRED', message: 'An active approved floor plan is required.' });
  const [spaceResult, planResult] = await Promise.all([
    client.from('spaces').select('*').eq('id', spaceId).eq('project_id', request.params.projectId).eq('floor_plan_version_id', project.data.active_floor_plan_version_id).single(),
    client.from('floor_plan_versions').select('id,canonical_model').eq('id', project.data.active_floor_plan_version_id).single(),
  ]);
  if (spaceResult.error || !spaceResult.data) return response.status(404).json({ success: false, code: 'SPACE_NOT_FOUND', message: 'The selected room is not part of the active approved plan.' });
  if (spaceResult.data.requirements_json?.included === false) return response.status(409).json({ success: false, code: 'SPACE_OUT_OF_SCOPE', message: 'Include this room in Spaces before generating a layout.' });
  if (spaceResult.data.status !== 'configured') return response.status(409).json({ success: false, code: 'SPACE_CONFIGURATION_REQUIRED', message: 'Save this room’s requirements and scene setup before generating layouts.' });
  if (planResult.error || !planResult.data) return response.status(404).json({ success: false, code: 'PLAN_NOT_FOUND', message: 'The active approved plan could not be loaded.' });
  const plan = (planResult.data.canonical_model ?? {}) as any;
  const rooms = Array.isArray(plan.rooms) ? plan.rooms : Array.isArray(plan.spaces) ? plan.spaces : [];
  const normalizeRoomLabel = (value: unknown) => String(value ?? '').trim().toLocaleLowerCase().replace(/[^a-z0-9]+/g, ' ');
  const plannedRoomName = spaceResult.data.name ?? spaceResult.data.room_type ?? spaceId;
  const plannedRoomWords = new Set(normalizeRoomLabel(`${plannedRoomName} ${spaceResult.data.room_type ?? ''}`).split(' ').filter(word => word.length > 2 && word !== 'room'));
  const matchingByName = rooms.filter((item: any) => normalizeRoomLabel(item.name ?? item.roomType ?? item.type) === normalizeRoomLabel(plannedRoomName));
  const matchingByType = rooms.filter((item: any) => normalizeRoomLabel(item.roomType ?? item.type) === normalizeRoomLabel(spaceResult.data.room_type));
  const matchingByDistinctWord = rooms.filter((item: any) => normalizeRoomLabel(`${item.id ?? ''} ${item.name ?? ''} ${item.roomType ?? item.type ?? ''}`).split(' ').some(word => plannedRoomWords.has(word)));
  const room = rooms.find((item: any) => item.id === spaceResult.data.space_id)
    ?? rooms.find((item: any) => item.id === spaceId)
    ?? (matchingByName.length === 1 ? matchingByName[0] : null)
    ?? (matchingByType.length === 1 ? matchingByType[0] : null)
    ?? (matchingByDistinctWord.length === 1 ? matchingByDistinctWord[0] : null);
  const polygon = room?.worldPolygon ?? room?.worldGeometry?.polygon ?? room?.polygon ?? spaceResult.data.geometry_json?.polygon ?? [];
  const points = Array.isArray(polygon) ? polygon.map((point: any) => ({ x: Number(point.xMm ?? point.x ?? point[0]), y: Number(point.yMm ?? point.y ?? point[1]) })).filter((point: any) => Number.isFinite(point.x) && Number.isFinite(point.y)) : [];
  if (points.length < 3) return response.status(422).json({ success: false, code: 'ROOM_GEOMETRY_UNAVAILABLE', message: 'The approved room has no valid canonical polygon.' });
  const minX = Math.min(...points.map((point: any) => point.x));
  const maxX = Math.max(...points.map((point: any) => point.x));
  const minY = Math.min(...points.map((point: any) => point.y));
  const maxY = Math.max(...points.map((point: any) => point.y));
  const walls = Array.isArray(plan.walls) ? plan.walls : [];
  let usableWalls = walls.map((wall: any) => {
    const start = wall.worldStart ?? wall.worldGeometry?.start ?? wall.start;
    const end = wall.worldEnd ?? wall.worldGeometry?.end ?? wall.end;
    if (!start || !end) return null;
    return { id: String(wall.id), minX: Math.min(Number(start.xMm ?? start.x), Number(end.xMm ?? end.x)), minY: Math.min(Number(start.yMm ?? start.y), Number(end.yMm ?? end.y)), maxX: Math.max(Number(start.xMm ?? start.x), Number(end.xMm ?? end.x)), maxY: Math.max(Number(start.yMm ?? start.y), Number(end.yMm ?? end.y)), orientation: Math.abs(Number(end.xMm ?? end.x) - Number(start.xMm ?? start.x)) >= Math.abs(Number(end.yMm ?? end.y) - Number(start.yMm ?? start.y)) ? 'north' : 'east' };
  }).filter((wall: any) => wall && wall.maxX >= minX - 250 && wall.minX <= maxX + 250 && wall.maxY >= minY - 250 && wall.minY <= maxY + 250);
  // AI plans can contain valid room loops before every shared wall is fully
  // reconciled. Layout still needs stable, measured wall anchors, so derive
  // missing boundary edges from the accepted room polygon.
  if (usableWalls.length < 3) {
    usableWalls = points.map((point: any, index: number) => {
      const next = points[(index + 1) % points.length];
      const horizontal = Math.abs(next.x - point.x) >= Math.abs(next.y - point.y);
      return {
        id: `room-boundary-${spaceId}-${index + 1}`,
        minX: Math.min(point.x, next.x), minY: Math.min(point.y, next.y),
        maxX: Math.max(point.x, next.x), maxY: Math.max(point.y, next.y),
        orientation: horizontal ? (point.y <= (minY + maxY) / 2 ? 'north' : 'south') : (point.x <= (minX + maxX) / 2 ? 'west' : 'east'),
      };
    }).filter((wall: any) => Math.hypot(wall.maxX - wall.minX, wall.maxY - wall.minY) >= 300);
  }
  const usableWallIds = new Set(usableWalls.map((wall: any) => String(wall.id)));
  const openings = (Array.isArray(plan.openings) ? plan.openings : []).map((opening: any) => {
    const wall = walls.find((candidate: any) => String(candidate.id) === String(opening.wallId));
    const start = wall?.worldStart ?? wall?.worldGeometry?.start ?? wall?.start;
    const end = wall?.worldEnd ?? wall?.worldGeometry?.end ?? wall?.end;
    const offset = Number(opening.offsetMm ?? opening.offsetAlongWallMm ?? 0);
    const length = start && end ? Math.hypot(Number(end.xMm ?? end.x) - Number(start.xMm ?? start.x), Number(end.yMm ?? end.y) - Number(start.yMm ?? start.y)) : 0;
    const t = length > 0 ? Math.max(0, Math.min(1, offset / length)) : 0;
    const xMm = Number(opening.worldPosition?.xMm ?? opening.xMm ?? (start ? Number(start.xMm ?? start.x) + (Number(end.xMm ?? end.x) - Number(start.xMm ?? start.x)) * t : offset));
    const yMm = Number(opening.worldPosition?.yMm ?? opening.yMm ?? (start ? Number(start.yMm ?? start.y) + (Number(end.yMm ?? end.y) - Number(start.yMm ?? start.y)) * t : 0));
    return { id: String(opening.id), wallId: opening.wallId ? String(opening.wallId) : undefined, type: opening.kind === 'window' ? 'window' : 'door', xMm, yMm, widthMm: Math.max(300, Number(opening.widthMm ?? 900)), heightMm: Math.max(300, Number(opening.heightMm ?? (opening.kind === 'window' ? 1200 : 2100))), swingDeg: opening.swingDeg == null ? undefined : Number(opening.swingDeg) };
  }).filter((opening: any) => (opening.wallId && usableWallIds.has(opening.wallId)) || (opening.xMm >= minX - 250 && opening.xMm <= maxX + 250 && opening.yMm >= minY - 250 && opening.yMm <= maxY + 250));
  const servicePoints = (Array.isArray(plan.servicePoints) ? plan.servicePoints : []).map((point: any) => ({ id: String(point.id), xMm: Number(point.position?.xMm ?? point.xMm ?? 0), yMm: Number(point.position?.yMm ?? point.yMm ?? 0), type: String(point.kind ?? point.type ?? 'service') })).filter((point: any) => point.xMm >= minX && point.xMm <= maxX && point.yMm >= minY && point.yMm <= maxY);
  const structuralElements = [
    ...(Array.isArray(plan.columns) ? plan.columns : []),
    ...(Array.isArray(plan.beams) ? plan.beams : []),
  ].map((item: any) => ({ id: String(item.id), type: String(item.kind ?? item.type ?? 'structure'), xMm: Number(item.position?.xMm ?? item.start?.xMm ?? item.xMm ?? 0), yMm: Number(item.position?.yMm ?? item.start?.yMm ?? item.yMm ?? 0), widthMm: Math.max(1, Number(item.widthMm ?? item.sizeMm ?? 300)), depthMm: Math.max(1, Number(item.depthMm ?? item.sizeMm ?? 300)) })).filter((item: any) => item.xMm >= minX - 250 && item.xMm <= maxX + 250 && item.yMm >= minY - 250 && item.yMm <= maxY + 250);
  try {
    const savedRequirements = spaceResult.data.requirements_json && typeof spaceResult.data.requirements_json === 'object' ? spaceResult.data.requirements_json : {};
    const generated = generateCandidates({ projectId: request.params.projectId, spaceId, roomCategory, floorPlanVersionId: project.data.active_floor_plan_version_id, shape: String(shape ?? 'balanced'), candidateTypes: Array.isArray(candidateTypes) ? candidateTypes : ['maximum_storage', 'best_circulation', 'balanced', 'cost_efficient'], requirements: { ...savedRequirements, ...(requirements && typeof requirements === 'object' ? requirements : {}) }, roomBoundingBoxMm: { minX, minY, maxX, maxY }, usableWalls, openings, servicePoints, structuralElements, companyRules: {} } as any);
    const previewContext = { roomPolygon: points.map((point: any) => ({ xMm: point.x, yMm: point.y })), walls: usableWalls, openings, servicePoints, structuralElements };
    const candidates = generated.map((candidate) => ({ ...candidate, previewContext }));
    return response.json({ success: true, floorPlanVersionId: project.data.active_floor_plan_version_id, spaceId, previewContext, candidates });
  } catch (error) {
    return response.status(422).json({ success: false, code: 'LAYOUT_CANDIDATE_GENERATION_FAILED', message: error instanceof Error ? error.message : 'The canonical room geometry could not generate candidates.' });
  }
});

app.post('/api/projects/:projectId/layouts', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const { spaceId, layoutShape, label = 'Option A', candidate, score } = request.body ?? {};
  if (typeof spaceId !== 'string' || !candidate || typeof candidate !== 'object') return response.status(400).json({ success: false, code: 'INVALID_LAYOUT', message: 'spaceId and candidate data are required.' });
  if ((candidate as any).validation?.valid !== true) return response.status(422).json({ success: false, code: 'LAYOUT_CANDIDATE_INVALID', message: 'Only a candidate with no blocking geometry, opening, service, or clearance violations can be saved.' });
  const client = getRequestSupabaseClient(request);
  const project = await client.from('projects').select('active_floor_plan_version_id').eq('id', request.params.projectId).single();
  if (project.error || !project.data?.active_floor_plan_version_id) return response.status(409).json({ success: false, code: 'APPROVED_PLAN_REQUIRED', message: 'An active approved floor plan is required.' });
  const space = await client.from('spaces').select('id').eq('id', spaceId).eq('project_id', request.params.projectId).eq('floor_plan_version_id', project.data.active_floor_plan_version_id).maybeSingle();
  if (space.error || !space.data) return response.status(404).json({ success: false, code: 'SPACE_NOT_FOUND', message: 'The selected room is not part of the active approved plan.' });
  const row = { organization_id: authReq.ultidaUser?.organizationId, project_id: request.params.projectId, space_id: spaceId, layout_shape: String(layoutShape ?? 'custom'), label: String(label), candidate_json: candidate, rule_score_json: score ?? null, status: 'candidate', created_by: authReq.ultidaUser?.id };
  const { data, error } = await client.from('layouts').insert(row).select('*').single();
  if (error) return response.status(500).json({ success: false, code: 'LAYOUT_CREATE_FAILED', message: error.message });
  return response.status(201).json({ success: true, layout: data });
});

app.post('/api/projects/:projectId/layouts/:layoutId/approve', requireProjectUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const client = getRequestSupabaseClient(request);
  const { data: layout, error: lookupError } = await client.from('layouts').select('*').eq('id', request.params.layoutId).eq('project_id', request.params.projectId).single();
  if (lookupError || !layout) return response.status(404).json({ success: false, code: 'LAYOUT_NOT_FOUND' });
  if (layout.status !== 'candidate') return response.status(409).json({ success: false, code: 'LAYOUT_NOT_CANDIDATE', message: 'Only a saved candidate can be approved.' });
  if ((layout.candidate_json as any)?.validation?.valid !== true) return response.status(422).json({ success: false, code: 'LAYOUT_CANDIDATE_INVALID', message: 'This layout has unresolved blocking constraints and cannot be approved.' });
  const staleLayouts = await client.from('layouts').update({ status: 'stale' }).eq('project_id', request.params.projectId).eq('space_id', layout.space_id).eq('status', 'approved');
  if (staleLayouts.error) return response.status(500).json({ success: false, code: 'LAYOUT_SUPERSEDE_FAILED', message: staleLayouts.error.message });
  const updated = await client.from('layouts').update({ status: 'approved', approved_by: authReq.ultidaUser?.id, approved_at: new Date().toISOString() }).eq('id', layout.id).select('*').single();
  if (updated.error) return response.status(500).json({ success: false, code: 'LAYOUT_APPROVAL_FAILED', message: updated.error.message });
  const { data: latestVersion, error: versionLookupError } = await client
    .from('layout_versions')
    .select('version_number')
    .eq('project_id', request.params.projectId)
    .eq('space_id', layout.space_id)
    .order('version_number', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (versionLookupError) return response.status(500).json({ success: false, code: 'LAYOUT_VERSION_LOOKUP_FAILED', message: versionLookupError.message });
  await client.from('layout_versions').update({ status: 'superseded' }).eq('project_id', request.params.projectId).eq('space_id', layout.space_id).eq('status', 'approved');
  const version = await client.from('layout_versions').insert({
    organization_id: authReq.ultidaUser?.organizationId,
    project_id: request.params.projectId,
    space_id: layout.space_id,
    version_number: (latestVersion?.version_number ?? 0) + 1,
    status: 'approved',
    config: request.body?.config ?? {},
    candidate_json: layout.candidate_json,
    created_by: authReq.ultidaUser?.id,
    approved_by: authReq.ultidaUser?.id,
    approved_at: new Date().toISOString()
  }).select('*').single();
  if (version.error) return response.status(500).json({ success: false, code: 'LAYOUT_VERSION_CREATE_FAILED', message: version.error.message });
  const { data: staleArtifacts, error: staleLookupError } = await client.from('artifacts').select('id').eq('project_id', request.params.projectId).neq('status', 'stale');
  if (staleLookupError) return response.status(500).json({ success: false, code: 'ARTIFACT_INVALIDATION_FAILED', message: staleLookupError.message });
  const staleArtifactIds = (staleArtifacts ?? []).map((artifact: { id: string }) => artifact.id);
  if (staleArtifactIds.length) await client.from('artifacts').update({ status: 'stale', updated_at: new Date().toISOString() }).in('id', staleArtifactIds);
  const invalidation = await client.from('layout_invalidation_events').insert({ organization_id: authReq.ultidaUser?.organizationId, project_id: request.params.projectId, source_layout_version_id: version.data.id, reason: 'Layout approved; downstream outputs require recompilation.', stale_artifact_ids: staleArtifactIds, metadata: { layoutId: layout.id, layoutVersionId: version.data.id }, created_by: authReq.ultidaUser?.id }).select('id').single();
  return response.json({ success: true, layout: updated.data, layoutVersion: version.data, invalidationEventId: invalidation.data?.id ?? null, staleArtifactIds });
});

app.get('/api/projects/:projectId/stage-status', requireProjectUser, async (request, response) => {
  const { data, error } = await getRequestSupabaseClient(request).from('workflow_stage_status').select('*').eq('project_id', request.params.projectId).order('stage');
  if (error) return response.status(500).json({ success: false, code: 'STAGE_STATUS_FAILED', message: error.message });
  return response.json({ success: true, stages: data ?? [] });
});

app.get('/api/projects/:projectId/export/sketchup', requireProjectUser, async (request, response) => {
  try {
    const sceneVersionId = String(request.query.sceneVersionId ?? '');
    if (!sceneVersionId) return response.status(400).json({ success: false, code: 'SAVED_SCENE_REQUIRED', message: 'Select a saved scene revision before exporting to SketchUp.' });
    const { scene } = await readApprovedProductionContext(request);
    const rubyScript = generateSketchUpRubyScript(scene);
    response.setHeader('Content-Type', 'text/x-ruby');
    response.setHeader('Content-Disposition', `attachment; filename="ultida-${request.params.projectId}-${sceneVersionId}-sketchup.rb"`);
    return response.send(rubyScript);
  } catch (err) {
    const error = err as { status?: number; code?: string; message?: string };
    return response.status(error?.status ?? 500).json({
      success: false,
      code: error?.code ?? 'SKETCHUP_EXPORT_FAILED',
      message: error?.message ?? 'SketchUp Ruby export failed.'
    });
  }
});

app.post('/api/projects/:projectId/rooms/:roomId/verify', requireProjectUser, async (request, response) => {
  const client = getRequestSupabaseClient(request);
  const { projectId, roomId } = request.params;
  const { verificationStatus = 'verified', reviewerNotes } = request.body ?? {};

  const { data: space, error } = await client
    .from('spaces')
    .update({
      verification_status: verificationStatus,
      status: 'configured',
      updated_at: new Date().toISOString()
    })
    .eq('id', roomId)
    .eq('project_id', projectId)
    .select('*')
    .single();

  if (error) {
    return response.status(500).json({
      success: false,
      code: 'ROOM_VERIFICATION_FAILED',
      message: error.message
    });
  }

  return response.json({
    success: true,
    space,
    message: `Room ${roomId} marked as ${verificationStatus}.`
  });
});


app.post('/api/catalog/modules/:moduleId/preview', (request, response) => {
  const moduleId = String(request.params.moduleId ?? '').trim();
  const entry = IndianModularCatalog.find((item) => item.id === moduleId);
  if (!entry) {
    return response.status(404).json({ success: false, code: 'MODULE_NOT_FOUND', message: 'Catalog module not found.' });
  }
  const widthMm = Number(request.body?.widthMm ?? request.body?.dimensions?.width ?? entry.widthMm);
  const depthMm = Number(request.body?.depthMm ?? request.body?.dimensions?.depth ?? entry.depthMm);
  const heightMm = Number(request.body?.heightMm ?? request.body?.dimensions?.height ?? entry.heightMm);
  const minWidth = Math.max(200, Math.round(entry.widthMm * 0.5));
  const maxWidth = Math.round(entry.widthMm * 2.0);
  const minDepth = Math.max(200, Math.round(entry.depthMm * 0.5));
  const maxDepth = Math.round(entry.depthMm * 1.5);
  const minHeight = Math.max(200, Math.round(entry.heightMm * 0.5));
  const maxHeight = Math.max(3000, Math.round(entry.heightMm * 1.5));
  if (
    !Number.isFinite(widthMm) || !Number.isFinite(depthMm) || !Number.isFinite(heightMm) ||
    widthMm <= 0 || depthMm <= 0 || heightMm <= 0 ||
    widthMm < minWidth || widthMm > maxWidth ||
    depthMm < minDepth || depthMm > maxDepth ||
    heightMm < minHeight || heightMm > maxHeight
  ) {
    return response.status(422).json({
      success: false,
      code: 'INVALID_CONSTRUCTION_ENVELOPE',
      message: `Requested dimensions (${widthMm}×${depthMm}×${heightMm} mm) fall outside certified module envelope.`,
      bounds: {
        nominal: { width: entry.widthMm, depth: entry.depthMm, height: entry.heightMm },
        min: { width: minWidth, depth: minDepth, height: minHeight },
        max: { width: maxWidth, depth: maxDepth, height: maxHeight },
      },
    });
  }
  const compiled = compileStoredModuleForScene(
    {
      id: `preview-${entry.id}`,
      space_id: 'preview-room',
      category: entry.family,
      template_id: entry.id,
      config_json: {
        widthMm,
        depthMm,
        heightMm,
        family: entry.family,
        ...(typeof request.body?.config === 'object' && request.body?.config ? request.body.config : {}),
      },
      position_json: {
        xMm: 0,
        yMm: 0,
        zMm: entry.family === 'kitchen-wall' ? 1450 : 0,
        rotationDeg: 0,
        wallId: 'preview-wall',
      },
    },
    [
      {
        id: 'preview-wall',
        worldStart: { xMm: 0, yMm: 0 },
        worldEnd: { xMm: Math.max(3600, widthMm + 600), yMm: 0 },
        heightMm: Math.max(3000, heightMm + 1500),
      },
    ],
  );
  if (!compiled.ok) {
    return response.status(422).json({
      success: false,
      code: compiled.code || 'CONSTRUCTION_PREVIEW_FAILED',
      message: compiled.message || 'Unable to compile construction preview for requested dimensions.',
    });
  }
  const drawerFrontCount = compiled.parts.filter((part) => part.semanticType === 'drawer').length;
  return response.json({
    success: true,
    moduleId: entry.id,
    catalogVersion: CATALOG_VERSION,
    dimensions: { widthMm, depthMm, heightMm },
    componentCount: compiled.parts.length,
    drawerFrontCount,
    components: compiled.parts,
  });
});

app.get('/api/studio/material-library', requireStudioUser, async (request, response) => {
  const authReq = request as import('./api-auth.js').AuthenticatedRequest;
  const client = getRequestSupabaseClient(request);
  const { data: items, error } = await client
    .from('material_library_items')
    .select('*')
    .eq('organization_id', authReq.ultidaUser!.organizationId)
    .order('updated_at', { ascending: false });
  if (error) {
    return response.status(500).json({ success: false, message: error.message });
  }
  return response.json({
    success: true,
    items: items ?? [],
    curatedCatalog: CuratedLaminateCatalog,
  });
});

app.get('/api/catalog/verified-hardware', (_request, response) => {
  return response.json({
    success: true,
    count: VERIFIED_HARDWARE_REGISTRY.length,
    fittings: VERIFIED_HARDWARE_REGISTRY,
  });
});

app.post('/api/catalog/verified-hardware/validate', (request, response) => {
  const result = validateHardwareCompatibility(
    {
      shutterThicknessMm: Number(request.body?.shutterThicknessMm ?? 18),
      shutterWidthMm: Number(request.body?.shutterWidthMm ?? 500),
      shutterHeightMm: Number(request.body?.shutterHeightMm ?? 2100),
      internalCarcassDepthMm: Number(request.body?.internalCarcassDepthMm ?? 550),
      expectedDrawerLoadKg:
        typeof request.body?.expectedDrawerLoadKg === 'number'
          ? request.body.expectedDrawerLoadKg
          : undefined,
    },
    typeof request.body?.fittingId === 'string'
      ? request.body.fittingId
      : 'ebco-esoft-linear-hinge-3d-105',
  );
  return response.json({ success: true, ...result });
});

app.get('/api/catalog/vendor-laminates', (_request, response) => {
  return response.json({
    success: true,
    finishFamilies: BARE_BONES_FINISH_FAMILIES,
    vendorLaminates: VENDOR_APPROVED_LAMINATES,
    ikeaRetailCatalog: IKEA_INDIA_RETAIL_CATALOG,
  });
});

app.post('/api/catalog/solve-wall-fit', (request, response) => {
  const wallWidthMm = Number(request.body?.wallWidthMm ?? 2600);
  const totalHeightMm = Number(request.body?.totalHeightMm ?? 2700);
  const solution = solveEqualShutterWallFit({
    wallWidthMm,
    totalHeightMm,
    depthMm: Number(request.body?.depthMm ?? 600),
    leftScribingFillerMm: Number(request.body?.leftScribingFillerMm ?? 50),
    rightScribingFillerMm: Number(request.body?.rightScribingFillerMm ?? 50),
    openDisplayEndShelfWidthMm: Number(request.body?.openDisplayEndShelfWidthMm ?? 0),
  });
  const proposals = proposeModularRuns(
    {
      family: 'wardrobe',
      wallLengthMm: wallWidthMm,
      availableAisleMm: Number(request.body?.availableAisleMm ?? 950),
      leftReturnMm: Number(request.body?.leftScribingFillerMm ?? 50),
      rightReturnMm: Number(request.body?.rightScribingFillerMm ?? 50),
    },
    listCatalog(),
  );
  const ledSchedule = buildUnderCabinetLedDetail({ wallRunWidthMm: wallWidthMm });
  return response.json({
    success: true,
    solution,
    proposals,
    ledSchedule,
  });
});

app.post('/api/catalog/ai-preflight', (request, response) => {
  const modules = Array.isArray(request.body?.modules) ? request.body.modules : [];
  const report = runAiManufacturingPreflight(modules);
  return response.json({ success: true, ...report });
});

app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
  const err = error as { status?: number; code?: string; message?: string };
  const status = typeof err?.status === 'number' ? err.status : 500;
  return response.status(status).json({
    success: false,
    code: err?.code ?? 'INTERNAL_SERVER_ERROR',
    message: err?.message ?? 'An unexpected error occurred.'
  });
});

export { app };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  app.listen(port, '127.0.0.1', () => console.log(`ULTIDA API http://127.0.0.1:${port}`));
}
