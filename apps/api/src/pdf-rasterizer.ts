import { createCanvas } from '@napi-rs/canvas';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** Renders the selected sheet without an external OS executable or hosted conversion service. */
export async function rasterizePdfPage(bytes: Uint8Array, pageNumber = 1): Promise<Buffer> {
  if (bytes.byteLength > 40 * 1024 * 1024) throw new Error('PDF exceeds the 40 MB analysis limit.');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const task = getDocument({ data: Uint8Array.from(bytes),
    standardFontDataUrl: join(root, 'standard_fonts') + '/', cMapUrl: join(root, 'cmaps') + '/', cMapPacked: true,
    useSystemFonts: false, stopAtErrors: true, canvasMaxAreaInBytes: 32 * 1024 * 1024 });
  try {
    const pdf = await task.promise;
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pdf.numPages) {
      throw Object.assign(new Error(`Choose a PDF sheet between 1 and ${pdf.numPages}.`), { code: 'PDF_PAGE_OUT_OF_RANGE' });
    }
    const page = await pdf.getPage(pageNumber);
    const unscaled = page.getViewport({ scale: 1 });
    if (![unscaled.width, unscaled.height].every(value => Number.isFinite(value) && value > 0)) throw new Error('PDF page has invalid dimensions.');
    const viewport = page.getViewport({ scale: Math.min(180 / 72, 2400 / Math.max(unscaled.width, unscaled.height)) });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvas: canvas as any, canvasContext: canvas.getContext('2d') as any, viewport, background: '#ffffff' }).promise;
    return canvas.toBuffer('image/png');
  } finally { await task.destroy(); }
}
