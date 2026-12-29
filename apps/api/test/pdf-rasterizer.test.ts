import test from 'node:test';
import assert from 'node:assert/strict';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import { rasterizePdfPage } from '../src/pdf-rasterizer.js';

test('rasterizes real PDF wall geometry without Poppler and preserves page orientation', async () => {
  const doc = new PDFDocument({ size: [400, 300], margin: 0 });
  const chunks: Buffer[] = [];
  doc.on('data', chunk => chunks.push(Buffer.from(chunk)));
  const done = new Promise<void>((resolve, reject) => { doc.on('end', resolve); doc.on('error', reject); });
  doc.lineWidth(5).rect(30, 30, 340, 240).stroke();
  doc.end(); await done;
  const raster = await rasterizePdfPage(Buffer.concat(chunks));
  const metadata = await sharp(raster).metadata();
  assert.equal(metadata.format, 'png'); assert.equal(metadata.width, 1000); assert.equal(metadata.height, 750);
  const { data } = await sharp(raster).greyscale().raw().toBuffer({ resolveWithObject: true });
  assert.ok(data.filter(value => value < 80).length > 1000, 'Actual wall strokes must survive rendering');
  assert.ok(data[375 * 1000 + 500] > 240, 'Room interior remains blank, without synthetic geometry');
});

test('rejects malformed PDFs instead of inventing a plan', async () => {
  await assert.rejects(rasterizePdfPage(Buffer.from('not a PDF')));
});

test('renders the selected sheet in a multi-page PDF and rejects missing sheets', async () => {
  const doc = new PDFDocument({ size: [400, 300], margin: 0 });
  const chunks: Buffer[] = [];
  doc.on('data', chunk => chunks.push(Buffer.from(chunk)));
  const done = new Promise<void>((resolve, reject) => { doc.on('end', resolve); doc.on('error', reject); });
  doc.addPage({ size: [300, 400], margin: 0 }).lineWidth(6).rect(30, 30, 240, 340).stroke();
  doc.end();
  await done;
  const bytes = Buffer.concat(chunks);
  const second = await sharp(await rasterizePdfPage(bytes, 2)).metadata();
  assert.equal(second.width, 750);
  assert.equal(second.height, 1000);
  await assert.rejects(rasterizePdfPage(bytes, 3), { code: 'PDF_PAGE_OUT_OF_RANGE' });
});

test('retains wall strokes embedded in a large scanned plan', async () => {
  const source = Buffer.from('<svg width="4200" height="4200" xmlns="http://www.w3.org/2000/svg"><rect width="4200" height="4200" fill="white"/><rect x="500" y="500" width="3200" height="3200" fill="none" stroke="black" stroke-width="70"/></svg>');
  const scan = await sharp(source).jpeg().toBuffer();
  const doc = new PDFDocument({ size: [400, 400], margin: 0 });
  const chunks: Buffer[] = [];
  doc.on('data', chunk => chunks.push(Buffer.from(chunk)));
  const done = new Promise<void>((resolve, reject) => { doc.on('end', resolve); doc.on('error', reject); });
  doc.image(scan, 0, 0, { width: 400 });
  doc.end();
  await done;
  const gray = await sharp(await rasterizePdfPage(Buffer.concat(chunks))).greyscale().raw().toBuffer();
  assert.ok(gray.filter(value => value < 80).length > 1000, 'The scanned page must not come back blank.');
});
