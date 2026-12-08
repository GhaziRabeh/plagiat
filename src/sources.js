'use strict';
// External candidate lookup. Only the title and keywords are sent out, never the manuscript.

const TIMEOUT_MS = 15000;

async function getJson(url, headers = {}, retries = 1) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (res.status >= 500 && retries > 0) {
      clearTimeout(t);
      await new Promise(r => setTimeout(r, 1000));
      return getJson(url, headers, retries - 1);
    }
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

// Search engines read ":", quotes, brackets etc. as query syntax: keep only letters, digits, spaces, hyphens.
function cleanQuery(q) {
  return String(q || '')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/(^|\s)-+|-+(\s|$)/g, ' ')
    .replace(/\b(AND|OR|NOT)\b/g, m => m.toLowerCase())
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 250);
}

function rebuildAbstract(inv) {
  if (!inv) return '';
  const words = [];
  for (const [word, positions] of Object.entries(inv)) for (const p of positions) words[p] = word;
  return words.filter(Boolean).join(' ');
}

async function searchOpenAlex(query, { apiKey, limit = 10 } = {}) {
  const params = new URLSearchParams({ search: query, 'per-page': String(limit) });
  if (apiKey) params.set('api_key', apiKey);
  const data = await getJson(`https://api.openalex.org/works?${params}`);
  return (data.results || [])
    .map(w => ({
      kind: 'openalex',
      title: w.title || w.display_name || '(untitled)',
      url: w.doi || w.id,
      text: `${w.title || ''} ${rebuildAbstract(w.abstract_inverted_index)}`,
    }))
    .filter(c => c.text.trim().length > 0);
}

async function searchCore(query, { apiKey, limit = 10 } = {}) {
  if (!apiKey) return [];
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  const data = await getJson(`https://api.core.ac.uk/v3/search/works?${params}`, {
    Authorization: `Bearer ${apiKey}`,
  });
  return (data.results || [])
    .filter(w => w.fullText || w.abstract)
    .map(w => ({
      kind: 'core',
      title: w.title || '(untitled)',
      url: w.doi ? `https://doi.org/${w.doi}` : (w.downloadUrl || (w.id ? `https://core.ac.uk/works/${w.id}` : '')),
      text: w.fullText || `${w.title || ''} ${w.abstract || ''}`,
    }));
}

/**
 * Search all external sources; failures are reported, not thrown.
 * Two queries per source (the title, and the keywords) because one long combined query often finds nothing.
 */
async function findExternalCandidates({ title, keywords = [] }, env = process.env) {
  const queries = [...new Set([cleanQuery(title), cleanQuery(keywords.join(' '))].filter(q => q.length >= 3))];
  const warnings = [];
  if (!queries.length) return { candidates: [], warnings: ['no title/keywords: external lookup skipped'] };

  const tasks = [];
  for (const q of queries) {
    tasks.push(['OpenAlex', searchOpenAlex(q, { apiKey: env.OPENALEX_API_KEY })]);
    if (env.CORE_API_KEY) tasks.push(['CORE', searchCore(q, { apiKey: env.CORE_API_KEY })]);
  }
  const candidates = [];
  const failed = new Map();
  const results = await Promise.allSettled(tasks.map(t => t[1]));
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') candidates.push(...r.value);
    else failed.set(tasks[i][0], r.reason.message);
  });
  for (const [name, msg] of failed) warnings.push(`${name} lookup failed: ${msg}`);
  if (!env.CORE_API_KEY) warnings.push('CORE_API_KEY not set: full-text lookup in CORE skipped');

  // de-duplicate by URL
  const seen = new Set();
  return {
    candidates: candidates.filter(c => !c.url || (!seen.has(c.url) && seen.add(c.url))),
    warnings,
  };
}

module.exports = { rebuildAbstract, cleanQuery, searchOpenAlex, searchCore, findExternalCandidates };
