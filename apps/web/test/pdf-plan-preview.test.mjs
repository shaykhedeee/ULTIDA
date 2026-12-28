import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { createServer } from 'vite';

test('previews the chosen PDF sheet in Chromium without a remote converter', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 300]);
  pdf.addPage([300, 400]).drawRectangle({ x: 30, y: 30, width: 240, height: 340, borderWidth: 5 });
  const bytes = Array.from(await pdf.save());
  const vite = await createServer({
    configFile: false,
    root: resolve('apps/web'),
    server: { host: '127.0.0.1', port: 0 },
  });
  let browser;
  try {
    await vite.listen();
    browser = await chromium.launch({
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    });
    const page = await browser.newPage();
    await page.route('**/__pdf-fixture', route => route.fulfill({ contentType: 'text/html', body: '<title>PDF fixture</title>' }));
    await page.goto('http://127.0.0.1:' + vite.httpServer.address().port + '/__pdf-fixture');
    const result = await page.evaluate(async input => {
      const { previewPdfPlan } = await import('/src/lib/pdf-plan-preview.ts');
      const pdfFile = new File([Uint8Array.from(input)], 'builder-set.pdf', { type: 'application/pdf' });
      const initial = await previewPdfPlan(pdfFile, null);
      const selected = await previewPdfPlan(pdfFile, 2);
      const image = await createImageBitmap(selected.image);
      return { count: initial.count, requiresSelection: initial.image === null, width: image.width, height: image.height };
    }, bytes);
    assert.deepEqual(result, { count: 2, requiresSelection: true, width: 750, height: 1000 });
  } finally {
    await browser?.close();
    await vite.close();
  }
});
