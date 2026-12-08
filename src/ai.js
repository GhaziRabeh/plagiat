'use strict';
// AI-style estimate: a heuristic from writing style, NOT proof that a text was written by AI.
// No tool can reliably tell AI text from human text; detectors also flag text written by people,
// especially by non-native English writers. Use this only as a hint to read a paper more closely.
//
// Signals:
//   1. phrases that AI chatbots overuse ("delve into", "plays a pivotal role", ...), per 1000 words
//   2. uniform sentence lengths (people vary their sentence length more: "burstiness")

const MIN_WORDS = 300;

const PHRASES = [
  'delve', 'delves', 'delving', 'delved',
  'in the realm of', 'the realm of',
  'it is important to note', 'it is worth noting', 'it should be noted that',
  'plays a crucial role', 'play a crucial role', 'plays a pivotal role', 'play a pivotal role', 'pivotal',
  'plays a vital role', 'play a vital role',
  'seamless', 'seamlessly',
  'underscores', 'underscore the', 'underscoring',
  'intricate', 'intricacies', 'multifaceted',
  'foster', 'fosters', 'fostering',
  'paramount', 'tapestry', 'testament to',
  'showcase', 'showcases', 'showcasing',
  'holistic', 'ever-evolving', 'ever-changing', 'rapidly evolving landscape', 'evolving landscape',
  'cutting-edge', 'harness the power', 'harnessing the power',
  'navigate the complexities', 'navigating the complexities',
  'in today\'s', 'shed light on', 'sheds light on', 'shedding light on',
  'embark', 'embarks', 'unlock the potential', 'unlocking the potential',
  'game-changer', 'game changer', 'revolutionize', 'revolutionizes', 'revolutionizing',
  'meticulous', 'meticulously', 'commendable', 'noteworthy',
  'valuable insights', 'invaluable', 'a myriad of', 'myriad',
  'robust and scalable', 'comprehensive overview', 'key takeaways',
];

const phraseRe = new RegExp(
  `\\b(?:${PHRASES
    .sort((a, b) => b.length - a.length)
    .map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, '[\'’]').replace(/\s+/g, '\\s+'))
    .join('|')})(?=\\W|$)`,
  'gi',
);

const clamp01 = x => Math.max(0, Math.min(1, x));

function aiEstimate(text) {
  const str = String(text || '');
  const flat = str.replace(/-\s*\n\s*/g, '').replace(/\s+/g, ' ');
  const words = (flat.match(/[\p{L}\p{N}]+/gu) || []).length;
  if (words < MIN_WORDS) {
    return { score: null, level: null, note: `Too short for an estimate (needs ${MIN_WORDS}+ words, has ${words}).`, phrases: [] };
  }

  const phrases = [];
  let m;
  phraseRe.lastIndex = 0;
  while ((m = phraseRe.exec(str)) !== null) phrases.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  const per1000 = (phrases.length / words) * 1000;

  // sentence length variation, only on prose-like sentences
  const sentences = flat.split(/(?<=[.!?])\s+(?=[A-Z])/)
    .map(s => (s.match(/[\p{L}\p{N}]+/gu) || []).length)
    .filter(n => n >= 4 && n <= 80);
  let cv = null;
  if (sentences.length >= 8) {
    const mean = sentences.reduce((a, b) => a + b, 0) / sentences.length;
    const sd = Math.sqrt(sentences.reduce((a, b) => a + (b - mean) ** 2, 0) / sentences.length);
    cv = sd / mean;
  }

  const phraseScore = clamp01(per1000 / 6); // 6+ such phrases per 1000 words -> maximum
  const uniformScore = cv === null ? 0.5 : clamp01((0.65 - cv) / 0.35); // cv 0.30 or less -> maximum
  const score = Math.round(100 * (0.55 * phraseScore + 0.45 * uniformScore));

  const counts = {};
  phrases.forEach(p => { const k = p.text.toLowerCase().replace(/\s+/g, ' '); counts[k] = (counts[k] || 0) + 1; });

  return {
    score,
    level: score >= 60 ? 'high' : score >= 35 ? 'medium' : 'low',
    note: 'Estimate from writing style only, not proof. AI detectors also flag text written by people.',
    signals: {
      words,
      aiPhrases: phrases.length,
      aiPhrasesPer1000Words: Math.round(per1000 * 10) / 10,
      topPhrases: Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([p, n]) => ({ phrase: p, count: n })),
      sentences: sentences.length,
      sentenceLengthVariation: cv === null ? null : Math.round(cv * 100) / 100,
    },
    phrases,
  };
}

module.exports = { aiEstimate, PHRASES };
