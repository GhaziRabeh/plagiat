'use strict';
// Reworded text ("same meaning, other words"):
//   each word -> light stem -> synonym group head (its "meaning")
//   -> compare sentences of the paper with sentences of a source by shared meanings (Dice).
// Catches synonym swaps and reordered words. It does not catch deep paraphrase or translation.

const MIN_TERMS = 6; // a sentence needs 6 meaningful words to be compared
const MIN_SHARED_TERMS = 5; // and must share at least 5 meanings with the source sentence
const MIN_SIMILARITY = 0.6; // Dice coefficient on the sets of meanings

/** Light English stemmer: "controlled", "controlling", "controls" -> "control". */
function stem(w) {
  if (w.length <= 2 || /\d/.test(w)) return w;
  let s = w.replace(/is(e|ed|es|ing|ation|ations)$/, 'iz$1');
  const strip = (suffix, repl = '', min = 2) => {
    if (!s.endsWith(suffix)) return false;
    const base = s.slice(0, -suffix.length);
    if (base.length < min || !/[aeiouy]/.test(base)) return false;
    s = base + repl;
    return true;
  };
  // 1. plurals and 3rd person
  strip('ies', 'y') || (/(ss|sh|ch|x|z)es$/.test(s) && strip('es')) ||
    (/[^s]s$/.test(s) && !/(is|us)$/.test(s) && strip('s'));
  // 2. verb and noun endings
  strip('ations', 'ate', 3) || strip('ation', 'ate', 3) || strip('ment', '', 4) ||
    strip('ied', 'y') || strip('ingly', '', 3) || strip('ing') ||
    (!s.endsWith('eed') && (strip('edly', '', 3) || strip('ed'))) || strip('ly', '', 4);
  if (/([^aeiousz])\1$/.test(s)) s = s.slice(0, -1); // controll -> control, stopp -> stop
  if (s.length > 2 && s.endsWith('e')) s = s.slice(0, -1); // use / used / using -> us
  return s;
}

// Words with the same meaning in technical/academic English. The first word names the group.
const GROUPS = `
use utilize utilise employ apply exploit adopt
show demonstrate illustrate indicate reveal exhibit display
propose present introduce suggest offer
method approach technique scheme strategy methodology procedure
result outcome finding
improve enhance boost refine upgrade
increase raise augment rise grow expand amplify
decrease reduce lower diminish decline drop cut shrink lessen
large big huge considerable substantial sizable vast
small little minor slight tiny modest
important significant crucial essential vital critical key fundamental
fast quick rapid swift speedy
problem issue challenge difficulty
goal aim objective purpose target
investigate examine analyze analyse explore inspect scrutinize
paper article manuscript contribution
perform conduct execute carry accomplish implement
obtain get acquire achieve attain gain reach yield
create build construct develop generate produce
design devise formulate
need require necessitate demand
help assist aid support facilitate
begin start commence initiate launch
finish end terminate conclude complete
choose select pick opt
evaluate assess appraise judge
measure quantify gauge
predict forecast anticipate foresee
estimate approximate
error mistake inaccuracy deviation
accurate precise exact correct
accuracy precision exactness correctness
faster quicker speedier
robust resilient reliable dependable
efficient effective
framework architecture structure
system plant
control regulate govern steer
controller regulator compensator
data dataset information
feature characteristic attribute property trait
optimal best optimum ideal
change modify alter vary adjust adapt
also additionally furthermore moreover besides likewise
however nevertheless nonetheless although though whereas
therefore thus hence consequently accordingly
because since due owing
many numerous several various multiple diverse
often frequently commonly usually typically generally
mainly mostly primarily chiefly largely predominantly principally
new novel original innovative
recent latest modern contemporary
existing conventional traditional classical standard classic
describe explain detail outline
fault failure defect malfunction anomaly
detect identify recognize discover spot
ensure guarantee assure
allow enable permit let
consider regard deem
different distinct dissimilar
same identical equal equivalent
easy simple straightforward
difficult hard complicated
verify validate confirm check
benefit advantage merit strength
drawback disadvantage limitation shortcoming weakness
main principal primary major chief central
whole entire total overall
area field domain
way manner
able capable
very highly extremely greatly
first initially firstly
finally lastly eventually ultimately
time period duration interval
speed velocity
vehicle car automobile
behavior behaviour conduct
solve resolve address tackle handle
combine merge integrate unite join
compute calculate determine derive
obvious clear evident apparent
proper appropriate suitable adequate
type kind sort category class
part portion component element piece
enough sufficient
possible feasible viable
`;

const CANON = new Map();
for (const line of GROUPS.trim().split('\n')) {
  const words = line.trim().split(/\s+/).map(stem);
  for (const w of words) if (!CANON.has(w)) CANON.set(w, words[0]); // first group wins
}

/** The "meaning" of a normalized word: its stem, or its synonym group. */
function canon(w) {
  const s = stem(w);
  return CANON.get(s) || s;
}

/**
 * Split a token list into sentences: [{ from, to, terms:Set }] (token indexes, inclusive).
 * A sentence ends at ". ", "! ", "? " or a blank line between two tokens.
 */
function sentences(text, tokens) {
  const out = [];
  let from = 0;
  for (let i = 0; i < tokens.length; i++) {
    const last = i === tokens.length - 1;
    const gap = last ? '' : text.slice(tokens[i].e, tokens[i + 1].s);
    if (last || /[.!?]["')\]]*\s|\n\s*\n/.test(gap)) {
      const terms = new Set();
      for (let j = from; j <= i; j++) terms.add(tokens[j].c);
      out.push({ from, to: i, terms });
      from = i + 1;
    }
  }
  return out;
}

function addCanon(tokens) {
  for (const t of tokens) if (t.c === undefined) t.c = canon(t.w);
  return tokens;
}

/**
 * Best reworded match in one source for each paper sentence.
 * Returns Map(paperSentenceIndex -> { sim, src: sourceSentence }).
 */
function matchSentences(inSents, srcSents) {
  const index = new Map();
  srcSents.forEach((s, k) => {
    if (s.terms.size < MIN_TERMS) return;
    for (const t of s.terms) {
      if (!index.has(t)) index.set(t, []);
      index.get(t).push(k);
    }
  });
  const best = new Map();
  inSents.forEach((s, i) => {
    if (s.terms.size < MIN_TERMS) return;
    const shared = new Map();
    for (const t of s.terms) for (const k of index.get(t) || []) shared.set(k, (shared.get(k) || 0) + 1);
    let top = null;
    for (const [k, n] of shared) {
      if (n < MIN_SHARED_TERMS) continue;
      const sim = (2 * n) / (s.terms.size + srcSents[k].terms.size);
      if (sim >= MIN_SIMILARITY && (!top || sim > top.sim)) top = { sim, src: srcSents[k] };
    }
    if (top) best.set(i, top);
  });
  return best;
}

/**
 * Word marks for a matched pair of sentences:
 *   1 = same word, 2 = other word with the same meaning (synonym), 0 = no counterpart.
 * Also returns the synonym swaps [{ input, source }].
 */
function markPair(inTokens, inSent, srcTokens, srcSent) {
  const stemsOf = (tokens, s) => {
    const m = new Map();
    for (let j = s.from; j <= s.to; j++) {
      const t = tokens[j];
      if (!m.has(t.c)) m.set(t.c, new Set());
      m.get(t.c).add(stem(t.w));
    }
    return m;
  };
  const inMeanings = stemsOf(inTokens, inSent);
  const srcMeanings = stemsOf(srcTokens, srcSent);
  const mark = (tokens, s, other) => {
    const mask = new Map();
    for (let j = s.from; j <= s.to; j++) {
      const t = tokens[j];
      const o = other.get(t.c);
      mask.set(j, !o ? 0 : o.has(stem(t.w)) ? 1 : 2);
    }
    return mask;
  };
  const swaps = [];
  const seen = new Set();
  for (let j = inSent.from; j <= inSent.to; j++) {
    const t = inTokens[j];
    const o = srcMeanings.get(t.c);
    if (!o || o.has(stem(t.w)) || seen.has(t.c)) continue;
    seen.add(t.c);
    const w = srcTokens.slice(srcSent.from, srcSent.to + 1).find(x => x.c === t.c);
    swaps.push({ input: t.w, source: w ? w.w : [...o][0] });
  }
  return { inMask: mark(inTokens, inSent, srcMeanings), srcMask: mark(srcTokens, srcSent, inMeanings), swaps };
}

module.exports = {
  MIN_TERMS, MIN_SHARED_TERMS, MIN_SIMILARITY,
  stem, canon, sentences, addCanon, matchSentences, markPair,
};
