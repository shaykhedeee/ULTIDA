import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

export async function previewPdfPlan(file: File, sheet: number | null) {
  const { getDocument, GlobalWorkerOptions } = await import('pdfjs-dist');
  GlobalWorkerOptions.workerSrc = workerUrl;
  const task = getDocument({ data: new Uint8Array(await file.arrayBuffer()), canvasMaxAreaInBytes: 32 * 1024 * 1024 });
  try {
    const pdf = await task.promise;
    if (sheet === null && pdf.numPages > 1) return { count: pdf.numPages, image: null };
    const page = await pdf.getPage(sheet ?? 1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(180 / 72, 2400 / Math.max(base.width, base.height)) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport, background: '#ffffff' }).promise;
    const image = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('The sheet preview could not be drawn.')), 'image/png');
    });
    return { count: pdf.numPages, image };
  } finally {
    await task.destroy();
  }
}
