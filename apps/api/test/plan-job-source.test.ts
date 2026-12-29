import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlanAnalysisJob } from '../src/plan-jobs.js';

test('queues the stored PDF sheet and cannot reuse the legacy first-page job', async t => {
  let queued: { input: Record<string, unknown>; idempotency_key: string } | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://fixture.invalid');
    const table = url.pathname.split('/').at(-1);
    switch (table) {
      case 'projects': return Response.json({ organization_id: 'studio' });
      case 'project_assets':
        assert.equal(url.searchParams.get('kind'), 'eq.floor_plan');
        return Response.json({ id: 'asset', organization_id: 'studio', storage_path: 'studio/project/plan.pdf',
          mime_type: 'application/pdf', metadata: { pageNumber: 2, originalName: 'builder.pdf' } });
      case 'jobs':
        if (init?.method === 'POST') {
          queued = JSON.parse(String(init.body));
          return Response.json({ id: 'job-for-sheet-two' });
        }
        assert.equal(url.searchParams.get('project_id'), 'eq.project');
        return Response.json(url.searchParams.get('idempotency_key') === 'eq.plan:project:asset'
          ? [{ id: 'legacy-first-sheet', status: 'succeeded' }] : []);
      default: throw new Error(`Unexpected query: ${table}`);
    }
  });
  const result = await createPlanAnalysisJob({ SUPABASE_URL: 'https://fixture.invalid', SUPABASE_SECRET_KEY: 'test-fixture-key' },
    { projectId: 'project', sourceAssetId: 'asset', fileName: 'wrong-name.png', analysisMode: 'offline' }, 'editor');
  assert.equal(result.status, 'queued');
  assert.equal(queued?.idempotency_key, 'plan:project:asset:sheet:2');
  assert.deepEqual(queued?.input, {
    sourceAssetId: 'asset', pageNumber: 2, fileName: 'builder.pdf', mimeType: 'application/pdf',
    storagePath: 'studio/project/plan.pdf', analysisMode: 'offline', analysisGuides: [], callbackBase: null,
  });
});
