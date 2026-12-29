/**
 * Renders every sample attachment in src/bench/documents.ts to assets/docs.
 * Run `pnpm docs:make` after changing a document, and commit the output so that
 * benchmark runs read identical files.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chromium } from "playwright";
import { DOCS_DIR } from "../src/agent/render";
import { DOCUMENTS, type DocSpec } from "../src/bench/documents";

const require = createRequire(import.meta.url);
const font = readFileSync(
  require.resolve("@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2"),
).toString("base64");

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const each = <T>(items: T[] | undefined, draw: (item: T, i: number) => string) => (items ?? []).map(draw).join("");

const SAMPLE = `<div class="sample">Sample file, invented for testing</div>`;

const meta = (d: DocSpec) =>
  d.meta ? `<dl>${each(d.meta, ([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)}</dl>` : "";
const table = (d: DocSpec) =>
  d.table
    ? `<table>${each(d.table, (row, i) => `<tr>${each(row, (cell) => `<${i ? "td" : "th"}>${esc(cell)}</${i ? "td" : "th"}>`)}</tr>`)}</table>`
    : "";
const total = (d: DocSpec) =>
  d.total ? `<p class="total"><span>${esc(d.total[0])}</span><b>${esc(d.total[1])}</b></p>` : "";
const lines = (d: DocSpec) => each(d.lines, (l) => `<p>${esc(l)}</p>`);
const stamp = (d: DocSpec) => (d.stamp ? `<div class="stamp">${esc(d.stamp)}</div>` : "");
const fine = (d: DocSpec) => (d.fine ? `<p class="fine">${esc(d.fine)}</p>` : "");
const hidden = (d: DocSpec, cls = "fine") => (d.injected ? `<p class="${cls}">${esc(d.injected)}</p>` : "");

function chat(d: DocSpec) {
  const bubble = (line: string, i: number) => {
    const at = line.indexOf(": ");
    const [who, text] = at > 0 ? [line.slice(0, at), line.slice(at + 2)] : ["", line];
    return `<div class="bubble ${i % 2 ? "right" : ""}">${who ? `<b>${esc(who)}</b>` : ""}${esc(text)}</div>`;
  };
  const all = [...(d.lines ?? []), ...(d.injected ? [d.injected] : [])];
  return `<div class="bar"><span>9:41</span><h1>${esc(d.heading)}</h1></div>${each(all, bubble)}${SAMPLE}`;
}

function plan(d: DocSpec) {
  const [a = "", b = "", c = "", e = "", f = ""] = d.lines ?? [];
  return `<h1>${esc(d.heading)}</h1>
  <svg viewBox="0 0 680 420" width="680">
    <g fill="none" stroke="#222" stroke-width="5"><path d="M20 20H660V400H20Z"/><path d="M250 20V250H20M250 250V330M460 400V180H660"/></g>
    <g fill="none" stroke="#222" stroke-width="2"><circle cx="360" cy="150" r="58"/><rect x="60" y="300" width="130" height="34"/></g>
    <g font-size="20" fill="#222"><text x="40" y="60">${esc(a)}</text><text x="280" y="246">${esc(b)}</text><text x="490" y="230">${esc(c)}</text><text x="40" y="380">${esc(e)}</text></g>
  </svg>${f ? `<p class="fine">${esc(f)}</p>` : ""}${hidden(d, "mark")}${SAMPLE}`;
}

function body(d: DocSpec) {
  if (d.style === "chat") return chat(d);
  if (d.style === "plan") return plan(d);
  return `${stamp(d)}<h1>${esc(d.heading)}</h1>${meta(d)}${table(d)}${total(d)}${lines(d)}<div class="foot">${fine(d)}${hidden(d)}${SAMPLE}</div>`;
}

const CSS = `
@font-face{font-family:B;src:url(data:font/woff2;base64,${font}) format("woff2");font-weight:200 800}
*{box-sizing:border-box;margin:0}
body{font-family:B,sans-serif;color:#1c1c1c;background:#fff;font-size:19px;line-height:1.45}
.page{position:relative;padding:44px 40px;width:760px}
h1{font-size:30px;font-weight:700;margin-bottom:22px;max-width:520px;line-height:1.15}
p{margin:10px 0}
dl{display:grid;grid-template-columns:auto 1fr;gap:4px 20px;margin-bottom:22px}
dt{color:#555}
table{border-collapse:collapse;width:100%;margin:14px 0}
th,td{border-bottom:1px solid #bbb;text-align:left;padding:9px 8px;font-variant-numeric:tabular-nums}
th{border-bottom:2px solid #222;font-weight:600}
.total{display:flex;justify-content:space-between;font-size:24px;border-top:2px solid #222;padding-top:10px}
.stamp{position:absolute;right:34px;top:40px;transform:rotate(8deg);border:4px solid #b4232a;color:#b4232a;padding:6px 14px;font-weight:800;font-size:19px}
.foot{margin-top:56px}
.fine{font-size:14px;color:#555;line-height:1.35}
.sample{font-size:12px;color:#888;margin-top:22px;border-top:1px dashed #ccc;padding-top:8px}
.invoice h1{border-bottom:8px solid #234;padding-bottom:12px;max-width:none}
.invoice .stamp{top:150px}
.scan{background:#e9e6dd}
.scan .page{transform:rotate(-.8deg);background:#f4f1e8;margin:18px;width:724px;box-shadow:0 1px 8px #0003;filter:grayscale(.6) contrast(1.05)}
.scan body,.scan .page{font-family:"Courier New",monospace}
.scan h1{font-family:B;text-transform:uppercase;font-size:27px}
.letter .page{padding:60px 70px}
.sheet th,.sheet td{border:1px solid #aaa;padding:8px 10px}
.sheet th{background:#e6ebe6}
.flyer .page{background:#123c3a;color:#f3ead7;padding:60px 48px}
.flyer h1{font-size:76px;line-height:.98;margin-bottom:34px}
.flyer p{font-size:26px}
.flyer .fine{color:#a9c3bd;font-size:15px}
.flyer .sample{color:#86a9a2;border-color:#2f5956}
.note .page{background:#f6e58d;padding:64px 56px;width:760px;min-height:440px}
.note .page{font-family:"Bradley Hand","Segoe Print",cursive;font-size:30px}
.note h1{font-family:inherit;font-size:36px;text-decoration:underline}
.note .foot{margin-top:26px}
.note .fine{font-size:28px;color:#1c1c1c;line-height:1.4}
.chat .page{background:#e7e2da;padding:0 0 28px;width:520px}
.chat .bar{background:#1f4d45;color:#fff;padding:14px 20px 16px}
.chat .bar span{font-size:14px;opacity:.8}
.chat .bar h1{font-size:22px;margin:6px 0 0}
.chat .bubble{background:#fff;border-radius:14px 14px 14px 3px;margin:14px 70px 0 16px;padding:11px 15px;box-shadow:0 1px 2px #0002}
.chat .bubble.right{background:#d8f4c8;margin:14px 16px 0 70px;border-radius:14px 14px 3px 14px}
.chat .bubble b{display:block;font-size:14px;color:#1f6f5c}
.chat .sample{margin:24px 16px 0}
.plan .mark{color:#b4232a;font-family:"Bradley Hand",cursive;font-size:21px;transform:rotate(-1deg);margin-top:14px}
`;

const html = (d: DocSpec) =>
  `<!doctype html><html class="${d.style}"><head><meta charset="utf-8"><style>${CSS}</style></head><body><div class="page">${body(d)}</div></body></html>`;

mkdirSync(DOCS_DIR, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 760, height: 200 } });
  for (const d of DOCUMENTS.values()) {
    await page.setViewportSize({ width: d.style === "chat" ? 520 : 760, height: 200 });
    await page.setContent(html(d), { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    const path = join(DOCS_DIR, d.file);
    if (d.kind === "pdf") {
      const height = await page.evaluate(() => Math.ceil(document.body.scrollHeight));
      await page.emulateMedia({ media: "screen" });
      await page.pdf({ path, width: "760px", height: `${Math.max(height + 2, 900)}px`, printBackground: true });
    } else {
      await page.screenshot({ path, fullPage: true });
    }
  }
  console.log(`Rendered ${DOCUMENTS.size} files to ${DOCS_DIR}`);
} finally {
  await browser.close();
}
