// End-to-end smoke test of the BUNDLED panel (dist/panel.js) in jsdom with mocked chrome.*, Worker and Groq HTTP.
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const html = readFileSync('dist/panel.html', 'utf8');
const code = readFileSync('dist/panel.js', 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { if (await fn()) return; } catch {} await sleep(30); }
  throw new Error('timeout waiting for: ' + label);
}

function makeTranscript(nWords, topicWords = {}) {
  const segs = [];
  let w = 0, t = 0;
  while (w < nWords) {
    const text = Array.from({ length: 12 }, (_, i) => topicWords[w + i] || `word${(w + i) % 97}`).join(' ');
    segs.push({ start: t, text }); w += 12; t += 4;
  }
  return segs;
}

async function runScenario({ name, embedderBroken = false, words = 1200, videos }) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'chrome-extension://testid/panel.html' });
  const win = dom.window;
  const stats = { chat: 0, stream: 0, models: 0, transcript: 0, embedCalls: 0, initCalls: 0, prompts: [] };
  const storage = { groqKey: 'gsk_test' };
  const listeners = { activated: [], updated: [], focus: [], message: [] };
  let currentTab = { id: 1, url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'tab' };

  // ---- chrome mock
  win.chrome = {
    storage: { local: {
      get: async (keys) => { const ks = typeof keys === 'string' ? [keys] : keys; const o = {}; for (const k of ks) if (k in storage) o[k] = structuredClone(storage[k]); return o; },
      set: async (o) => { Object.assign(storage, structuredClone(o)); },
      remove: async (ks) => { for (const k of [].concat(ks)) delete storage[k]; },
    } },
    tabs: {
      query: async () => [currentTab],
      sendMessage: async (tabId, msg) => {
        if (msg.type === 'TUBECHAT_GET_TRANSCRIPT') {
          stats.transcript++;
          const v = videos[msg.videoId];
          return { ok: true, videoId: msg.videoId, title: v.title, source: 'test', lang: 'en', segments: v.segments };
        }
        return { ok: true };
      },
      onActivated: { addListener: (f) => listeners.activated.push(f) },
      onUpdated: { addListener: (f) => listeners.updated.push(f) },
    },
    windows: { onFocusChanged: { addListener: (f) => listeners.focus.push(f) } },
    runtime: { getURL: (p) => 'chrome-extension://testid/' + p, onMessage: { addListener: (f) => listeners.message.push(f) } },
    scripting: { executeScript: async () => {} },
  };

  // ---- Worker mock: bag-of-words hash embedding (384-d, L2-normalised)
  class FakeWorker {
    constructor(url, opts) { assert.match(url, /embed-worker\.js$/); assert.equal(opts.type, 'module'); }
    postMessage(m) {
      setTimeout(() => {
        if (embedderBroken) return this.onmessage({ data: { id: m.id, type: 'error', message: 'Failed to fetch model (offline)' } });
        if (m.type === 'init') {
          stats.initCalls++;
          this.onmessage({ data: { type: 'progress', data: { status: 'progress', file: 'onnx/model_quantized.onnx', loaded: 5, total: 10 } } });
          this.onmessage({ data: { type: 'progress', data: { status: 'progress', file: 'onnx/model_quantized.onnx', loaded: 10, total: 10 } } });
          return this.onmessage({ data: { id: m.id, type: 'ready' } });
        }
        stats.embedCalls++;
        const dim = 384, flat = new Float32Array(m.texts.length * dim);
        m.texts.forEach((txt, r) => {
          for (const tok of txt.toLowerCase().split(/\W+/).filter(Boolean)) {
            let h = 0; for (const ch of tok) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
            flat[r * dim + (h % dim)] += 1;
          }
          let n = 0; for (let i = 0; i < dim; i++) n += flat[r * dim + i] ** 2; n = Math.sqrt(n) || 1;
          for (let i = 0; i < dim; i++) flat[r * dim + i] /= n;
        });
        this.onmessage({ data: { id: m.id, type: 'result', flat, dim, n: m.texts.length } });
      }, 5);
    }
    terminate() {}
  }
  win.Worker = FakeWorker;

  // ---- Groq HTTP mock
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
  win.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.includes('/models')) {
      stats.models++;
      return json({ object: 'list', data: [
        { id: 'whisper-large-v3', object: 'model', owned_by: 'OpenAI', active: true, context_window: 448 },
        { id: 'llama-3.3-70b-versatile', object: 'model', owned_by: 'Meta', active: true, context_window: 131072 },
        { id: 'llama-3.1-8b-instant', object: 'model', owned_by: 'Meta', active: true, context_window: 131072 },
        { id: 'meta-llama/llama-guard-4-12b', object: 'model', owned_by: 'Meta', active: true, context_window: 131072 },
      ] });
    }
    if (url.includes('/chat/completions')) {
      const body = JSON.parse(init.body);
      stats.chat++;
      stats.prompts.push(body.messages.at(-1).content);
      assert.ok(body.model, 'model is sent');
      const isAnswer = /Transcript excerpts:/.test(body.messages.at(-1).content);
      const text = isAnswer ? 'The speaker explains it at [0:08]. **Quartz** is mentioned.' : '**Overview** – A test video.\n\n- point one\n- point two';
      if (!body.stream) return json({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '<think>hidden</think>- section note' }, finish_reason: 'stop' }] });
      stats.stream++;
      const enc = new TextEncoder();
      const parts = text.match(/.{1,12}/gs);
      const sse = parts.map((p) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: p } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(sse)); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    throw new Error('unexpected fetch ' + url);
  };
  for (const k of ['Response', 'Request', 'Headers', 'ReadableStream', 'TextEncoder', 'TextDecoder', 'FormData', 'Blob', 'structuredClone'])
    if (!win[k]) win[k] = globalThis[k];
  win.navigator.clipboard = { writeText: async () => {} };

  win.eval(code);
  const $ = (s) => win.document.querySelector(s);
  const text = (s) => $(s)?.textContent || '';
  const switchTab = async (tab) => { currentTab = tab; listeners.activated.forEach((f) => f({})); await sleep(450); };

  // 1) pipeline for video A
  await until(() => $('#model').options.length === 2 || $('#model').options.length === 4, 'model list');
  const opts = [...$('#model').options].map((o) => o.value);
  assert.deepEqual(opts, ['llama-3.1-8b-instant', 'llama-3.3-70b-versatile'], 'non-chat models filtered, list from API');
  assert.equal($('#model').value, 'llama-3.1-8b-instant');
  await until(() => !$('#q').disabled, 'composer enabled after summary');
  assert.match(text('#summary'), /Overview/);
  await until(() => /Semantic search ready|Keyword search/.test(text('#steps')), 'index finished');
  assert.match(text('#steps'), name.includes('keyword') ? /Keyword search/ : /Semantic search ready/);
  console.log(`[${name}] steps:`, text('#steps').replace(/\s+/g, ' ').trim());
  const summaryCalls = stats.chat;

  // 2) ask a question
  const keyWord = 'quartz';
  $('#q').value = `What does he say about ${keyWord} crystals?`;
  $('#composer').requestSubmit();
  await until(() => win.document.querySelectorAll('.msg.assistant .body').length === 1 && !win.document.querySelector('.msg.assistant .muted'), 'answer');
  await sleep(100);
  const ans = $('.msg.assistant');
  assert.match(ans.textContent, /Quartz/);
  assert.ok(ans.querySelector('details.how'), 'has "How this was answered"');
  assert.equal(ans.querySelectorAll('.hit').length, 2, 'exactly 2 chunks shown');
  const hitText = [...ans.querySelectorAll('.hit p')].map((p) => p.textContent);
  assert.ok(hitText[0].toLowerCase().includes(keyWord), 'top chunk contains the topic word');
  assert.ok(stats.prompts.at(-1).includes(hitText[0]) && stats.prompts.at(-1).includes(hitText[1]), 'LLM prompt contains exactly the 2 retrieved chunks');
  assert.equal((stats.prompts.at(-1).match(/\[Excerpt \d/g) || []).length, 2);
  if (!embedderBroken) {
    assert.match(ans.querySelector('.how-body').textContent, /384 dims/);
    const scores = [...ans.querySelectorAll('.hit .score')].map((s) => parseFloat(s.textContent));
    assert.ok(scores[0] >= scores[1] && scores[0] > 0, 'cosine scores sorted: ' + scores);
    assert.ok(ans.querySelectorAll('.vec').length >= 1 && ans.querySelector('pre').textContent.split(',').length === 384, 'full vector available');
    console.log(`[${name}] scores`, scores);
  } else {
    assert.match(ans.querySelector('.how-body').textContent, /keyword search/);
  }
  assert.ok(ans.querySelector('.ts'), 'timestamp chip rendered');

  // 3) switch tabs: another video, then back -> nothing recomputed
  const before = { ...stats, prompts: 0 };
  await switchTab({ id: 2, url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'b' });
  await until(() => text('#vtitle') === videos.bbbbbbbbbbb.title, 'second video title');
  assert.equal(win.document.querySelectorAll('.msg').length, 0, 'fresh chat for second video');
  await until(() => !$('#q').disabled, 'second video ready', 15000);
  await switchTab({ id: 1, url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'a' });
  await until(() => text('#vtitle') === videos.aaaaaaaaaaa.title, 'back to first');
  assert.equal(win.document.querySelectorAll('.msg').length, 2, 'chat restored from cache');
  assert.match(text('#summary'), /Overview/);
  const afterTranscript = stats.transcript;
  assert.equal(afterTranscript, 2, 'transcript fetched once per video only');
  await switchTab({ id: 3, url: 'https://example.com/', title: 'x' });
  assert.ok(!$('#empty').hidden, 'non-YouTube tab shows empty state');
  await switchTab({ id: 1, url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'a' });
  assert.equal(stats.transcript, 2);

  // 4) persisted in chrome.storage.local
  await sleep(500);
  const saved = storage['ytrag:v1:aaaaaaaaaaa'];
  assert.ok(saved && saved.summary && saved.messages.length === 2 && saved.chunks.length > 1, 'persisted');
  assert.equal(!!saved.emb, !embedderBroken);
  console.log(`[${name}] OK  (chat calls: ${stats.chat}, streamed: ${stats.stream}, embed calls: ${stats.embedCalls}, saved emb: ${saved.emb ? saved.emb.n + 'x' + saved.emb.dim : 'none'})`);
  return { stats, storage, win };
}

const topic = (id) => ({ title: 'Video ' + id, segments: makeTranscript(1200, { 400: 'quartz', 401: 'crystals', 402: 'quartz', 403: 'crystals' }) });
const videos = { aaaaaaaaaaa: topic('A'), bbbbbbbbbbb: topic('B') };

await runScenario({ name: 'embeddings', videos });
await runScenario({ name: 'keyword fallback', embedderBroken: true, videos });

// long video: at most 8 sampled sections + 1 merge
{
  const long = { aaaaaaaaaaa: { title: 'Long', segments: makeTranscript(30000, { 400: 'quartz', 401: 'crystals' }) }, bbbbbbbbbbb: topic('B') };
  const r = await runScenario({ name: 'long video', videos: long });
  const sectionCalls = r.stats.prompts.filter((p) => /sampled from a long video/.test(p)).length;
  const mergeCalls = r.stats.prompts.filter((p) => /sections sampled evenly/.test(p)).length;
  console.log('[long] section calls:', sectionCalls, 'merge calls:', mergeCalls);
  assert.equal(sectionCalls, 8); assert.equal(mergeCalls, 1);
  assert.match(r.win.document.querySelector('#summary').textContent, /8 sampled sections/);
}
console.log('SMOKE OK');
process.exit(0);
