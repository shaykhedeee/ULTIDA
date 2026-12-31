import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { app } from '../src/index.js';

test('authenticated plan recovery prefers the editor’s current sheet and falls back to the active approved source', async t => {
  const originalFetch = globalThis.fetch;
  const env = { ...process.env };
  process.env.SUPABASE_URL = 'https://plan-resume-fixture.invalid';
  process.env.SUPABASE_PUBLISHABLE_KEY = 'fixture-key';
  let assetCreatedAt = '2026-12-30T11:00:00Z';
  let hasCorrectSheet = true;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === '127.0.0.1') return originalFetch(input, init);
    assert.equal(url.origin, process.env.SUPABASE_URL);
    const authorization = new Headers(init?.headers).get('authorization');
    const login = authorization?.replace(/^Bearer /, '');
    switch (url.pathname) {
      case '/auth/v1/user':
        return Response.json({ id: login });
      case '/rest/v1/projects':
        return Response.json(login === 'outsider' ? [] : [{ id: 'project', organization_id: 'studio' }]);
      case '/rest/v1/organization_members':
        return Response.json([{ role: 'designer', organization_id: 'studio' }]);
      case '/rest/v1/project_assets':
        assert.equal(url.searchParams.get('created_by'), `eq.${login}`);
        assert.equal(url.searchParams.get('project_id'), 'eq.project');
        assert.equal(url.searchParams.get('organization_id'), 'eq.studio');
        return Response.json(login === 'editor' ? [{ id: 'draft-source', created_at: assetCreatedAt,
          mime_type: 'application/pdf', metadata: { pageNumber: 2 } }] : []);
      case '/rest/v1/floor_plan_versions':
        assert.equal(url.searchParams.get('active_version'), 'eq.true');
        return Response.json([{ source_asset_id: 'approved-source', approved_at: '2026-12-30T10:00:00Z' }]);
      case '/rest/v1/jobs':
        assert.equal(url.searchParams.get('project_id'), 'eq.project');
        assert.equal(url.searchParams.get('input'), 'cs.{"sourceAssetId":"draft-source"}');
        return Response.json([
          { id: 'wrong-sheet-job', input: { pageNumber: 1 } },
          ...(hasCorrectSheet ? [{ id: 'correct-sheet-job', input: { pageNumber: 2 } }] : []),
        ]);
      default:
        throw new Error(`Unexpected fixture endpoint ${url.pathname}`);
    }
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const name of ['SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY']) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/project/floor-plans/resume`;
  const request = (person: string) => fetch(url, { headers: { Authorization: `Bearer ${person}` } });
  const review = await request('editor');
  assert.equal(review.status, 200);
  assert.equal(review.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual((await review.json()).receipt, { assetId: 'draft-source', jobId: 'correct-sheet-job' });
  assert.deepEqual((await (await request('collaborator')).json()).receipt, { assetId: 'approved-source', approved: true });
  assert.equal((await request('outsider')).status, 403);
  assert.equal((await fetch(url)).status, 401);
  hasCorrectSheet = false;
  assert.deepEqual((await (await request('editor')).json()).receipt, { assetId: 'draft-source' });
  assetCreatedAt = '2026-12-30T09:00:00Z';
  assert.deepEqual((await (await request('editor')).json()).receipt, { assetId: 'approved-source', approved: true });
});
