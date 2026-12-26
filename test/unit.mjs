import assert from 'node:assert/strict';
import * as rag from '../src/rag.js';
import { planSections } from '../src/llm.js';

// chunking
const words = Array.from({ length: 1000 }, (_, i) => ({ w: 'w' + i, t: i }));
const chunks = rag.chunkWords(words);
assert.equal(chunks[0].text.split(' ').length, 150);
assert.equal(chunks[1].text.split(' ')[0], 'w125');                       // step = 150 - 25
assert.equal(chunks[0].text.split(' ').slice(-25).join(' '), chunks[1].text.split(' ').slice(0, 25).join(' ')); // 25 overlap
assert.equal(chunks.at(-1).text.split(' ').at(-1), 'w999');
assert.deepEqual(rag.wordsFromChunks(chunks), words.map((x) => x.w));     // lossless rebuild
assert.equal(rag.chunkWords(words.slice(0, 40)).length, 1);
console.log('chunks:', chunks.length, 'last chunk words:', chunks.at(-1).text.split(' ').length);

// cosine / top-k
const a = Float32Array.from([1, 0, 0]), b = Float32Array.from([0.9, 0.1, 0]), c = Float32Array.from([0, 1, 0]);
assert.deepEqual(rag.topKCosine(a, [c, b, a], 2).map((x) => x.idx), [2, 1]);

// pack / unpack
const vecs = [Float32Array.from([0.1, -0.2, 0.3]), Float32Array.from([1, 2, 3])];
const un = rag.unpackVectors(rag.packVectors(vecs));
assert.deepEqual(Array.from(un[1]), [1, 2, 3]);
assert.ok(Math.abs(un[0][1] + 0.2) < 1e-6);

// keyword fallback
const kc = [{ text: 'we talk about cooking pasta with tomato sauce' }, { text: 'the history of the roman empire and its emperors' }, { text: 'gardening tips for tomatoes' }];
const kw = rag.keywordSearch('how do I cook pasta?', kc, 2);
assert.equal(kw.hits[0].idx, 0);

// misc
assert.equal(rag.fmtTime(75), '1:15'); assert.equal(rag.fmtTime(3725), '1:02:05');
assert.equal(rag.stripThink('<think>hmm</think>Answer'), 'Answer');
assert.equal(rag.stripThink('<think>still thinking'), '');
assert.equal(rag.videoIdFromUrl('https://www.youtube.com/watch?v=abcdefghijk&t=3'), 'abcdefghijk');
assert.equal(rag.videoIdFromUrl('https://www.youtube.com/'), null);

// long-video sampling: never more than 8 sections
for (const n of [2000, 3500, 3600, 9000, 40000]) {
  const p = planSections(Array.from({ length: n }, () => 'x'));
  console.log(n, 'words ->', p.single ? 'single pass' : p.sections.length + ' sections', 'coverage', p.coverage.toFixed(2));
  assert.ok(p.sections.length <= 8);
}
console.log('UNIT OK');
