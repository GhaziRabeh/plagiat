'use strict';
// Core similarity algorithm:
//   tokenize (keep positions) -> 5-word shingles -> hash -> winnowing fingerprints (fast pre-filter)
//   -> word-level matching against each candidate source (copied passages, % of words copied).

const K = 5; // words per shingle
const W = 4; // winnowing window (guarantees detection of copied runs >= W + K - 1 words)
const MIN_SHARED = 3; // fingerprints a source must share to be examined
const MIN_RUN_WORDS = K + 3; // a copied passage must cover at least 8 meaningful words
const CONTEXT_CHARS = 120; // context shown around a passage
const MAX_PASSAGES = 40; // per source
const para = require('./paraphrase');

const STOP = new Set((
  'a an the of and or in on at to for by with from is are was were be been being this that these ' +
  'those it its as we our us their they which can could not no into than then also such has have had ' +
  'do does did but if so there here all any each other more most some may might will would shall should'
).split(' '));

function normWord(w) {
  return w.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
}

/** Meaningful words of a text with their character positions: [{ w, s, e }]. */
function tokenize(text) {
  const out = [];
  const re = /[\p{L}\p{N}]+/gu;
  let m;
  const str = String(text || '');
  while ((m = re.exec(str)) !== null) {
    const w = normWord(m[0]);
    if (w.length > 1 && !STOP.has(w)) out.push({ w, s: m.index, e: m.index + m[0].length });
  }
  return out;
}

function normalize(text) {
  return tokenize(text).map(t => t.w);
}

// Remove the bibliography: text after the last "References"/"Bibliography" heading.
function stripReferences(text) {
  const re = /\n\s*(?:[ivx\d]+\.?\s*)?(references|bibliography)\s*\n/gi;
  let last = -1;
  let m;
  while ((m = re.exec(text)) !== null) last = m.index;
  // only cut if the heading is in the second half, to avoid cutting a "References" mention early on
  return last > text.length * 0.5 ? text.slice(0, last) : text;
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function shingleHashes(tokens, k = K) {
  const hashes = [];
  for (let i = 0; i + k <= tokens.length; i++) {
    let s = tokens[i].w;
    for (let j = i + 1; j < i + k; j++) s += ` ${tokens[j].w}`;
    hashes.push(fnv1a(s));
  }
  return hashes;
}

function winnow(hashes, w = W) {
  if (hashes.length <= w) return new Set(hashes);
  const fp = new Set();
  for (let i = 0; i + w <= hashes.length; i++) {
    let min = hashes[i];
    for (let j = i + 1; j < i + w; j++) if (hashes[j] < min) min = hashes[j];
    fp.add(min);
  }
  return fp;
}

function fingerprints(text, { k = K, w = W } = {}) {
  return winnow(shingleHashes(tokenize(text), k), w);
}

function compare(fpA, fpB) {
  const matched = new Set();
  const [small, big] = fpA.size <= fpB.size ? [fpA, fpB] : [fpB, fpA];
  for (const h of small) if (big.has(h)) matched.add(h);
  const inter = matched.size;
  return {
    matched,
    containment: fpA.size ? inter / fpA.size : 0,
    reverseContainment: fpB.size ? inter / fpB.size : 0,
    jaccard: inter / ((fpA.size + fpB.size - inter) || 1),
  };
}

const pct = x => Math.round(x * 1000) / 10;
const levelOf = score => (score > 30 ? 'high' : score >= 15 ? 'review' : 'low');

/**
 * Word-level match of the input against one source.
 * Returns which input words and source words are copied, and the copied passages.
 */
function matchSource(inp, src) {
  const srcPos = new Map();
  src.hashes.forEach((h, i) => { if (!srcPos.has(h)) srcPos.set(h, i); });

  // group matching input shingles into runs (gaps shorter than K are bridged)
  const runs = [];
  let run = null;
  inp.hashes.forEach((h, i) => {
    if (!srcPos.has(h)) return;
    if (run && i <= run.last + K) { run.last = i; run.src.push(srcPos.get(h)); }
    else { run = { first: i, last: i, src: [srcPos.get(h)] }; runs.push(run); }
  });

  const inMask = new Uint8Array(inp.tokens.length);
  const srcMask = new Uint8Array(src.tokens.length);
  const passages = [];
  for (const r of runs) {
    const inStart = r.first;
    const inEnd = r.last + K - 1;
    if (inEnd - inStart + 1 < MIN_RUN_WORDS) continue;

    // mark the input words covered by matching shingles
    for (let i = r.first; i <= r.last; i++) {
      if (srcPos.has(inp.hashes[i])) for (let j = i; j < i + K; j++) inMask[j] = 1;
    }
    // where the passage sits in the source
    const sorted = [...r.src].sort((a, b) => a - b);
    let sStart = sorted[0];
    let sEnd = sorted[sorted.length - 1] + K - 1;
    const len = inEnd - inStart + 1;
    if (sEnd - sStart + 1 > len * 3 + 10) { sStart = r.src[0]; sEnd = sStart + len - 1; }
    sEnd = Math.min(sEnd, src.tokens.length - 1);
    passages.push({ inStart, inEnd, sStart, sEnd });
  }

  // mark the source words covered by shingles found in the input
  const inSet = new Set(inp.hashes);
  src.hashes.forEach((h, i) => { if (inSet.has(h)) for (let j = i; j < i + K; j++) srcMask[j] = 1; });
  return { inMask, srcMask, passages };
}

/**
 * Split text[from..to] into [{ t, m }] segments.
 * m: 0 = not matched, 1 = same word (copied), 2 = other word with the same meaning.
 * mask: array or Map indexed by token.
 */
function segments(text, tokens, mask, fromTok, toTok, context = CONTEXT_CHARS) {
  const at = i => (mask instanceof Map ? mask.get(i) || 0 : mask[i] || 0);
  const start = Math.max(0, tokens[fromTok].s - context);
  const end = Math.min(text.length, tokens[toTok].e + context);
  const out = [];
  let cursor = start;
  const push = (a, b, m) => {
    if (b <= a) return;
    const t = text.slice(a, b).replace(/\s+/g, ' ');
    const last = out[out.length - 1];
    if (last && last.m === m) last.t += t; else out.push({ t, m });
  };
  let i = fromTok;
  while (i <= toTok) {
    const v = at(i);
    if (!v) { i++; continue; }
    let j = i;
    while (j + 1 <= toTok && at(j + 1) === v) j++;
    push(cursor, tokens[i].s, 0);
    push(tokens[i].s, tokens[j].e, v);
    cursor = tokens[j].e;
    i = j + 1;
  }
  push(cursor, end, 0);
  if (context && start > 0 && out.length) out[0].t = `…${out[0].t.replace(/^\S*\s/, ' ')}`;
  if (context && end < text.length && out.length) out[out.length - 1].t = `${out[out.length - 1].t.replace(/\s\S*$/, ' ')}…`;
  return out;
}

/**
 * Score one paper against candidate sources.
 * candidates: [{ title, url, text, kind }]
 * Returns { score, level, words, matchedWords, sources, text, highlights }:
 *   score      % of the paper's meaningful words found in at least one source
 *   sources[]  per source: score, passages (input and source text with copied parts marked)
 *   highlights character ranges of the paper text that are copied, with the source index
 */
function scoreAgainst(paperText, candidates, { details = true, reworded = true } = {}) {
  const inp = { text: paperText, tokens: tokenize(paperText) };
  inp.hashes = shingleHashes(inp.tokens);
  const fp = winnow(inp.hashes);
  if (reworded) inp.sents = para.sentences(paperText, para.addCanon(inp.tokens));

  // 1. copied text (same words in the same order)
  const all = [];
  for (const c of candidates) {
    if (!c.text) continue;
    const src = { text: c.text, tokens: tokenize(c.text) };
    src.hashes = shingleHashes(src.tokens);
    const f = { c, src, words: 0, srcWords: 0, rwWords: 0, m: null, para: [] };
    if (compare(fp, winnow(src.hashes)).matched.size >= MIN_SHARED) { // fast pre-filter
      const m = matchSource(inp, src);
      if (m.passages.length) {
        f.m = m;
        f.words = m.inMask.reduce((a, b) => a + b, 0);
        f.srcWords = m.srcMask.reduce((a, b) => a + b, 0);
      }
    }
    all.push(f);
  }
  all.sort((a, b) => b.words - a.words);

  // owner of each input word: the biggest source that covers it
  const total = inp.tokens.length;
  const owner = new Int16Array(total).fill(-1);
  all.forEach((f, idx) => f.m && f.m.inMask.forEach((v, i) => { if (v && owner[i] < 0) owner[i] = idx; }));
  const matchedWords = owner.reduce((a, o) => a + (o >= 0 ? 1 : 0), 0);

  // 2. reworded sentences (same meaning, other words or order), for sentences not already copied
  const rwOwner = new Int16Array(total).fill(-1);
  if (reworded) {
    const best = new Map(); // paper sentence -> { idx, sim, src }
    all.forEach((f, idx) => {
      f.src.sents = para.sentences(f.src.text, para.addCanon(f.src.tokens));
      for (const [i, m] of para.matchSentences(inp.sents, f.src.sents)) {
        const b = best.get(i);
        if (!b || m.sim > b.sim) best.set(i, { idx, ...m });
      }
    });
    for (const [i, b] of best) {
      const s = inp.sents[i];
      let copied = 0;
      for (let j = s.from; j <= s.to; j++) if (owner[j] >= 0) copied++;
      if (copied * 2 >= s.to - s.from + 1) continue; // mostly copied word for word: already counted
      for (let j = s.from; j <= s.to; j++) if (owner[j] < 0) rwOwner[j] = b.idx;
      all[b.idx].para.push({ sent: s, ...b });
    }
  }
  all.forEach((f, idx) => { f.rwWords = rwOwner.reduce((a, o) => a + (o === idx ? 1 : 0), 0); });

  const found = all.filter(f => f.words || f.para.length)
    .sort((a, b) => (b.words + b.rwWords) - (a.words + a.rwWords));
  const newIdx = new Map(found.map((f, k) => [all.indexOf(f), k]));
  const rewordedWords = rwOwner.reduce((a, o) => a + (o >= 0 ? 1 : 0), 0);
  const score = total ? pct(matchedWords / total) : 0;
  const rwScore = total ? pct(rewordedWords / total) : 0;
  const simScore = total ? pct((matchedWords + rewordedWords) / total) : 0;

  const sources = found.map(f => {
    const s = {
      title: f.c.title,
      url: f.c.url,
      kind: f.c.kind || 'external',
      score: pct(f.words / (total || 1)), // % of the paper copied from this source
      sourceCoverage: pct(f.srcWords / (f.src.tokens.length || 1)), // % of the source found in the paper
      matchedWords: f.words,
    };
    if (reworded) {
      s.rewordedScore = pct(f.rwWords / (total || 1)); // % of the paper reworded from this source
      s.rewordedWords = f.rwWords;
      s.similarity = pct((f.words + f.rwWords) / (total || 1));
    }
    if (details) {
      s.passages = f.m ? f.m.passages.slice(0, MAX_PASSAGES).map(p => ({
        words: p.inEnd - p.inStart + 1,
        input: segments(inp.text, inp.tokens, f.m.inMask, p.inStart, p.inEnd),
        source: segments(f.src.text, f.src.tokens, f.m.srcMask, p.sStart, p.sEnd),
      })) : [];
      if (reworded) {
        s.reworded = f.para.sort((a, b) => a.sent.from - b.sent.from).slice(0, MAX_PASSAGES).map(p => {
          const mk = para.markPair(inp.tokens, p.sent, f.src.tokens, p.src);
          return {
            similarity: pct(p.sim),
            words: p.sent.to - p.sent.from + 1,
            synonyms: mk.swaps,
            input: segments(inp.text, inp.tokens, mk.inMask, p.sent.from, p.sent.to, 0),
            source: segments(f.src.text, f.src.tokens, mk.srcMask, p.src.from, p.src.to, 0),
          };
        });
      }
    }
    return s;
  });

  const result = { score, level: levelOf(score), words: total, matchedWords, fingerprints: fp.size, sources };
  if (reworded) {
    result.reworded = { score: rwScore, words: rewordedWords };
    result.similarity = { score: simScore, level: levelOf(simScore), words: matchedWords + rewordedWords };
  }
  if (details) {
    // character ranges of the paper: type 'copy' (same words) or 'reworded' (same meaning)
    const highlights = [];
    const who = i => (owner[i] >= 0 ? `c${newIdx.get(owner[i])}` : rwOwner[i] >= 0 ? `r${newIdx.get(rwOwner[i])}` : null);
    let i = 0;
    while (i < total) {
      const k = who(i);
      if (!k) { i++; continue; }
      let j = i;
      while (j + 1 < total && who(j + 1) === k) j++;
      highlights.push({ start: inp.tokens[i].s, end: inp.tokens[j].e, source: Number(k.slice(1)), type: k[0] === 'c' ? 'copy' : 'reworded' });
      i = j + 1;
    }
    result.text = paperText;
    result.highlights = highlights;
  }
  return result;
}

/**
 * Compare all papers of an event with each other using an inverted index.
 * papers: [{ id, title, text }]
 */
function checkWithinEvent(papers) {
  const fps = new Map(papers.map(p => [p.id, fingerprints(p.text)]));
  const titles = new Map(papers.map(p => [p.id, p.title]));
  const index = new Map();
  for (const [id, fp] of fps) {
    for (const h of fp) {
      if (!index.has(h)) index.set(h, []);
      index.get(h).push(id);
    }
  }

  const pairs = [];
  for (const [id, fp] of fps) {
    const counts = new Map();
    for (const h of fp) for (const other of index.get(h)) {
      if (other !== id) counts.set(other, (counts.get(other) || 0) + 1);
    }
    for (const [other, shared] of counts) {
      if (String(id) >= String(other) || shared < MIN_SHARED) continue;
      const r = compare(fp, fps.get(other));
      pairs.push({
        a: id, aTitle: titles.get(id),
        b: other, bTitle: titles.get(other),
        aInB: pct(r.containment),
        bInA: pct(r.reverseContainment),
        jaccard: pct(r.jaccard),
        level: levelOf(Math.max(pct(r.containment), pct(r.reverseContainment))),
      });
    }
  }
  return pairs.sort((x, y) => Math.max(y.aInB, y.bInA) - Math.max(x.aInB, x.bInA));
}

module.exports = {
  K, W, MIN_SHARED, STOP,
  tokenize, normalize, stripReferences, fnv1a, shingleHashes, fingerprints, compare,
  scoreAgainst, checkWithinEvent, levelOf,
};
