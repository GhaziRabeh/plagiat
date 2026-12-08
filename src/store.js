'use strict';
// Per-event storage of submission texts, so each new paper is compared with earlier ones.
// Texts stay on this server (data/<event>.json).

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.SIMILARITY_DATA_DIR || path.join(__dirname, '..', 'data');

function fileFor(event) {
  const safe = String(event || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(DATA_DIR, `${safe}.json`);
}

function loadEvent(event) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(event), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
}

function saveEvent(event, papers) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = fileFor(event);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(papers));
  fs.renameSync(tmp, file);
}

/** Store (or replace) a paper and return the event's other papers. */
function upsertPaper(event, paper) {
  const papers = loadEvent(event);
  papers[paper.id] = { id: paper.id, title: paper.title || '', text: paper.text, savedAt: new Date().toISOString() };
  saveEvent(event, papers);
  return Object.values(papers).filter(p => p.id !== paper.id);
}

function removePaper(event, id) {
  const papers = loadEvent(event);
  const existed = id in papers;
  delete papers[id];
  saveEvent(event, papers);
  return existed;
}

module.exports = { loadEvent, upsertPaper, removePaper, DATA_DIR };
