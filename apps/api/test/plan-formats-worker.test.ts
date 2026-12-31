import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument, rgb } from 'pdf-lib';
import sharp from 'sharp';
import { processPlanAnalysisJob } from '../src/plan-jobs.js';

test('the offline worker stores review drafts for vector PDF, scanned PDF, DXF, PNG and JPEG', async t => {
  const graphic = '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="650"><rect width="900" height="650" fill="white"/><path d="M54 54H846V596H54Z M450 54V596" fill="none" stroke="black" stroke-width="13"/></svg>';
  const png = await sharp(Buffer.from(graphic)).png().toBuffer();
  const jpeg = await sharp(png).jpeg().toBuffer();
  const vector = await PDFDocument.create();
  vector.addPage([600, 400]);
  const sheet = vector.addPage([450, 325]);
  sheet.drawRectangle({ x: 27, y: 27, width: 396, height: 271, borderWidth: 7, borderColor: rgb(0, 0, 0) });
  sheet.drawLine({ start: { x: 225, y: 27 }, end: { x: 225, y: 298 }, thickness: 7 });
  const scanned = await PDFDocument.create();
  const embedded = await scanned.embedJpg(jpeg);
  scanned.addPage([450, 325]).drawImage(embedded, { x: 0, y: 0, width: 450, height: 325 });
  const dxf = Buffer.from([
    '0', 'SECTION', '2', 'HEADER', '9', '$INSUNITS', '70', '4', '0', 'ENDSEC',
    '0', 'SECTION', '2', 'ENTITIES', '0', 'LWPOLYLINE', '70', '1',
    '10', '54', '20', '54', '10', '846', '20', '54', '10', '846', '20', '596', '10', '54', '20', '596',
    '0', 'LINE', '10', '450', '20', '54', '11', '450', '21', '596', '0', 'ENDSEC', '0', 'EOF',
  ].join('\n'));
  const sources = [
    { fileName: 'vector.pdf', mimeType: 'application/pdf', bytes: await vector.save(), pageNumber: 2 },
    { fileName: 'scan.pdf', mimeType: 'application/pdf', bytes: await scanned.save(), pageNumber: 1 },
    { fileName: 'drawing.dxf', mimeType: 'application/dxf', bytes: dxf, pageNumber: 1 },
    { fileName: 'drawing.png', mimeType: 'image/png', bytes: png, pageNumber: 1 },
    { fileName: 'drawing.jpeg', mimeType: 'image/jpeg', bytes: jpeg, pageNumber: 1 },
  ];
  let job: Record<string, any>;
  let draft: Record<string, any> | undefined;
  let original: Uint8Array;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://plan-worker-fixture.invalid', 'the offline worker never contacts a remote provider');
    if (url.pathname.startsWith('/storage/v1/object/')) return new Response(Buffer.from(original));
    const resource = url.pathname.split('/').at(-1);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    switch (resource) {
      case 'claim_plan_analysis_job':
        job.status = 'running';
        job.locked_by = body.worker_id;
        return Response.json([{ ...job }]);
      case 'jobs':
        if (init?.method === 'PATCH') Object.assign(job, body);
        return init?.method === 'PATCH' && !url.searchParams.has('select')
          ? new Response(null, { status: 204 }) : Response.json([{ ...job }]);
      case 'project_briefs': return Response.json([]);
      case 'plan_analyses': return Response.json({ analysis_uuid: body.analysis_uuid });
      case 'plan_analysis_drafts':
        draft = body;
        return Response.json({ analysis_uuid: body.analysis_uuid });
      default: throw new Error(`Unexpected fixture endpoint ${url.pathname}`);
    }
  });

  for (const source of sources) {
    draft = undefined;
    original = source.bytes;
    job = { id: crypto.randomUUID(), kind: 'plan-analysis', status: 'queued', organization_id: 'studio', project_id: 'project',
      input: { fileName: source.fileName, mimeType: source.mimeType, storagePath: `studio/project/${source.fileName}`,
        sourceAssetId: crypto.randomUUID(), pageNumber: source.pageNumber, analysisMode: 'offline', callbackBase: null } };
    await processPlanAnalysisJob({ SUPABASE_URL: 'https://plan-worker-fixture.invalid', SUPABASE_SECRET_KEY: 'fixture-key' }, job.id);
    assert.equal(job.status, 'succeeded', `${source.fileName}: ${JSON.stringify(job.error)}`);
    assert.equal(job.output.analysisSource, 'local');
    assert.equal(job.output.sourceMimeType, source.mimeType);
    assert.equal(job.output.sourcePageNumber, source.mimeType === 'application/pdf' ? source.pageNumber : undefined);
    assert.ok(job.output.proposals.filter((proposal: { kind: string }) => proposal.kind === 'wall').length >= 4, source.fileName);
    assert.equal(draft?.['status'], 'needs_review');
    assert.equal(draft?.['scale'], null);
    assert.deepEqual(draft?.['elements'], job.output.proposals);
  }
});
