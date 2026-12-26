// Content script (youtube.com): fetches the caption track for the current video.
// Strategy 1: innertube player API (ANDROID client) -> caption track -> json3
// Strategy 2: watch-page HTML (ytInitialPlayerResponse) -> caption track -> json3
// Strategy 3: open YouTube's own transcript panel and read it from the DOM
(() => {
  if (window.__tubechatLoaded) return;
  window.__tubechatLoaded = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function currentVideoId() {
    const u = new URL(location.href);
    if (u.pathname === '/watch') return u.searchParams.get('v');
    const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/);
    return m ? m[1] : null;
  }

  function pageTitle() {
    const h1 = document.querySelector('h1.ytd-watch-metadata yt-formatted-string, h1.title');
    return (h1?.textContent || document.title.replace(/\s*-\s*YouTube\s*$/, '')).trim();
  }

  // ---------- caption track helpers ----------
  function pickTrack(player) {
    const r = player?.captions?.playerCaptionsTracklistRenderer;
    const tracks = r?.captionTracks || [];
    if (!tracks.length) return null;
    const isEn = (t) => /^en(-|$)/i.test(t.languageCode || '');
    const manualEn = tracks.find((t) => t.kind !== 'asr' && isEn(t));
    const anyEn = tracks.find(isEn);
    if (manualEn || anyEn) return { track: manualEn || anyEn, translate: false };
    const track = tracks.find((t) => t.kind !== 'asr') || tracks[0];
    // MiniLM is an English model: ask YouTube to translate to English when it can.
    const canTranslate = track.isTranslatable && (r.translationLanguages || []).some((l) => l.languageCode === 'en');
    return { track, translate: !!canTranslate };
  }

  async function fetchTrack({ track, translate }) {
    const u = new URL(track.baseUrl, location.origin);
    u.searchParams.set('fmt', 'json3');
    if (translate) u.searchParams.set('tlang', 'en');
    const res = await fetch(u.toString(), { credentials: 'include' });
    if (!res.ok) throw new Error(`timedtext HTTP ${res.status}`);
    const body = await res.text();
    if (!body.trim()) throw new Error('timedtext returned an empty body');
    const json = JSON.parse(body);
    const segments = (json.events || [])
      .filter((e) => e.segs)
      .map((e) => ({
        start: (e.tStartMs || 0) / 1000,
        text: e.segs.map((s) => s.utf8 || '').join('').replace(/\s+/g, ' ').trim(),
      }))
      .filter((s) => s.text);
    if (!segments.length) throw new Error('caption track had no text');
    return { segments, lang: translate ? 'en (translated)' : track.languageCode };
  }

  // ---------- strategy 1 ----------
  async function playerViaInnertube(videoId) {
    const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context: { client: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, hl: 'en', gl: 'US' } },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
      }),
    });
    if (!res.ok) throw new Error(`player API HTTP ${res.status}`);
    return res.json();
  }

  // ---------- strategy 2 ----------
  function extractJsonObject(str, from) {
    let depth = 0, inStr = false, esc = false;
    for (let i = from; i < str.length; i++) {
      const ch = str[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) return str.slice(from, i + 1);
    }
    return null;
  }

  async function playerViaWatchPage(videoId) {
    const res = await fetch(`https://www.youtube.com/watch?v=${videoId}`, { credentials: 'include' });
    const html = await res.text();
    const marker = html.indexOf('ytInitialPlayerResponse');
    if (marker < 0) throw new Error('player response not found in page');
    const start = html.indexOf('{', html.indexOf('=', marker));
    const raw = extractJsonObject(html, start);
    if (!raw) throw new Error('could not parse player response');
    return JSON.parse(raw);
  }

  // ---------- strategy 3 ----------
  const PANEL_SEL = 'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]';
  const EXPANDED = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
  const HIDDEN = 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN';
  const toSeconds = (s) => s.trim().split(':').map(Number).reduce((a, x) => a * 60 + x, 0);

  function readDomSegments() {
    return [...document.querySelectorAll('ytd-transcript-segment-renderer')]
      .map((el) => ({
        start: toSeconds(el.querySelector('.segment-timestamp')?.textContent || '0:00'),
        text: (el.querySelector('.segment-text')?.textContent || '').replace(/\s+/g, ' ').trim(),
      }))
      .filter((s) => s.text);
  }

  async function transcriptViaDom() {
    let panel = document.querySelector(PANEL_SEL);
    const before = panel?.getAttribute('visibility');
    let opened = false;
    if (panel && before !== EXPANDED) { panel.setAttribute('visibility', EXPANDED); opened = true; }
    if (!readDomSegments().length && !opened) {
      document.querySelector('#description-inline-expander #expand, tp-yt-paper-button#expand')?.click();
      await sleep(300);
      const btn = document.querySelector('ytd-video-description-transcript-section-renderer button');
      if (btn) { btn.click(); opened = true; }
    }
    let segs = [];
    for (let i = 0; i < 32 && !segs.length; i++) {
      await sleep(250);
      segs = readDomSegments();
    }
    panel = document.querySelector(PANEL_SEL);
    if (opened && panel) panel.setAttribute('visibility', before || HIDDEN);
    if (!segs.length) throw new Error('transcript panel not available');
    return { segments: segs, lang: 'panel' };
  }

  // ---------- main ----------
  async function getTranscript(videoId) {
    if (!videoId) return { ok: false, error: 'No video id' };
    const errors = [];
    let title = '';

    for (const [name, fn] of [['innertube', playerViaInnertube], ['page', playerViaWatchPage]]) {
      try {
        const player = await fn(videoId);
        title = title || player?.videoDetails?.title || '';
        const pick = pickTrack(player);
        if (!pick) { errors.push(`${name}: no captions listed`); continue; }
        const got = await fetchTrack(pick);
        return { ok: true, videoId, title: title || pageTitle(), source: name, ...got };
      } catch (e) {
        errors.push(`${name}: ${e.message}`);
      }
    }

    if (currentVideoId() === videoId) {
      try {
        const got = await transcriptViaDom();
        return { ok: true, videoId, title: title || pageTitle(), source: 'dom', ...got };
      } catch (e) {
        errors.push(`dom: ${e.message}`);
      }
    }
    return { ok: false, error: 'Could not get a transcript for this video (captions may be disabled).', details: errors };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'TUBECHAT_PING') {
      sendResponse({ ok: true, videoId: currentVideoId() });
    } else if (msg?.type === 'TUBECHAT_GET_TRANSCRIPT') {
      getTranscript(msg.videoId || currentVideoId())
        .then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true; // async response
    } else if (msg?.type === 'TUBECHAT_SEEK') {
      const v = document.querySelector('video');
      if (v) { v.currentTime = msg.seconds; v.play?.(); }
      sendResponse({ ok: !!v });
    }
  });

  // YouTube is a SPA: tell the side panel when the video changes.
  document.addEventListener('yt-navigate-finish', () => {
    try { chrome.runtime.sendMessage({ type: 'TUBECHAT_NAV', videoId: currentVideoId() }).catch(() => {}); } catch { /* context invalidated */ }
  });
})();
