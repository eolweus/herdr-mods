import { find, stream, type Miss } from "./anchor.ts";

export type Word = { page: number; line: number; x0: number; y0: number; x1: number; y1: number; text: string };
export type Page = { w: number; h: number };
export type Layout = { pages: Page[]; words: Word[] };
export type Rect = { page: number; x: number; y: number; w: number; h: number };

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (s: string) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e: string) =>
  e[0] === "#" ? String.fromCodePoint(parseInt(e.slice(e[1] === "x" ? 2 : 1), e[1] === "x" ? 16 : 10)) : ENT[e] ?? all);

export function parseBbox(xhtml: string): Layout {
  const pages: Page[] = [], words: Word[] = [];
  let line = 0;
  const re = /<page width="([\d.]+)" height="([\d.]+)"|<line\b|<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g;
  for (const m of xhtml.matchAll(re)) {
    if (m[1]) pages.push({ w: Number(m[1]), h: Number(m[2]) });
    else if (!m[3]) line++;
    else words.push({ page: pages.length, line, x0: +m[3], y0: +m[4]!, x1: +m[5]!, y1: +m[6]!, text: unescape(m[7]!) });
  }
  return { pages, words };
}

export async function readLayout(path: string): Promise<Layout> {
  const p = Bun.spawn(["pdftotext", "-bbox-layout", "-q", path, "-"], {
    env: { ...process.env, PATH: `${process.env.PATH}:/opt/homebrew/bin:/usr/local/bin` }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(err.trim() || `pdftotext exited with ${code}`);
  return parseBbox(out);
}

// Words are joined with a space, so the stream position maps back to a word.
function wordStream(words: Word[]) {
  const text = words.map((w) => w.text).join(" ");
  const of: number[] = [];
  words.forEach((w, i) => { for (let k = 0; k <= w.text.length; k++) of.push(i); });
  return { text, of };
}

export type PdfMatch = { page: number; rects: Rect[]; approx: boolean; occurrences: number; text: string };

export function locatePdf(layout: Layout, quote: string, occurrence = 1): PdfMatch | (Miss & { snippet?: string; page?: number }) {
  const { text, of } = wordStream(layout.words);
  const s = stream(text);
  const r = find(s, quote, occurrence);
  if ("reason" in r) {
    if (!r.nearest) return r;
    const a = of[s.map[r.nearest.start]!]!, b = of[s.map[r.nearest.end - 1]!]!;
    return { reason: r.reason, page: layout.words[a]!.page, snippet: layout.words.slice(a, b + 1).map((w) => w.text).join(" ") };
  }
  const a = of[s.map[r.from]!]!, b = of[s.map[r.to - 1]!]!;
  const picked = layout.words.slice(a, b + 1);
  const lines = new Map<string, Word[]>();
  for (const w of picked) lines.set(`${w.page}:${w.line}`, [...(lines.get(`${w.page}:${w.line}`) ?? []), w]);
  const rects = [...lines.values()].map((ws) => {
    const pg = layout.pages[ws[0]!.page - 1]!;
    const x0 = Math.min(...ws.map((w) => w.x0)), y0 = Math.min(...ws.map((w) => w.y0));
    const x1 = Math.max(...ws.map((w) => w.x1)), y1 = Math.max(...ws.map((w) => w.y1));
    const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
    return { page: ws[0]!.page, x: r4(x0 / pg.w), y: r4(y0 / pg.h), w: r4((x1 - x0) / pg.w), h: r4((y1 - y0) / pg.h) };
  });
  return { page: picked[0]!.page, rects, approx: r.approx, occurrences: r.occurrences, text: picked.map((w) => w.text).join(" ") };
}
