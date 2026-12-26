// Side panel: orchestrates transcript -> chunks -> embeddings (worker) -> summary (Groq) -> RAG chat.
import { Embedder } from './embed-client.js';
import * as store from './store.js';
import * as llm from './llm.js';
import {
  flattenWords, chunkWords, wordsFromChunks, topKCosine, keywordSearch,
  packVectors, unpackVectors, fmtTime, videoIdFromUrl, norm,
} from './rag.js';
import { renderMarkdown, esc } from './md.js';

const $ = (sel) => document.querySelector(sel);
const el = {
  main: $('#main'), settings: $('#settings'), btnSettings: $('#btn-settings'),
  key: $('#key'), saveKey: $('#save-key'), model: $('#model'), reload: $('#reload-models'),
  settingsMsg: $('#settings-msg'), clearCache: $('#clear-cache'),
  empty: $('#empty'), video: $('#video'), title: $('#vtitle'), steps: $('#steps'),
  summary: $('#summary'), chat: $('#chat'), composer: $('#composer'), q: $('#q'), send: $('#send'),
};

const EMBED_BATCH = 8;
const TOP_K = 2;

let settings = { key: '', model: '' };
let models = [];
let modelsError = '';
let modelsLoading = false;
let modelsReady = Promise.resolve();
let modelPct = null;

const sessions = new Map(); // videoId -> session (summary, chat, chunks, embeddings…)
let activeId = null;
let activeTabId = null;

const embedder = new Embedder((pct) => {
  modelPct = pct;
  const s = active();
  if (s?.embedStatus === 'running') renderSteps(s);
});

// ------------------------------------------------------------------ sessions
function getSession(id) {
  let s = sessions.get(id);
  if (!s) {
    s = {
      id, title: '', chunks: null, vectors: null, retrieval: 'pending',
      transcriptStatus: 'idle', transcriptError: '',
      embedStatus: 'idle', embedError: '', embedProgress: null,
      summary: '', summaryStatus: 'idle', summaryError: '', summaryProgress: '', summaryMeta: null,
      messages: [], busy: false, jobs: {}, restored: null,
    };
    sessions.set(id, s);
  }
  return s;
}
const active = () => (activeId ? sessions.get(activeId) : null);
const isActive = (s) => s.id === activeId;

function job(s, name, fn) {
  if (s.jobs[name]) return s.jobs[name];
  const p = fn().finally(() => { delete s.jobs[name]; });
  s.jobs[name] = p;
  return p;
}

function restore(s) {
  s.restored ||= store.loadVideo(s.id).then((saved) => {
    if (!saved || s.chunks) return;
    s.title = saved.title || '';
    s.chunks = saved.chunks;
    s.vectors = unpackVectors(saved.emb);
    s.retrieval = saved.retrieval || (s.vectors ? 'embeddings' : 'keyword');
    s.embedError = saved.embedError || '';
    s.embedStatus = s.vectors ? 'done' : s.embedError ? 'failed' : 'idle';
    s.summary = saved.summary || '';
    s.summaryStatus = s.summary ? 'done' : 'idle';
    s.summaryMeta = saved.summaryMeta || null;
    s.messages = saved.messages || [];
    s.transcriptStatus = 'done';
  }).catch((e) => console.warn('[TubeChat] restore failed', e));
  return s.restored;
}

const timers = new Map();
function persist(s) {
  clearTimeout(timers.get(s.id));
  timers.set(s.id, setTimeout(() => {
    if (!s.chunks) return;
    store.saveVideo(s.id, {
      v: 1, title: s.title, chunks: s.chunks, emb: packVectors(s.vectors),
      retrieval: s.retrieval, embedError: s.embedError,
      summary: s.summaryStatus === 'done' ? s.summary : '', summaryMeta: s.summaryMeta,
      messages: s.messages.filter((m) => !m.pending), savedAt: Date.now(),
    });
  }, 300));
}

// ------------------------------------------------------------------ pipeline
async function askTab(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    // Content script not there yet (tab opened before install/reload): inject and retry.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return await chrome.tabs.sendMessage(tabId, msg);
  }
}

async function ensure(s, tabId) {
  await restore(s);
  if (isActive(s)) renderAll();
  if (!s.chunks && s.transcriptStatus !== 'error') await loadTranscript(s, tabId);
  if (!s.chunks) return;
  startEmbedding(s);
  startSummary(s);
}

function loadTranscript(s, tabId) {
  return job(s, 'transcript', async () => {
    s.transcriptStatus = 'running';
    s.transcriptError = '';
    if (isActive(s)) renderTop(s);
    try {
      const res = await askTab(tabId, { type: 'TUBECHAT_GET_TRANSCRIPT', videoId: s.id });
      if (!res?.ok) throw new Error(res?.error || 'No response from the YouTube page.');
      const words = flattenWords(res.segments);
      if (words.length < 20) throw new Error('This video\'s transcript is too short to work with.');
      s.title = res.title || s.title;
      s.chunks = chunkWords(words);
      s.transcriptStatus = 'done';
      persist(s);
    } catch (e) {
      s.transcriptStatus = 'error';
      s.transcriptError = e.message || String(e);
    }
    if (isActive(s)) renderTop(s);
  });
}

function startEmbedding(s, retry = false) {
  if (!s.chunks || s.vectors || s.jobs.embed) return s.jobs.embed;
  if (s.embedStatus === 'failed' && !retry) return;
  return job(s, 'embed', async () => {
    s.embedStatus = 'running';
    s.embedError = '';
    s.embedProgress = { done: 0, total: s.chunks.length };
    if (isActive(s)) renderSteps(s);
    try {
      await embedder.init();
      const out = [];
      for (let i = 0; i < s.chunks.length; i += EMBED_BATCH) {
        const part = await embedder.embed(s.chunks.slice(i, i + EMBED_BATCH).map((c) => c.text));
        out.push(...part);
        s.embedProgress.done = out.length;
        if (isActive(s)) renderSteps(s);
      }
      s.vectors = out;
      s.retrieval = 'embeddings';
      s.embedStatus = 'done';
    } catch (e) {
      console.warn('[TubeChat] embeddings failed, using keyword search', e);
      s.vectors = null;
      s.retrieval = 'keyword';
      s.embedStatus = 'failed';
      s.embedError = e.message || String(e);
    }
    persist(s);
    if (isActive(s)) renderSteps(s);
  });
}

function startSummary(s, force = false) {
  if (!s.chunks || s.jobs.summary) return s.jobs.summary;
  if (s.summaryStatus === 'done' && !force) return;
  if (!settings.key) {
    s.summaryStatus = 'nokey';
    if (isActive(s)) renderTop(s);
    return;
  }
  return job(s, 'summary', async () => {
    s.summaryStatus = 'running';
    s.summary = '';
    s.summaryError = '';
    s.summaryProgress = 'Starting…';
    if (isActive(s)) renderTop(s);
    try {
      await modelsReady;
      if (!settings.model) throw new Error(modelsError || 'No model available. Check your API key in Settings.');
      const res = await llm.summarize({
        key: settings.key, model: settings.model, title: s.title, words: wordsFromChunks(s.chunks),
        onProgress: (p) => { s.summaryProgress = p; if (isActive(s)) renderSteps(s); },
        onDelta: (t) => { s.summary = t; if (isActive(s)) updateSummaryBody(s); },
      });
      s.summary = res.text;
      s.summaryMeta = res.meta;
      s.summaryStatus = s.summary ? 'done' : 'error';
      if (!s.summary) s.summaryError = 'The model returned an empty summary.';
    } catch (e) {
      s.summaryStatus = 'error';
      s.summaryError = friendly(e);
    }
    persist(s);
    if (isActive(s)) renderTop(s);
  });
}

// ------------------------------------------------------------------ chat (RAG)
async function ask(question) {
  const s = active();
  if (!s || s.busy || !s.chunks || !question.trim()) return;
  s.busy = true;
  const user = { role: 'user', text: question.trim() };
  const bot = { role: 'assistant', text: '', pending: true, status: 'Searching the transcript…', trace: null, error: '' };
  s.messages.push(user, bot);
  if (isActive(s)) { appendMessage(s, user); appendMessage(s, bot); renderComposer(s); }

  try {
    if (s.jobs.embed) { bot.status = 'Waiting for the index…'; refreshMessage(s, bot); await s.jobs.embed; }

    // 1) retrieve: embed the question with the same model, cosine, top 2 (keyword search if that fails)
    let hits = null, trace = null;
    if (s.vectors) {
      try {
        const [qv] = await embedder.embed([question]);
        const q = Array.from(qv);
        hits = topKCosine(q, s.vectors, TOP_K);
        trace = { mode: 'embeddings', dim: q.length, norm: norm(q), qvec: q.map((x) => +x.toFixed(5)) };
      } catch (e) {
        trace = { note: `Question embedding failed (${e.message}).` };
      }
    }
    if (!hits) {
      const kw = keywordSearch(question, s.chunks, TOP_K);
      hits = kw.hits;
      trace = { ...(trace || {}), mode: 'keyword', terms: kw.terms,
        note: trace?.note || (s.embedError ? `Embeddings unavailable (${s.embedError}).` : 'Embeddings unavailable.') };
    }
    trace.hits = hits.map((h) => ({ idx: h.idx, score: h.score, start: s.chunks[h.idx].start }));
    bot.trace = trace;
    bot.status = 'Writing the answer…';
    refreshMessage(s, bot);

    // 2) generate – only from the retrieved chunks
    await modelsReady;
    if (!settings.model) throw new Error(modelsError || 'No model selected. Check Settings.');
    const text = await llm.answer({
      key: settings.key, model: settings.model, question,
      chunks: hits.map((h) => s.chunks[h.idx]),
      onDelta: (t) => { bot.text = t; refreshMessage(s, bot, true); },
    });
    bot.text = text || 'The model returned an empty answer.';
  } catch (e) {
    bot.error = friendly(e);
  } finally {
    bot.pending = false;
    s.busy = false;
    refreshMessage(s, bot);
    persist(s);
    if (isActive(s)) renderComposer(s);
  }
}

function friendly(e) {
  const st = e?.status;
  if (st === 401) return 'Groq rejected the API key (401). Check it in Settings.';
  if (st === 429) return 'Groq rate limit reached (429). Wait a moment, then try again.';
  if (st === 413) return 'The request was too large for this model. Try a different model in Settings.';
  return e?.message || String(e);
}

// ------------------------------------------------------------------ rendering
let raf = 0;
const later = (fn) => { cancelAnimationFrame(raf); raf = requestAnimationFrame(fn); };

function renderAll() {
  const s = active();
  el.empty.hidden = !!s;
  el.video.hidden = !s;
  el.composer.hidden = !s;
  if (!s) return;
  renderTop(s);
  rebuildChat(s);
}

function renderTop(s) {
  el.title.textContent = s.title || 'Loading video…';
  renderSteps(s);
  renderSummary(s);
  renderComposer(s);
}

function renderSteps(s) {
  const t = { idle: 'Waiting…', running: 'Fetching captions…', done: `${s.chunks?.length || 0} chunks`, error: s.transcriptError };
  let idx, idxState = s.embedStatus;
  if (s.embedStatus === 'running') {
    idx = !embedder.ready && modelPct != null && modelPct < 100
      ? `Downloading embedding model… ${modelPct}%`
      : `Embedding ${s.embedProgress?.done || 0} / ${s.embedProgress?.total || 0}`;
  } else if (s.embedStatus === 'done') idx = 'Semantic search ready';
  else if (s.embedStatus === 'failed') idx = 'Keyword search (embeddings unavailable)';
  else idx = 'Waiting…';
  const sum = {
    idle: 'Waiting…', running: s.summaryProgress || 'Writing…', done: 'Ready',
    error: 'Failed', nokey: 'Needs a Groq API key',
  }[s.summaryStatus];

  el.steps.innerHTML =
    `<li class="step ${s.transcriptStatus}"><span class="dot"></span><b>Transcript</b><span>${esc(t[s.transcriptStatus])}</span>` +
      (s.transcriptStatus === 'error' ? '<button class="ghost" data-action="retry-transcript">Retry</button>' : '') + '</li>' +
    `<li class="step ${idxState}"><span class="dot"></span><b>Index</b><span>${esc(idx)}</span>` +
      (s.embedStatus === 'failed' ? '<button class="ghost" data-action="retry-embeddings">Retry</button>' : '') + '</li>' +
    `<li class="step ${s.summaryStatus === 'nokey' ? 'idle' : s.summaryStatus}"><span class="dot"></span><b>Summary</b><span>${esc(sum)}</span></li>`;
}

function renderSummary(s) {
  let html = '';
  if (s.transcriptStatus === 'error') {
    html = `<p class="callout err">${esc(s.transcriptError)}</p>`;
  } else if (s.summaryStatus === 'nokey') {
    html = '<p class="callout">Add your Groq API key to generate the summary and chat with this video.</p><button data-action="open-settings">Open settings</button>';
  } else if (s.summaryStatus === 'error') {
    html = `<p class="callout err">${esc(s.summaryError)}</p><button class="ghost" data-action="regen">Try again</button>`;
  } else if (s.summaryStatus === 'running' && !s.summary) {
    html = `<p class="callout">${esc(s.summaryProgress || 'Writing the summary…')}</p>`;
  } else if (s.summary) {
    const m = s.summaryMeta;
    const note = m?.sampled
      ? `<p class="note">Long video: built from ${m.sections} sampled sections (about ${Math.round(m.coverage * 100)}% of the transcript), then merged.</p>` : '';
    const actions = s.summaryStatus === 'done'
      ? '<div class="actions"><button class="ghost" data-action="copy">Copy</button><button class="ghost" data-action="regen">Regenerate</button></div>' : '';
    html = `<div id="summary-body" class="rich">${renderMarkdown(s.summary)}</div>${note}${actions}`;
  } else {
    html = '<p class="callout">Preparing…</p>';
  }
  el.summary.innerHTML = html;
}

function updateSummaryBody(s) {
  later(() => {
    const body = $('#summary-body');
    if (body) body.innerHTML = renderMarkdown(s.summary);
    else renderSummary(s);
  });
}

function renderComposer(s) {
  let ph = 'Ask something about this video…', off = false;
  if (!settings.key) { ph = 'Add your Groq API key in Settings first'; off = true; }
  else if (!s.chunks) { ph = 'Waiting for the transcript…'; off = true; }
  else if (s.summaryStatus === 'running' || s.summaryStatus === 'idle') { ph = 'Summary in progress…'; off = true; }
  else if (s.busy) { ph = 'Answering…'; off = true; }
  el.q.placeholder = ph;
  el.q.disabled = off;
  el.send.disabled = off;
}

// ----- chat DOM
function rebuildChat(s) {
  el.chat.replaceChildren(...s.messages.map((m) => messageEl(s, m)));
  el.main.scrollTop = el.main.scrollHeight;
}
function messageEl(s, m) {
  const div = document.createElement('div');
  div.className = `msg ${m.role}`;
  fillMessage(div, s, m);
  return div;
}
function appendMessage(s, m) {
  el.chat.append(messageEl(s, m));
  el.main.scrollTop = el.main.scrollHeight;
}
function fillMessage(div, s, m) {
  if (m.role === 'user') { div.textContent = m.text; return; }
  let html = '';
  if (m.error) html += `<p class="err">${esc(m.error)}</p>`;
  else if (!m.text) html += `<p class="muted">${esc(m.status || 'Thinking…')}</p>`;
  else html += `<div class="body rich">${renderMarkdown(m.text)}</div>`;
  if (m.trace) html += traceHtml(s, m.trace);
  div.innerHTML = html;
}
function refreshMessage(s, m, streaming = false) {
  if (!isActive(s)) return;
  later(() => {
    const div = el.chat.children[s.messages.indexOf(m)];
    if (!div) return;
    const body = div.querySelector('.body');
    const nearBottom = el.main.scrollHeight - el.main.scrollTop - el.main.clientHeight < 80;
    if (streaming && body && m.text) body.innerHTML = renderMarkdown(m.text);
    else fillMessage(div, s, m);
    if (nearBottom) el.main.scrollTop = el.main.scrollHeight;
  });
}

function traceHtml(s, t) {
  const kw = t.mode === 'keyword';
  const max = Math.max(...t.hits.map((h) => h.score), 1e-9);
  const hits = t.hits.map((h, i) => {
    const c = s.chunks[h.idx];
    const pct = kw ? (h.score / max) * 100 : Math.max(0, Math.min(1, h.score)) * 100;
    return `<div class="hit"><div class="hit-head"><span>#${i + 1}</span>` +
      `<button type="button" class="ts" data-t="${Math.floor(h.start)}">${fmtTime(h.start)}</button>` +
      `<span class="score" title="${kw ? 'BM25 keyword score' : 'cosine similarity'}">${h.score.toFixed(kw ? 2 : 3)}</span>` +
      `<span class="bar-track"><i style="width:${pct.toFixed(0)}%"></i></span></div><p>${esc(c.text)}</p></div>`;
  }).join('');

  let top;
  if (kw) {
    top = `<p><span class="badge warn">keyword search</span> ${esc(t.note || '')}</p>` +
      `<h5>Query terms</h5><code class="vec">${esc((t.terms || []).join(', ') || '(none)')}</code>`;
  } else {
    const head = t.qvec.slice(0, 16).map((x) => x.toFixed(4)).join(', ');
    top = `<p><span class="badge">embeddings</span> all-MiniLM-L6-v2 · cosine similarity · top ${t.hits.length} chunks</p>` +
      `<h5>Question vector (${t.dim} dims, L2 norm ${t.norm.toFixed(3)})</h5>` +
      `<code class="vec">[${head}, … ${t.dim - 16} more]</code>` +
      `<details><summary>Show all ${t.dim} values</summary><pre>[${t.qvec.map((x) => x.toFixed(5)).join(', ')}]</pre></details>`;
  }
  return `<details class="how"><summary>How this was answered</summary><div class="how-body">${top}` +
    `<h5>Chunks used (answer is based only on these)</h5>${hits}</div></details>`;
}

// ------------------------------------------------------------------ settings & models
function renderSettings() {
  el.model.innerHTML = '';
  if (!models.length) {
    el.model.disabled = true;
    el.model.append(new Option(settings.key ? 'No models loaded' : 'Save a key to load models', ''));
  } else {
    el.model.disabled = false;
    for (const m of models) el.model.append(new Option(m.ctx ? `${m.id}  (${Math.round(m.ctx / 1000)}k ctx)` : m.id, m.id));
    el.model.value = settings.model;
  }
  el.settingsMsg.className = 'hint' + (modelsError ? ' error' : '');
  el.settingsMsg.textContent = modelsLoading ? 'Loading models from Groq…'
    : modelsError ? modelsError
    : models.length ? `${models.length} chat models available from Groq.` : '';
  el.reload.disabled = !settings.key || modelsLoading;
}

function loadModels() {
  if (!settings.key) { models = []; modelsError = ''; renderSettings(); return Promise.resolve(); }
  modelsLoading = true;
  modelsError = '';
  renderSettings();
  modelsReady = (async () => {
    try {
      models = await llm.listModels(settings.key);
      if (!models.length) throw new Error('Groq returned no chat models for this key.');
      if (!models.some((m) => m.id === settings.model)) {
        settings.model = llm.pickDefaultModel(models);
        await store.setModel(settings.model);
      }
    } catch (e) {
      models = [];
      modelsError = friendly(e);
    }
    modelsLoading = false;
    renderSettings();
  })();
  return modelsReady;
}

function setSettingsOpen(open) {
  el.settings.hidden = !open;
  el.btnSettings.setAttribute('aria-expanded', String(open));
}

// ------------------------------------------------------------------ active tab tracking
async function refreshActive(force = false) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const id = tab?.url ? videoIdFromUrl(tab.url) : null;
  if (!force && id === activeId && (id === null || tab.id === activeTabId)) return;
  activeId = id;
  activeTabId = id ? tab.id : null;
  renderAll();
  if (id) ensure(getSession(id), tab.id);
}

let refreshTimer = 0;
const scheduleRefresh = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => refreshActive(), 250); };

chrome.tabs.onActivated.addListener(scheduleRefresh);
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (tabId === activeTabId || info.url || info.status === 'complete') scheduleRefresh();
});
chrome.windows.onFocusChanged.addListener(scheduleRefresh);
chrome.runtime.onMessage.addListener((m) => { if (m?.type === 'TUBECHAT_NAV') scheduleRefresh(); });

// ------------------------------------------------------------------ events
document.addEventListener('click', (e) => {
  const ts = e.target.closest('.ts[data-t]');
  if (ts) {
    e.preventDefault(); // inside <summary>: don't toggle the details
    if (activeTabId) askTab(activeTabId, { type: 'TUBECHAT_SEEK', seconds: Number(ts.dataset.t) }).catch(() => {});
    return;
  }
  const a = e.target.closest('[data-action]');
  if (!a) return;
  const s = active();
  switch (a.dataset.action) {
    case 'open-settings': setSettingsOpen(true); el.key.focus(); break;
    case 'copy': if (s) navigator.clipboard.writeText(s.summary).then(() => { a.textContent = 'Copied'; setTimeout(() => (a.textContent = 'Copy'), 1200); }); break;
    case 'regen': if (s) startSummary(s, true); break;
    case 'retry-transcript': if (s) { s.transcriptStatus = 'idle'; ensure(s, activeTabId); } break;
    case 'retry-embeddings': if (s) startEmbedding(s, true); break;
  }
});

el.btnSettings.addEventListener('click', () => setSettingsOpen(el.settings.hidden));

el.saveKey.addEventListener('click', async () => {
  settings.key = el.key.value.trim();
  await store.setKey(settings.key);
  await loadModels();
  const s = active();
  if (settings.key && models.length && s?.chunks && s.summaryStatus !== 'done') startSummary(s);
  else if (s) renderTop(s);
});
el.reload.addEventListener('click', () => loadModels());
el.model.addEventListener('change', async () => {
  settings.model = el.model.value;
  await store.setModel(settings.model);
});
el.clearCache.addEventListener('click', async () => {
  await store.clearVideos();
  sessions.clear();
  el.settingsMsg.className = 'hint';
  el.settingsMsg.textContent = 'Saved videos cleared.';
  refreshActive(true);
});

el.composer.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.q.value;
  if (!text.trim() || el.q.disabled) return;
  el.q.value = '';
  el.q.style.height = 'auto';
  ask(text);
});
el.q.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); el.composer.requestSubmit(); }
});
el.q.addEventListener('input', () => {
  el.q.style.height = 'auto';
  el.q.style.height = Math.min(el.q.scrollHeight, 120) + 'px';
});

// ------------------------------------------------------------------ boot
(async function init() {
  settings = await store.getSettings();
  el.key.value = settings.key;
  renderSettings();
  if (settings.key) loadModels(); else setSettingsOpen(true);
  await refreshActive(true);
})();
