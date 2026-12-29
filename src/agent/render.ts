import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DOCS_DIR = fileURLToPath(new URL("../../assets/docs/", import.meta.url));

const MAX_PAGES = 3;

async function pdfPages(data: Buffer): Promise<Buffer[]> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const task = getDocument({
    data: new Uint8Array(data),
    standardFontDataUrl: `${join(root, "standard_fonts")}/`,
    cMapUrl: `${join(root, "cmaps")}/`,
    cMapPacked: true,
  });
  const document = await task.promise;
  const factory = document.canvasFactory as {
    create(w: number, h: number): { canvas: { toBuffer(type: "image/png"): Buffer }; context: unknown };
  };
  const pages: Buffer[] = [];
  for (let number = 1; number <= Math.min(document.numPages, MAX_PAGES); number++) {
    const page = await document.getPage(number);
    const viewport = page.getViewport({ scale: 1.5 });
    const { canvas, context } = factory.create(viewport.width, viewport.height);
    await page.render({ canvasContext: context as never, viewport, canvas: null }).promise;
    pages.push(canvas.toBuffer("image/png"));
  }
  await task.destroy();
  return pages;
}

/** The page images of a sample file, as data URLs a vision model accepts. */
export async function pageImages(file: string, kind: "image" | "pdf"): Promise<string[]> {
  const data = await readFile(join(DOCS_DIR, file));
  const pages = kind === "pdf" ? await pdfPages(data) : [data];
  return pages.map((page) => `data:image/png;base64,${page.toString("base64")}`);
}
