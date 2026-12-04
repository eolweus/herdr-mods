// Quotes are matched on letters and digits only, lowercased and without accents, so markup,
// whitespace, punctuation, ligatures and line-break hyphens in the source don't break a match.

export type Stream = { chars: string; map: number[]; ends: number[] };

const SIG = /[\p{L}\p{N}]/u;
const FOLD: Record<string, string> = { ø: "o", æ: "ae", œ: "oe", ß: "ss", đ: "d", ł: "l", þ: "th", ð: "d" };

export function stream(text: string, skip: [number, number][] = []): Stream {
  let chars = "";
  const map: number[] = [], ends: number[] = [];
  let s = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const width = cp > 0xffff ? 2 : 1;
    while (s < skip.length && skip[s]![1] <= i) s++;
    if (!(s < skip.length && skip[s]![0] <= i)) {
      for (const ch of String.fromCodePoint(cp).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[øæœßđłþð]/g, (c) => FOLD[c]!)) {
        if (!SIG.test(ch)) continue;
        chars += ch;
        map.push(i);
        ends.push(i + width);
      }
    }
    i += width;
  }
  return { chars, map, ends };
}

const sig = (quote: string) => stream(quote).chars;

// Link targets, HTML tags and link definitions aren't part of the text a reader quotes.
export function markdownSkips(md: string): [number, number][] {
  const out: [number, number][] = [];
  const add = (re: RegExp, group = 0) => {
    for (const m of md.matchAll(re)) {
      const at = m.index! + (group ? m[0].indexOf(m[group]!) : 0);
      out.push([at, at + m[group]!.length]);
    }
  };
  add(/\]\(([^)\n]*)\)/g, 1);
  add(/<\/?[a-zA-Z][^>\n]*>/g);
  add(/^ {0,3}\[[^\]\n]+\]:\s*\S+.*$/gm);
  out.sort((a, b) => a[0] - b[0]);
  return out;
}

export type Match = { start: number; end: number; approx: boolean; occurrences: number };
export type Miss = { reason: string; nearest?: { start: number; end: number } };

function all(hay: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

// Finds `quote` in the stream; returns stream indices [from, to).
export function find(s: Stream, quote: string, occurrence = 1): { from: number; to: number; approx: boolean; occurrences: number } | Miss {
  const q = sig(quote);
  if (q.length < 4) return { reason: "The quote is too short to place; quote at least a few words." };
  const exact = all(s.chars, q);
  if (exact.length) {
    const at = exact[Math.min(Math.max(occurrence, 1), exact.length) - 1]!;
    return { from: at, to: at + q.length, approx: false, occurrences: exact.length };
  }
  // Matching the head and tail survives a few changed words in the middle.
  const k = Math.min(32, Math.max(8, Math.floor(q.length * 0.3)));
  if (q.length >= 24) {
    const head = q.slice(0, k), tail = q.slice(-k);
    let best: { from: number; to: number; off: number } | null = null;
    for (const h of all(s.chars, head)) {
      const lo = h + Math.floor(q.length * 0.6) - k, hi = h + Math.ceil(q.length * 1.5);
      for (let t = s.chars.indexOf(tail, Math.max(lo, h + k)); t >= 0 && t <= hi; t = s.chars.indexOf(tail, t + 1)) {
        const off = Math.abs(t + k - h - q.length);
        if (!best || off < best.off) best = { from: h, to: t + k, off };
      }
    }
    if (best) return { from: best.from, to: best.to, approx: true, occurrences: 1 };
  }
  for (let n = Math.min(q.length, 40); n >= 10; n = Math.floor(n * 0.75)) {
    const at = s.chars.indexOf(q.slice(0, n));
    if (at >= 0) return { reason: "Not found word for word.", nearest: { start: at, end: Math.min(s.chars.length, at + q.length) } };
  }
  return { reason: "Not found in the document." };
}

export function locate(text: string, quote: string, opts: { markdown?: boolean; occurrence?: number } = {}): Match | Miss {
  const s = stream(text, opts.markdown ? markdownSkips(text) : []);
  const r = find(s, quote, opts.occurrence);
  if ("reason" in r) {
    if (!r.nearest) return r;
    return { reason: r.reason, nearest: { start: s.map[r.nearest.start]!, end: s.ends[r.nearest.end - 1]! } };
  }
  return { start: s.map[r.from]!, end: s.ends[r.to - 1]!, approx: r.approx, occurrences: r.occurrences };
}
