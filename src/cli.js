#!/usr/bin/env node
'use strict';
// Usage:
//   node src/cli.js <folder-of-pdfs>            compare all PDFs of the folder with each other
//   node src/cli.js <folder> --external         also look each one up in OpenAlex / CORE
//   node src/cli.js <folder> --json             machine-readable output

const fs = require('fs');
const path = require('path');
const { pdfToText } = require('./check');
const { checkWithinEvent, scoreAgainst } = require('./similarity');
const { findExternalCandidates } = require('./sources');

async function main() {
  const args = process.argv.slice(2);
  const dir = args.find(a => !a.startsWith('--'));
  const json = args.includes('--json');
  const external = args.includes('--external');
  if (!dir) {
    console.error('Usage: node src/cli.js <folder-of-pdfs> [--external] [--json]');
    process.exit(1);
  }

  const files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.pdf'));
  const papers = [];
  for (const f of files) {
    try {
      const text = await pdfToText(fs.readFileSync(path.join(dir, f)));
      if (text.trim().length < 200) {
        console.error(`Skipped ${f}: too little text extracted (scanned PDF without OCR?)`);
        continue;
      }
      papers.push({ id: f, title: path.basename(f, '.pdf'), text });
    } catch (e) {
      console.error(`Skipped ${f}: ${e.message}`);
    }
  }

  const pairs = checkWithinEvent(papers);
  const report = { papers: papers.length, pairs };

  if (external) {
    report.external = [];
    for (const p of papers) {
      const firstLine = p.text.split('\n').map(s => s.trim()).find(s => s.length > 15) || p.title;
      const { candidates, warnings } = await findExternalCandidates({ title: firstLine });
      const r = scoreAgainst(p.text, candidates);
      report.external.push({ paper: p.id, score: r.score, level: r.level, sources: r.sources.slice(0, 5), warnings });
    }
  }

  if (json) return console.log(JSON.stringify(report, null, 2));

  console.log(`\n${papers.length} papers checked\n`);
  console.log('Within-event matches:');
  if (!pairs.length) console.log('  none');
  for (const p of pairs) {
    console.log(`  [${p.level.toUpperCase()}] ${p.a} <-> ${p.b}  ` +
      `(${p.aInB}% of A in B, ${p.bInA}% of B in A, Jaccard ${p.jaccard}%)`);
  }
  if (report.external) {
    console.log('\nOpen-access sources:');
    for (const e of report.external) {
      console.log(`  [${e.level.toUpperCase()}] ${e.paper}: ${e.score}%`);
      for (const s of e.sources) console.log(`      ${s.score}%  ${s.title}  ${s.url}`);
      for (const w of e.warnings) console.log(`      note: ${w}`);
    }
  }
}

main().catch(e => { console.error(e); process.exit(1); });
