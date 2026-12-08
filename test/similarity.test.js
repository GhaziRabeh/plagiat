'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { fingerprints, compare, scoreAgainst, checkWithinEvent, stripReferences, normalize } = require('../src/similarity');
const { rebuildAbstract } = require('../src/sources');

const BASE = 'We propose an adaptive sliding mode controller for quadrotor drones that guarantees robust ' +
  'tracking under wind disturbances and model uncertainty. The controller estimates the unknown bounds ' +
  'online and adjusts the switching gain, which reduces chattering while keeping finite time convergence. ' +
  'Simulations and indoor flight experiments show a forty percent reduction of the tracking error compared ' +
  'with a classical proportional integral derivative controller tuned by hand.';
const COPY = 'In this paper ' + BASE.replace('We propose', 'we present') + ' Future work covers outdoor tests.';
const OTHER = 'A mixed integer linear program schedules household appliances in a smart grid so that the ' +
  'electricity bill is minimized while user comfort constraints and the contracted power limit are respected. ' +
  'A rolling horizon heuristic solves large instances in seconds on a standard laptop computer.';

test('normalize removes case, accents, punctuation and stop-words', () => {
  assert.deepStrictEqual(normalize('The Résumé, of THE model!'), ['resume', 'model']);
});

test('identical text has 100% containment', () => {
  const fp = fingerprints(BASE);
  assert.strictEqual(compare(fp, fp).containment, 1);
});

test('lightly edited copy is detected, unrelated text is not', () => {
  const a = fingerprints(BASE);
  assert.ok(compare(a, fingerprints(COPY)).containment > 0.7);
  assert.strictEqual(compare(a, fingerprints(OTHER)).matched.size, 0);
});

test('scoreAgainst reports the matching source only', () => {
  const r = scoreAgainst(COPY, [
    { title: 'Original', url: 'u1', text: BASE },
    { title: 'Unrelated', url: 'u2', text: OTHER },
  ]);
  assert.ok(r.score > 70, `score ${r.score}`);
  assert.strictEqual(r.level, 'high');
  assert.deepStrictEqual(r.sources.map(s => s.title), ['Original']);
});

test('checkWithinEvent finds the duplicate pair', () => {
  const pairs = checkWithinEvent([
    { id: 'P1', title: 'a', text: BASE },
    { id: 'P2', title: 'b', text: COPY },
    { id: 'P3', title: 'c', text: OTHER },
  ]);
  assert.strictEqual(pairs.length, 1);
  assert.deepStrictEqual([pairs[0].a, pairs[0].b], ['P1', 'P2']);
});

test('stripReferences cuts the bibliography', () => {
  const body = 'Introduction text. '.repeat(50);
  const t = `${body}\nREFERENCES\n[1] A. Author, Some paper, 2020.`;
  assert.ok(!stripReferences(t).includes('[1]'));
});

test('rebuildAbstract restores OpenAlex inverted index', () => {
  assert.strictEqual(rebuildAbstract({ hello: [0], world: [1, 3], big: [2] }), 'hello world big world');
});

test('cleanQuery removes search syntax characters', () => {
  const { cleanQuery } = require('../src/sources');
  assert.strictEqual(cleanQuery('PaperCept System: "a (b)" AND c-d -e'), 'PaperCept System a b and c-d e');
});

test('guessTitle joins a title continued on the next line', () => {
  const { guessTitle } = require('../src/check');
  assert.strictEqual(guessTitle('Test Submission for the PaperCept System:\nChecking PDF Compliance\nA. Author'),
    'Test Submission for the PaperCept System: Checking PDF Compliance');
});

test('scoreAgainst returns copied passages and red highlights', () => {
  const r = scoreAgainst(COPY, [{ title: 'Original', url: 'u1', text: BASE }]);
  const s = r.sources[0];
  assert.ok(s.passages.length >= 1);
  const copied = s.passages[0].input.filter(x => x.m).map(x => x.t).join(' ');
  assert.ok(copied.includes('sliding mode controller'));
  assert.ok(s.passages[0].source.some(x => x.m));
  assert.ok(r.highlights.length >= 1);
  const h = r.highlights[0];
  assert.ok(COPY.slice(h.start, h.end).includes('quadrotor'));
  // "Future work covers outdoor tests" is not in the source, so it is not highlighted
  const end = COPY.indexOf('Future work');
  assert.ok(r.highlights.every(x => x.end <= end));
});

test('aiEstimate: too short, plain text low, AI-style phrases higher', () => {
  const { aiEstimate } = require('../src/ai');
  assert.strictEqual(aiEstimate('Short text.').score, null);
  const plain = (BASE + ' ').repeat(6);
  const ai = ('In today\'s rapidly evolving landscape, it is important to note that drones play a pivotal role. ' +
    'This study delves into the intricate tapestry of control and showcases a seamless and holistic approach. ').repeat(12);
  const a = aiEstimate(plain);
  const b = aiEstimate(ai);
  assert.ok(b.score > a.score, `${b.score} > ${a.score}`);
  assert.ok(b.phrases.length > 10);
});

test('reworded sentences (synonyms, other order) are found, unrelated text is not', () => {
  const { stem, canon } = require('../src/paraphrase');
  assert.strictEqual(stem('controlling'), 'control');
  assert.strictEqual(canon('utilized'), canon('used'));
  assert.strictEqual(canon('enhances'), canon('improved'));

  const src = 'The proposed controller guarantees robust tracking under wind disturbances and model uncertainty. '
    + 'Simulations show a large reduction of the tracking error compared with a classical controller.';
  const reworded = 'Our new regulator ensures resilient tracking despite wind disturbances and uncertainty of the model. '
    + 'A completely different sentence about the history of medieval architecture in southern Europe.';
  const r = scoreAgainst(reworded, [{ title: 'S', url: 'u', text: src }]);
  assert.strictEqual(r.score, 0); // nothing copied word for word
  assert.ok(r.reworded.score > 30 && r.reworded.score < 70, `reworded ${r.reworded.score}`);
  const p = r.sources[0].reworded[0];
  assert.ok(p.synonyms.some(w => w.input === 'ensures' && w.source === 'guarantees'));
  assert.ok(p.input.some(x => x.m === 2));
  assert.ok(r.highlights.every(h => h.type === 'reworded'));

  const other = scoreAgainst('Smart grid appliance scheduling minimizes the electricity bill while user comfort constraints are respected in every household.',
    [{ title: 'S', url: 'u', text: src }]);
  assert.strictEqual(other.similarity.score, 0);
});
