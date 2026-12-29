import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { createServer } from 'vite';
import sharp from 'sharp';

test('previews the chosen PDF sheet in Chromium without a remote converter', async () => {
  const pdf = await PDFDocument.create();
  const scan = await sharp(Buffer.from('<svg width="4200" height="4200" xmlns="http://www.w3.org/2000/svg"><rect width="4200" height="4200" fill="white"/><rect width="2100" height="2100" fill="black"/></svg>')).jpeg().toBuffer();
  const scanImage = await pdf.embedJpg(scan);
  pdf.addPage([400, 300]).drawImage(scanImage, { x: 0, y: 0, width: 400, height: 300 });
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
      const scanned = await previewPdfPlan(pdfFile, 1);
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      context.drawImage(await createImageBitmap(scanned.image), 0, 0);
      return { count: initial.count, requiresSelection: initial.image === null, width: image.width, height: image.height,
        scanRetained: context.getImageData(25, 25, 1, 1).data[0] < 32 };
    }, bytes);
    assert.deepEqual(result, { count: 2, requiresSelection: true, width: 750, height: 1000, scanRetained: true });
  } finally {
    await browser?.close();
    await vite.close();
  }
});
