import { createHash } from 'node:crypto';
import type { Express, Request } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { requireProjectUser, requireStudioUser, type AuthenticatedRequest } from './api-auth.js';

export const PipelineTaskStatusSchema = z.enum([
  'Pending',
  'In progress',
  'Waiting for client',
  'Revision needed',
  'Approved',
  'Complete',
]);

export const PipelineStageSchema = z.enum([
  'brief',
  'plan',
  'spaces',
  '3d',
  'drawings',
  'estimate',
  'laminate',
  'final',
  'production',
]);

export const PipelineTaskPrioritySchema = z.enum(['high', 'medium', 'low']);

export const PipelineTaskSchema = z.object({
  id: z.string().min(1).max(120),
  projectId: z.string().min(1).max(120),
  roomId: z.string().max(120).nullable().optional(),
  roomName: z.string().max(140).nullable().optional(),
  title: z.string().min(1).max(240),
  stage: PipelineStageSchema,
  status: PipelineTaskStatusSchema.default('Pending'),
  owner: z.string().min(1).max(140),
  nextAction: z.string().max(400).default(''),
  dependencies: z.array(z.string().max(120)).max(24).default([]),
  assumptions: z.string().max(600).default(''),
  missingInformation: z.string().max(600).default(''),
  priority: PipelineTaskPrioritySchema.default('medium'),
  estimatedMinutes: z.number().int().min(0).max(2400).nullable().optional(),
  dueDate: z.string().max(40).nullable().optional(),
  completedAt: z.string().max(40).nullable().optional(),
  approvedBy: z.string().max(140).nullable().optional(),
  approvedAt: z.string().max(40).nullable().optional(),
  decisionNotes: z.string().max(600).default(''),
  updatedAt: z.string().max(40),
});

export const PipelineFileItemSchema = z.object({
  id: z.string().min(1).max(120),
  projectId: z.string().min(1).max(120),
  roomId: z.string().max(120).nullable().optional(),
  roomName: z.string().max(140).nullable().optional(),
  title: z.string().min(1).max(240),
  category: z.enum([
    'Floor Plan',
    'Site Survey',
    '3D Render',
    'Working Drawing',
    'Cutlist / BOQ',
    'Client Approval',
    'Reference / Moodboard',
  ]),
  revision: z.string().min(1).max(40).default('REV-1'),
  familyId: z.string().uuid().optional(),
  parentId: z.string().max(120).optional(),
  sequence: z.number().int().positive().optional(),
  roundId: z.string().uuid().optional(),
  round: z.string().trim().min(1).max(80).optional(),
  nextAction: z.string().trim().min(1).max(400).optional(),
  nextActionHistory: z.array(z.object({
    action: z.string().max(400),
    changedAt: z.string().max(40),
    authorId: z.string().optional(),
  })).optional(),
  originalName: z.string().max(255).optional(),
  authorId: z.string().optional(),
  renderSource: z.object({
    artifactId: z.string(),
    sceneVersionId: z.string(),
    jobId: z.string().optional(),
    cameraId: z.string().optional(),
  }).optional(),

  sourceType: z.enum(['uploaded_file', 'external_drive_link']),
  externalUrl: z.string().url().max(1000).nullable().optional(),
  assetId: z.string().max(120).nullable().optional(),
  storagePath: z.string().max(500).nullable().optional(),
  mimeType: z.string().max(120).nullable().optional(),
  owner: z.string().min(1).max(140),
  notes: z.string().max(1000).default(''),
  approvalStatus: z.enum(['Draft', 'Pending Review', 'Approved', 'Superseded']).default('Draft'),
  reviewHistory: z.array(z.object({
    status: z.enum(['Draft', 'Pending Review', 'Approved', 'Superseded']),
    actorId: z.string().nullable(),
    at: z.string().nullable(),
    notes: z.string().max(600),
  })).optional(),
  approvedBy: z.string().max(140).nullable().optional(),
  approvedAt: z.string().max(40).nullable().optional(),
  decisionNotes: z.string().max(600).default(''),
  createdAt: z.string().max(40),
  updatedAt: z.string().max(40),
});

function deterministicFamilyId(id: string) {
  const hex = createHash('sha256').update(id).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type PipelineTask = z.infer<typeof PipelineTaskSchema>;
export type PipelineFileItem = z.infer<typeof PipelineFileItemSchema>;

function reviewRounds(files: PipelineFileItem[]) {
  const rounds = new Map<string, { id: string; name: string; fileIds: string[] }>();
  for (const file of files) {
    if (!file.roundId || !file.round) continue;
    const round = rounds.get(file.roundId) ?? { id: file.roundId, name: file.round, fileIds: [] };
    round.fileIds.push(file.id);
    rounds.set(round.id, round);
  }
  return [...rounds.values()];
}

export type ProjectPipelineDocument = {
  version: number;
  updatedAt: string;
  tasks: PipelineTask[];
  files: PipelineFileItem[];
  rounds: ReturnType<typeof reviewRounds>;
};

const SaveProjectPipelineSchema = z.object({
  expectedVersion: z.number().int().min(0),
  tasks: z.array(PipelineTaskSchema).max(300),
  files: z.array(PipelineFileItemSchema).max(300),
});

export function buildDefaultPipelineTasks(
  projectId: string,
  projectName: string,
  assignedDesigner: string,
  spaces: Array<{ id: string; name?: string | null; room_type?: string | null }>,
): PipelineTask[] {
  const now = new Date().toISOString();
  const owner = assignedDesigner?.trim() || 'Lead Designer';
  const baseTasks: PipelineTask[] = [
    {
      id: `${projectId}-task-brief`,
      projectId,
      roomId: null,
      roomName: 'All Rooms',
      title: `Confirm client brief, budget ceiling & site ceiling datum (${projectName})`,
      stage: 'brief',
      status: 'Pending',
      owner,
      nextAction: 'Verify site ceiling height (default 2700 mm unless overridden) and room scope with client.',
      dependencies: [],
      assumptions: '2700 mm standard ceiling height until site laser measurement is uploaded.',
      missingInformation: 'Signed client scope confirmation and electrical/plumbing service points.',
      priority: 'high',
      estimatedMinutes: 30,
      dueDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      completedAt: null,
      approvedBy: null,
      approvedAt: null,
      decisionNotes: '',
      updatedAt: now,
    },
    {
      id: `${projectId}-task-plan`,
      projectId,
      roomId: null,
      roomName: 'Floor Plan',
      title: 'Calibrate floor plan scale & verify wall openings',
      stage: 'plan',
      status: 'Pending',
      owner,
      nextAction: 'Confirm 2-point reference dimension in millimetres and inspect doors/windows.',
      dependencies: [`${projectId}-task-brief`],
      assumptions: 'Internal partitions 115 mm / external walls 230 mm where unmeasured.',
      missingInformation: 'Site beam drop depths and window sill heights.',
      priority: 'high',
      estimatedMinutes: 45,
      dueDate: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10),
      completedAt: null,
      approvedBy: null,
      approvedAt: null,
      decisionNotes: '',
      updatedAt: now,
    },
  ];

  for (const space of spaces.slice(0, 6)) {
    const rName = space.name || space.room_type || 'Room';
    baseTasks.push({
      id: `${projectId}-task-spaces-${space.id}`,
      projectId,
      roomId: space.id,
      roomName: rName,
      title: `Place modular cabinetry & verify scribing fillers in ${rName}`,
      stage: 'spaces',
      status: 'Pending',
      owner,
      nextAction: `Select catalog modules for ${rName}, check 50 mm fillers, and save room layout.`,
      dependencies: [`${projectId}-task-plan`],
      assumptions: '18 mm BWP/HDHMR carcass, 100 mm skirting, 20 mm top dummy.',
      missingInformation: '',
      priority: 'medium',
      estimatedMinutes: 40,
      dueDate: new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10),
      completedAt: null,
      approvedBy: null,
      approvedAt: null,
      decisionNotes: '',
      updatedAt: now,
    });
  }

  baseTasks.push(
    {
      id: `${projectId}-task-3d`,
      projectId,
      roomId: null,
      roomName: 'All Rooms',
      title: 'Compile 3D scene & review material laminate assignments',
      stage: '3d',
      status: 'Pending',
      owner,
      nextAction: 'Compile approved room layouts into scene.v1 and verify shutter/carcass laminates.',
      dependencies: [`${projectId}-task-plan`],
      assumptions: 'Front elevations show finished shutters; no exposed raw carcass edges.',
      missingInformation: 'Client finish code sign-off.',
      priority: 'medium',
      estimatedMinutes: 35,
      dueDate: new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10),
      completedAt: null,
      approvedBy: null,
      approvedAt: null,
      decisionNotes: '',
      updatedAt: now,
    },
    {
      id: `${projectId}-task-drawings`,
      projectId,
      roomId: null,
      roomName: 'Factory Production',
      title: 'Generate W06 panel schedule, edge-band deductions & beam-saw exports',
      stage: 'drawings',
      status: 'Pending',
      owner,
      nextAction: 'Verify cutlist grain lock and export Homag .ptx / Biesse .xml after layout approval.',
      dependencies: [`${projectId}-task-3d`],
      assumptions: '2.0 mm PVC edge-band on shutters, 0.8 mm on carcass edges.',
      missingInformation: '',
      priority: 'low',
      estimatedMinutes: 30,
      dueDate: new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10),
      completedAt: null,
      approvedBy: null,
      approvedAt: null,
      decisionNotes: '',
      updatedAt: now,
    },
  );

  return baseTasks;
}

export function normalizePipelineDocument(
  raw: unknown,
  projectId: string,
  projectName: string,
  assignedDesigner: string,
  spaces: Array<{ id: string; name?: string | null; room_type?: string | null }>,
): ProjectPipelineDocument {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawPipeline = obj.pipeline && typeof obj.pipeline === 'object' ? (obj.pipeline as Record<string, unknown>) : obj;
  const version = typeof rawPipeline.version === 'number' && Number.isInteger(rawPipeline.version) && rawPipeline.version >= 0
    ? rawPipeline.version
    : 0;
  const updatedAt = typeof rawPipeline.updatedAt === 'string' && rawPipeline.updatedAt
    ? rawPipeline.updatedAt
    : new Date().toISOString();

  const parsedTasks = Array.isArray(rawPipeline.tasks)
    ? rawPipeline.tasks
        .map((t) => PipelineTaskSchema.safeParse(t))
        .filter((r): r is { success: true; data: PipelineTask } => r.success)
        .map((r) => r.data)
    : [];

  const parsedFiles = Array.isArray(rawPipeline.files)
    ? rawPipeline.files
        .map((f) => PipelineFileItemSchema.safeParse(f))
        .filter((r): r is { success: true; data: PipelineFileItem } => r.success)
        .map((r) => r.data)
    : [];

  const tasks = parsedTasks.length > 0
    ? parsedTasks
    : buildDefaultPipelineTasks(projectId, projectName, assignedDesigner, spaces);

  const files = parsedFiles.map(file => ({ ...file, familyId: file.familyId ?? deterministicFamilyId(file.id),
    roundId: file.round ? file.roundId ?? deterministicFamilyId(JSON.stringify([projectId, file.id, 'round'])) : undefined }));
  return {
    version,
    updatedAt,
    tasks,
    files, rounds: reviewRounds(files),
  };
}

export function registerPipelineRoutes(
  app: Express,
  getClient: (request: Request) => SupabaseClient,
  getWriteClient: (request: Request) => SupabaseClient,
) {
  // Studio-wide pipeline & daily session planner across all active organization projects
  app.get('/api/studio/pipeline', requireStudioUser, async (request, response) => {
    const authReq = request as AuthenticatedRequest;
    const client = getClient(request);
    const orgId = authReq.ultidaUser!.organizationId;

    const projectsRes = await client
      .from('projects')
      .select('id,name,client_name,workflow_stage,project_status,assigned_designer,delivery_records,updated_at')
      .eq('organization_id', orgId)
      .neq('project_status', 'archived')
      .order('updated_at', { ascending: false })
      .limit(50);

    if (projectsRes.error) {
      return response.status(500).json({
        success: false,
        code: 'STUDIO_PIPELINE_LOAD_FAILED',
        message: projectsRes.error.message,
      });
    }

    const projects = projectsRes.data ?? [];
    const projectIds = projects.map((p: any) => String(p.id));
    const spacesRes = projectIds.length
      ? await client.from('spaces').select('id,project_id,name,room_type,ceiling_height_mm,status').in('project_id', projectIds)
      : { data: [], error: null };

    const spacesByProject = new Map<string, Array<{ id: string; name?: string | null; room_type?: string | null }>>();
    for (const sp of spacesRes.data ?? []) {
      const pid = String((sp as any).project_id);
      if (!spacesByProject.has(pid)) spacesByProject.set(pid, []);
      spacesByProject.get(pid)!.push(sp as any);
    }

    const summaries = projects.map((proj: any) => {
      const pid = String(proj.id);
      const spaces = spacesByProject.get(pid) ?? [];
      const doc = normalizePipelineDocument(
        proj.delivery_records,
        pid,
        String(proj.name || 'Untitled Project'),
        String(proj.assigned_designer || ''),
        spaces,
      );
      return {
        projectId: pid,
        projectName: String(proj.name || 'Untitled Project'),
        clientName: String(proj.client_name || ''),
        workflowStage: String(proj.workflow_stage || 'brief'),
        assignedDesigner: String(proj.assigned_designer || 'Lead Designer'),
        rooms: spaces.map((s) => ({ id: s.id, name: s.name || s.room_type || 'Room', roomType: s.room_type || 'living' })),
        pipeline: doc,
      };
    });

    return response.json({
      success: true,
      projects: summaries,
      note: 'Pipeline records track studio tasks, revisions, and links. Saving pipeline items never silently approves geometry or production.',
    });
  });

  // Single-project pipeline, rooms, reference files, and revision history
  app.get('/api/projects/:projectId/pipeline', requireProjectUser, async (request, response) => {
    const projectId = String(request.params.projectId);
    const client = getClient(request);

    const projRes = await client
      .from('projects')
      .select('id,name,client_name,workflow_stage,project_status,assigned_designer,delivery_records,updated_at')
      .eq('id', projectId)
      .maybeSingle();

    if (projRes.error || !projRes.data) {
      return response.status(projRes.error ? 500 : 404).json({
        success: false,
        code: 'PROJECT_PIPELINE_NOT_FOUND',
        message: projRes.error?.message ?? 'Project not found.',
      });
    }

    const [spacesRes, scenesRes, plansRes, assetsRes] = await Promise.all([
      client.from('spaces').select('id,space_id,name,room_type,ceiling_height_mm,status').eq('project_id', projectId),
      client.from('scene_versions').select('id,version_number,status,created_at,change_reason').eq('project_id', projectId).order('version_number', { ascending: false }).limit(10),
      client.from('floor_plan_versions').select('id,version_number,status,review_status,approved_at,created_at').eq('project_id', projectId).order('version_number', { ascending: false }).limit(10),
      client.from('project_assets').select('id,kind,storage_path,metadata,created_at').eq('project_id', projectId).order('created_at', { ascending: false }).limit(100),
    ]);

    const spaces = (spacesRes.data ?? []) as Array<{ id: string; space_id?: string; name?: string | null; room_type?: string | null; ceiling_height_mm?: number | null; status?: string | null }>;
    const doc = normalizePipelineDocument(
      projRes.data.delivery_records,
      projectId,
      String(projRes.data.name || 'Untitled Project'),
      String(projRes.data.assigned_designer || ''),
      spaces,
    );

    return response.json({
      success: true,
      project: {
        id: String(projRes.data.id),
        name: String(projRes.data.name || 'Untitled Project'),
        clientName: String(projRes.data.client_name || ''),
        workflowStage: String(projRes.data.workflow_stage || 'brief'),
        assignedDesigner: String(projRes.data.assigned_designer || 'Lead Designer'),
      },
      rooms: spaces.map((s) => ({
        id: s.id,
        name: s.name || s.room_type || 'Room',
        roomType: s.room_type || 'living',
        ceilingHeightMm: s.ceiling_height_mm ?? 2700,
        status: s.status ?? 'pending',
      })),
      assets: (assetsRes.data ?? []).map(asset => {
        const room = asset.kind === 'render' && typeof asset.metadata?.prompt?.roomId === 'string'
          ? spaces.filter(space => [space.id, space.space_id].includes(asset.metadata.prompt.roomId)) : [];
        const matched = room.length === 1 ? room[0] : null;
        const name = asset.kind === 'render'
          ? [matched?.name, asset.metadata?.provider === 'ultida-scene-preview' ? '3D preview' : 'Render', asset.created_at?.slice(0, 10)].filter(Boolean).join(' · ')
          : asset.metadata?.originalName ?? asset.storage_path?.split('/').pop() ?? asset.kind;
        return { id: asset.id, kind: asset.kind, name, roomId: matched?.id };
      }),
      planVersions: plansRes.data ?? [],
      sceneVersions: scenesRes.data ?? [],
      pipeline: doc,
      authorityGuarantee: 'Saving tasks, files, or external Drive links never automatically approves floor plans, layouts, 3D scenes, or production cutlists.',
    });
  });

  app.get('/api/projects/:projectId/pipeline/files/:fileId/download', requireProjectUser, async (request, response) => {
    const projectId = String(request.params.projectId);
    const client = getClient(request);
    const project = await client.from('projects').select('delivery_records').eq('id', projectId).maybeSingle();
    if (project.error || !project.data) return response.status(404).json({ message: 'Project could not be loaded.' });
    const pipeline = normalizePipelineDocument(project.data.delivery_records, projectId, '', '', []);
    const file = pipeline.files.find(item => item.id === request.params.fileId);
    if (!file?.assetId || file.sourceType !== 'uploaded_file') return response.status(404).json({ message: 'No private file is linked to this version.' });
    const asset = await client.from('project_assets').select('storage_path').eq('project_id', projectId).eq('id', file.assetId).maybeSingle();
    if (asset.error || !asset.data) return response.status(404).json({ message: 'The saved asset could not be found.' });
    const signed = await client.storage.from('project-assets').createSignedUrl(asset.data.storage_path, 300, { download: file.originalName || true });
    if (signed.error) return response.status(503).json({ message: 'The private download link could not be created. Try again.' });
    return response.json({ url: signed.data.signedUrl });
  });

  // Optimistic-concurrency save for project pipeline tasks & file/link revisions
  app.put('/api/projects/:projectId/pipeline', requireProjectUser, async (request, response) => {
    const projectId = String(request.params.projectId);
    const parsed = SaveProjectPipelineSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return response.status(422).json({
        success: false,
        code: 'INVALID_PIPELINE_PAYLOAD',
        message: 'Check task fields, status values, and valid HTTPS URLs for external links.',
        issues: parsed.error.issues,
      });
    }

    const client = getClient(request);
    const actor = (request as AuthenticatedRequest).ultidaUser;
    if (!actor?.organizationId) return response.status(403).json({ success: false, message: 'Choose an authorized studio project.' });
    const membership = await client.from('organization_members').select('role')
      .eq('organization_id', actor.organizationId).eq('user_id', actor.id).maybeSingle();
    if (membership.error) return response.status(503).json({ success: false, message: 'Editor permission could not be verified. Retry the save.' });
    if (!['owner', 'admin', 'designer', 'production'].includes(membership.data?.role)) {
      return response.status(403).json({ success: false, message: 'Project Progress can only be edited by studio editors.' });
    }
    const projRes = await client
      .from('projects')
      .select('id,name,assigned_designer,delivery_records,updated_at')
      .eq('id', projectId)
      .eq('organization_id', actor.organizationId)
      .maybeSingle();

    if (projRes.error || !projRes.data) {
      return response.status(projRes.error ? 500 : 404).json({
        success: false,
        code: 'PROJECT_NOT_FOUND',
        message: projRes.error?.message ?? 'Project could not be loaded.',
      });
    }

    const existingRecords = projRes.data.delivery_records && typeof projRes.data.delivery_records === 'object'
      ? (projRes.data.delivery_records as Record<string, unknown>)
      : {};
    const existingPipeline = normalizePipelineDocument(
      existingRecords,
      projectId,
      String(projRes.data.name || 'Untitled Project'),
      String(projRes.data.assigned_designer || ''),
      [],
    );

    if (parsed.data.expectedVersion !== existingPipeline.version) {
      return response.status(409).json({
        success: false,
        code: 'PIPELINE_VERSION_CONFLICT',
        message: 'Another studio member updated this pipeline first. Reload the latest tasks and revisions before saving.',
        currentVersion: existingPipeline.version,
      });
    }

    // Validate external links are strictly HTTPS
    for (const file of parsed.data.files) {
      if (file.sourceType === 'external_drive_link') {
        if (!file.externalUrl || !/^https:\/\//i.test(file.externalUrl)) {
          return response.status(422).json({
            success: false,
            code: 'EXTERNAL_LINK_HTTPS_REQUIRED',
            message: `File "${file.title}" requires a valid https:// link.`,
          });
        }
      }
    }

    const priorById = new Map(existingPipeline.files.map(file => [file.id, file]));
    const incomingIds = new Set(parsed.data.files.map(file => file.id));
    if (incomingIds.size !== parsed.data.files.length || existingPipeline.files.some(file => !incomingIds.has(file.id))) {
      return response.status(422).json({ success: false, message: 'File history must be retained and each version must have a unique ID.' });
    }
    const files: PipelineFileItem[] = [];
    const usedAssets = new Set(existingPipeline.files.map(file => file.assetId).filter(Boolean));
    const authorId = actor.id;
    const changedAt = new Date().toISOString();
    for (const file of parsed.data.files) {
      const prior = priorById.get(file.id);
      if (prior) {
        const nextAction = file.nextAction ?? prior.nextAction;
        const actionChanged = nextAction !== prior.nextAction;
        const reviewChanged = file.approvalStatus !== prior.approvalStatus || file.decisionNotes !== prior.decisionNotes;
        const nextActionHistory = actionChanged && nextAction ? [
          ...(prior.nextActionHistory ?? (prior.nextAction ? [{ action: prior.nextAction, changedAt: prior.createdAt, authorId: prior.authorId }] : [])),
          { action: nextAction, changedAt, authorId },
        ] : prior.nextActionHistory;
        const approved = file.approvalStatus === 'Approved';
        const wasApproved = prior.approvalStatus === 'Approved';
        const reviewHistory = prior.reviewHistory ?? (prior.approvedAt || prior.approvedBy ? [{
          status: 'Approved' as const, actorId: prior.approvedBy ?? null, at: prior.approvedAt ?? null,
          notes: wasApproved ? prior.decisionNotes : '',
        }] : []);
        files.push({ ...prior, approvalStatus: file.approvalStatus, decisionNotes: file.decisionNotes,
          approvedBy: approved ? (wasApproved ? prior.approvedBy : authorId) : null,
          approvedAt: approved ? (wasApproved ? prior.approvedAt : changedAt) : null,
          reviewHistory: reviewChanged ? [...reviewHistory, {
            status: file.approvalStatus, actorId: authorId, at: changedAt, notes: file.decisionNotes,
          }] : reviewHistory,
          nextAction, nextActionHistory, updatedAt: actionChanged || reviewChanged ? changedAt : prior.updatedAt });
        continue;
      }
      const parent = file.parentId ? priorById.get(file.parentId) : undefined;
      if (file.parentId && (!parent || parent.roomId !== file.roomId || parent.category !== file.category)) {
        return response.status(422).json({ success: false, message: 'Choose a previous version from the same room and file category.' });
      }
      if (file.roundId) {
        const round = existingPipeline.rounds.find(item => item.id === file.roundId);
        if (!round) return response.status(422).json({ success: false, message: 'Choose a saved review round in this project.' });
        file.round = round.name;
      } else if (file.round) {
        file.roundId = deterministicFamilyId(JSON.stringify([projectId, file.id, 'round']));
      }
      if (file.round && (!file.notes.trim() || !file.nextAction || !file.assetId || !file.roomId)) {
        return response.status(422).json({ success: false, message: 'A revision round needs a room, an uploaded file, a change summary and a next action.' });
      }
      let room: { id: string; space_id: string | null; floor_plan_version_id: string | null } | undefined;
      if (file.roomId) {
        const lookup = await client.from('spaces').select('id,name,space_id,floor_plan_version_id').eq('project_id', projectId).eq('id', file.roomId).maybeSingle();
        if (lookup.error || !lookup.data) return response.status(422).json({ success: false, message: 'Choose a room belonging to this project.' });
        room = lookup.data;
        file.roomName = lookup.data.name;
      }
      if (file.assetId) {
        if (usedAssets.has(file.assetId)) return response.status(409).json({ success: false, message: 'This asset is already recorded in Project Progress.' });
        usedAssets.add(file.assetId);
        const asset = await client.from('project_assets').select('id,kind,storage_path,mime_type').eq('project_id', projectId).eq('id', file.assetId).maybeSingle();
        if (asset.error || !asset.data) return response.status(422).json({ success: false, message: 'Choose an uploaded asset belonging to this project.' });
        file.storagePath = asset.data.storage_path;
        file.mimeType = asset.data.mime_type;
        file.renderSource = undefined;
        if (asset.data.kind === 'render') {
          const artifact = await client.from('artifacts').select('id,scene_version_id,job_id')
            .eq('project_id', projectId).eq('kind', 'photoreal_render').eq('storage_path', file.storagePath).maybeSingle();
          if (artifact.error) return response.status(503).json({ success: false, message: 'Render lineage could not be loaded. Retry the save.' });
          if (artifact.data?.scene_version_id) {
            const { id, scene_version_id, job_id } = artifact.data;
            file.renderSource = { artifactId: id, sceneVersionId: scene_version_id, jobId: job_id ?? undefined };
            if (job_id) {
              const job = await client.from('jobs').select('input').eq('project_id', projectId).eq('id', job_id).maybeSingle();
              if (job.error) return response.status(503).json({ success: false, message: 'Render job lineage could not be loaded. Retry the save.' });
              const input = job.data?.input;
              if (typeof input?.roomId === 'string' && room?.id !== input.roomId) {
                if (!room || room.space_id !== input.roomId || !room.floor_plan_version_id) {
                  return response.status(422).json({ success: false, message: 'Choose the room used to generate this render.' });
                }
                const scene = await client.from('scene_versions').select('floor_plan_version_id')
                  .eq('project_id', projectId).eq('id', scene_version_id).maybeSingle();
                if (scene.error) return response.status(503).json({ success: false, message: 'Render plan lineage could not be loaded. Retry the save.' });
                if (scene.data?.floor_plan_version_id !== room.floor_plan_version_id) {
                  return response.status(422).json({ success: false, message: 'Choose the room from the plan revision used to generate this render.' });
                }
              }
              if (typeof input?.cameraId === 'string') file.renderSource.cameraId = input.cameraId;
            }
          }
        }
      } else if (file.sourceType === 'uploaded_file') {
        return response.status(422).json({ success: false, message: 'An uploaded revision requires a saved file.' });
      } else {
        file.renderSource = undefined;
      }
      const familyId = parent?.familyId ?? deterministicFamilyId(file.id);
      const family = [...existingPipeline.files, ...files].filter(item => item.familyId === familyId);
      const sequence = Math.max(0, ...family.map(item => item.sequence ?? 1)) + 1;
      files.push({ ...file, projectId, familyId, sequence, reviewHistory: [], approvalStatus: 'Draft', approvedAt: null, approvedBy: null,
        nextActionHistory: file.nextAction ? [{ action: file.nextAction, changedAt, authorId }] : undefined,
        authorId, createdAt: changedAt, updatedAt: changedAt });
    }

    const nextVersion = existingPipeline.version + 1;
    const now = new Date(Math.max(Date.now(), Date.parse(projRes.data.updated_at) + 1)).toISOString();
    const updatedPipeline: ProjectPipelineDocument = {
      version: nextVersion,
      updatedAt: now,
      tasks: parsed.data.tasks.map((t) => ({ ...t, projectId })),
      files, rounds: reviewRounds(files),
    };

    const nextDeliveryRecords = {
      ...existingRecords,
      pipeline: updatedPipeline,
    };

    // Only this project write needs the trusted client. Historical project RLS
    // restricts updates to the original creator even for authorized editors.
    const updateRes = await getWriteClient(request)
      .from('projects')
      .update({
        delivery_records: nextDeliveryRecords,
        updated_at: now,
      })
      .eq('id', projectId)
      .eq('organization_id', actor.organizationId)
      .eq('updated_at', projRes.data.updated_at)
      .select('id,updated_at')
      .maybeSingle();

    if (updateRes.error) {
      return response.status(500).json({
        success: false,
        code: 'PIPELINE_SAVE_FAILED',
        message: updateRes.error.message,
      });
    }

    if (!updateRes.data) return response.status(409).json({
      success: false, code: 'PIPELINE_VERSION_CONFLICT',
      message: 'Another editor updated this project. Reload the latest records and retry your draft.',
    });

    return response.json({
      success: true,
      pipeline: updatedPipeline,
      authorityGuarantee: 'Pipeline saved. Geometry, layout, 3D scene, and manufacturing approvals remain untouched.',
    });
  });
}
