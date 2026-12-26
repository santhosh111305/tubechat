// Pure helpers: chunking, similarity, keyword fallback, vector packing, small utils.

export const CHUNK_WORDS = 150;
export const OVERLAP_WORDS = 25;

export function cleanText(t) {
  return String(t || '')
    .replace(/\[(?:music|applause|laughter|inaudible)\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** segments: [{ start: seconds, text }] -> [{ w, t }] */
export function flattenWords(segments) {
  const out = [];
  for (const seg of segments) {
    const text = cleanText(seg.text);
    if (!text) continue;
    for (const w of text.split(' ')) if (w) out.push({ w, t: seg.start || 0 });
  }
  return out;
}

/** ~150-word chunks, 25-word overlap. Chunk k always covers words [k*125, k*125+150). */
export function chunkWords(words, size = CHUNK_WORDS, overlap = OVERLAP_WORDS) {
  const step = size - overlap;
  const chunks = [];
  for (let s = 0; s < words.length; s += step) {
    const slice = words.slice(s, s + size);
    chunks.push({ id: chunks.length, start: slice[0].t, text: slice.map((x) => x.w).join(' ') });
    if (s + size >= words.length) break;
  }
  return chunks;
}

/** Rebuild the plain word list from chunks (drops the 25-word overlap). */
export function wordsFromChunks(chunks, overlap = OVERLAP_WORDS) {
  const out = [];
  chunks.forEach((c, i) => {
    const w = c.text.split(' ');
    out.push(...(i === 0 ? w : w.slice(overlap)));
  });
  return out;
}

export function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

export function norm(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  return Math.sqrt(s);
}

export function topKCosine(qvec, vectors, k = 2) {
  return vectors
    .map((v, idx) => ({ idx, score: cosine(qvec, v) }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, k);
}

// ---------- keyword fallback (BM25) ----------
const STOP = new Set(
  ('a an and are as at be but by for from has have he her his how i if in is it its me my of on or our she so than that the their ' +
    'them then there these they this to was we were what when where which who why will with you your do does did can could should would about into over just not no yes ' +
    'video say says said tell explain mention mentioned talk talks talking speaker author').split(' ')
);

export function tokenize(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map((t) => (t.length > 4 ? t.replace(/(ing|ed|es|s)$/, '') : t));
}

export function keywordSearch(query, chunks, k = 2) {
  const terms = [...new Set(tokenize(query))];
  const docs = chunks.map((c) => tokenize(c.text));
  const N = docs.length || 1;
  const avg = docs.reduce((s, d) => s + d.length, 0) / N || 1;
  const df = new Map();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
  const k1 = 1.2, b = 0.75;
  const scored = docs.map((d, idx) => {
    const tf = new Map();
    for (const t of d) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const t of terms) {
      const f = tf.get(t);
      if (!f) continue;
      const n = df.get(t);
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg));
    }
    return { idx, score };
  });
  scored.sort((a, b2) => b2.score - a.score || a.idx - b2.idx);
  return { terms, hits: scored.slice(0, k) };
}

// ---------- vector (de)serialisation for chrome.storage ----------
function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function packVectors(vectors) {
  if (!vectors?.length) return null;
  const dim = vectors[0].length;
  const flat = new Float32Array(vectors.length * dim);
  vectors.forEach((v, i) => flat.set(v, i * dim));
  return { dim, n: vectors.length, b64: bytesToB64(new Uint8Array(flat.buffer)) };
}

export function unpackVectors(p) {
  if (!p) return null;
  const bytes = b64ToBytes(p.b64);
  const flat = new Float32Array(bytes.buffer, bytes.byteOffset, p.n * p.dim);
  const out = [];
  for (let i = 0; i < p.n; i++) out.push(flat.slice(i * p.dim, (i + 1) * p.dim));
  return out;
}

// ---------- misc ----------
export function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
}

export function parseTime(str) {
  const p = str.split(':').map(Number);
  return p.reduce((acc, x) => acc * 60 + x, 0);
}

/** Remove <think>…</think> blocks (also an unfinished one while streaming). */
export function stripThink(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trimStart();
}

export function videoIdFromUrl(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)youtube\.com$/.test(u.hostname)) return null;
    if (u.pathname === '/watch') return u.searchParams.get('v');
    const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}
