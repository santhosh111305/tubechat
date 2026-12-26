import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const clone = (o) => JSON.parse(JSON.stringify(o));
const code = readFileSync('dist/content.js', 'utf8');

function boot(fetchImpl, bodyHtml = '') {
  const dom = new JSDOM(`<body>${bodyHtml}</body>`, { runScripts: 'outside-only', url: 'https://www.youtube.com/watch?v=abcdefghijk' });
  const w = dom.window; let handler;
  w.chrome = { runtime: { onMessage: { addListener: (f) => (handler = f) }, sendMessage: async () => {} } };
  w.fetch = fetchImpl; w.eval(code);
  return { w, call: (msg) => new Promise((res) => handler(msg, {}, res)) };
}
const json = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) });
const player = (tracks) => ({ videoDetails: { title: 'Hello' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks, translationLanguages: [{ languageCode: 'en' }] } } });
const j3 = { events: [{ tStartMs: 0, segs: [{ utf8: 'hello ' }, { utf8: 'world' }] }, { tStartMs: 2000, segs: [{ utf8: '\n' }] }, { tStartMs: 4000, segs: [{ utf8: 'second line' }] }] };

// 1) innertube -> prefers manual English over ASR
{
  const urls = [];
  const { call } = boot(async (url) => {
    urls.push(String(url));
    if (String(url).includes('youtubei/v1/player')) return json(player([{ baseUrl: 'https://www.youtube.com/api/timedtext?v=1&lang=en&kind=asr', languageCode: 'en', kind: 'asr' }, { baseUrl: 'https://www.youtube.com/api/timedtext?v=1&lang=en', languageCode: 'en' }]));
    return { ok: true, status: 200, text: async () => JSON.stringify(j3) };
  });
  const r = clone(await call({ type: 'TUBECHAT_GET_TRANSCRIPT', videoId: 'abcdefghijk' }));
  assert.equal(r.ok, true); assert.equal(r.source, 'innertube'); assert.equal(r.title, 'Hello');
  assert.deepEqual(r.segments, [{ start: 0, text: 'hello world' }, { start: 4, text: 'second line' }]);
  assert.ok(urls.at(-1).includes('fmt=json3') && !urls.at(-1).includes('asr'));
  console.log('innertube OK');
}
// 2) non-English only -> asks YouTube to translate to English
{
  let last;
  const { call } = boot(async (url) => { last = String(url); return String(url).includes('youtubei') ? json(player([{ baseUrl: 'https://www.youtube.com/api/timedtext?lang=ta', languageCode: 'ta', isTranslatable: true }])) : { ok: true, text: async () => JSON.stringify(j3) }; });
  const r = clone(await call({ type: 'TUBECHAT_GET_TRANSCRIPT', videoId: 'abcdefghijk' }));
  assert.equal(r.ok, true); assert.ok(last.includes('tlang=en')); console.log('translate-to-English OK');
}
// 3) innertube blocked + empty timedtext -> watch-page parse -> still empty -> DOM transcript panel fallback
{
  const page = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(player([{ baseUrl: 'https://www.youtube.com/api/timedtext?lang=en', languageCode: 'en' }]))};var x=1;</script></html>`;
  const dom = `<ytd-engagement-panel-section-list-renderer target-id="engagement-panel-searchable-transcript" visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN">
    <ytd-transcript-segment-renderer><div class="segment-timestamp">0:05</div><yt-formatted-string class="segment-text">first words here</yt-formatted-string></ytd-transcript-segment-renderer>
    <ytd-transcript-segment-renderer><div class="segment-timestamp">1:10:02</div><yt-formatted-string class="segment-text">later words</yt-formatted-string></ytd-transcript-segment-renderer></ytd-engagement-panel-section-list-renderer>`;
  const { call, w } = boot(async (url) => {
    url = String(url);
    if (url.includes('youtubei')) return { ok: false, status: 403 };
    if (url.includes('timedtext')) return { ok: true, status: 200, text: async () => '' };
    return { ok: true, status: 200, text: async () => page };
  }, dom);
  const r = clone(await call({ type: 'TUBECHAT_GET_TRANSCRIPT', videoId: 'abcdefghijk' }));
  assert.equal(r.ok, true); assert.equal(r.source, 'dom');
  assert.deepEqual(r.segments, [{ start: 5, text: 'first words here' }, { start: 4202, text: 'later words' }]);
  assert.equal(w.document.querySelector('ytd-engagement-panel-section-list-renderer').getAttribute('visibility'), 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN', 'panel restored');
  console.log('page-parse + DOM fallback OK');
}
// 4) nothing works -> clear error
{
  const { call } = boot(async () => ({ ok: false, status: 500 }));
  const r = clone(await call({ type: 'TUBECHAT_GET_TRANSCRIPT', videoId: 'abcdefghijk' }));
  assert.equal(r.ok, false); assert.ok(r.details.length >= 2); console.log('failure path OK:', r.error);
}
process.exit(0);
