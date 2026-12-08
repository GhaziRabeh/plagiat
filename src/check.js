'use strict';
// High-level pipeline: PDF -> text -> compare with event papers + open-access sources.

const { PDFParse } = require('pdf-parse');
const { stripReferences, scoreAgainst, fingerprints } = require('./similarity');
const { findExternalCandidates } = require('./sources');
const { aiEstimate } = require('./ai');
const store = require('./store');

async function pdfToText(buffer) {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const { text } = await parser.getText();
    // pdf-parse adds "-- 1 of 8 --" page markers
    return stripReferences(text.replace(/\n*-- \d+ of \d+ --\n*/g, '\n\n').trim());
  } finally {
    await parser.destroy();
  }
}

// Guess the title: the first line near the top that looks like a sentence of words.
function guessTitle(text) {
  const lines = text.split('\n').map(s => s.replace(/\s+/g, ' ').trim()).slice(0, 40);
  const skip = /\b(ieee|proceedings|conference|symposium|workshop|journal|copyright|doi|arxiv|preprint|vol\.|issn|isbn|www\.|https?:)|©|^page\b/i;
  const ok = l => l.length >= 15 && l.length <= 250 && l.split(' ').length >= 3 && !skip.test(l) && /[a-z]/i.test(l);
  const i = lines.findIndex(ok);
  if (i < 0) return '';
  let title = lines[i];
  // title continued on the next line ("...System:" then the subtitle)
  if (/[:\-–—]$/.test(title) && lines[i + 1] && !skip.test(lines[i + 1]) && lines[i + 1].length < 200) {
    title = `${title} ${lines[i + 1]}`;
  }
  return title.split(/\.\s/)[0].replace(/[.:]$/, '');
}

// Find "Keywords—..." or "Index Terms—..." in the paper.
function guessKeywords(text) {
  const m = text.match(/(?:key\s*words|index\s+terms)\s*[—–:\-.]*\s*([\s\S]{3,300}?)(?:\.\s|\n\s*\n|\n\s*(?:[IV]+\.|1\.?)\s)/i);
  if (!m) return [];
  return m[1].replace(/\s+/g, ' ').split(/[,;·•]/).map(s => s.trim()).filter(s => s.length > 1 && s.length < 60).slice(0, 8);
}

/**
 * paper: { id, title, keywords, text? , pdf? (Buffer) }
 * Title and keywords are read from the paper when not given.
 * options: { event, external (default true), store (default true), env }
 */
async function checkPaper(paper, { event = 'default', external = true, store: persist = true, env = process.env } = {}) {
  const text = paper.text != null ? stripReferences(paper.text) : await pdfToText(paper.pdf);
  if (!text || text.trim().length < 200) {
    throw Object.assign(new Error('Too little text extracted (scanned PDF without OCR?)'), { status: 422 });
  }

  paper = {
    ...paper,
    title: (paper.title || '').trim() || guessTitle(text),
    keywords: paper.keywords && paper.keywords.length ? paper.keywords : guessKeywords(text),
  };
  const id = String(paper.id || '').trim();
  const others = persist && id
    ? store.upsertPaper(event, { id, title: paper.title, text })
    : Object.values(store.loadEvent(event)).filter(p => p.id !== id);

  const candidates = others.map(p => ({
    kind: 'event',
    title: `[Same event] ${p.title || p.id}`,
    url: `paper:${p.id}`,
    text: p.text,
  }));

  let warnings = [];
  if (external) {
    const ext = await findExternalCandidates({ title: paper.title, keywords: paper.keywords || [] }, env);
    candidates.push(...ext.candidates);
    warnings = ext.warnings;
  }

  const result = scoreAgainst(text, candidates);
  return {
    ai: aiEstimate(text),
    paperId: id || null,
    event,
    title: paper.title,
    keywords: paper.keywords,
    ...result,
    checked: { eventPapers: others.length, externalSources: candidates.length - others.length },
    warnings,
    checkedAt: new Date().toISOString(),
  };
}

module.exports = { pdfToText, checkPaper, fingerprints, guessTitle, guessKeywords };
