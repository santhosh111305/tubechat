// Panel-side wrapper around the embedding worker.
export class Embedder {
  constructor(onProgress) {
    this.onProgress = onProgress;
    this.worker = null;
    this.seq = 0;
    this.pending = new Map();
    this.files = new Map();
    this.ready = false;
  }

  _start() {
    if (this.worker) return this.worker;
    const w = new Worker(chrome.runtime.getURL('embed-worker.js'), { type: 'module' });
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') return this._progress(m.data);
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.type === 'error') p.reject(new Error(m.message));
      else if (m.type === 'ready') { this.ready = true; p.resolve(); }
      else if (m.type === 'result') {
        const out = [];
        for (let i = 0; i < m.n; i++) out.push(m.flat.slice(i * m.dim, (i + 1) * m.dim));
        p.resolve(out);
      }
    };
    w.onerror = (ev) => {
      const err = new Error(ev.message || 'Embedding worker crashed');
      this._reset(err);
    };
    this.worker = w;
    return w;
  }

  _reset(err) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
  }

  _progress(d) {
    if (d?.status === 'progress' && d.file && d.total) {
      this.files.set(d.file, { loaded: d.loaded, total: d.total });
      let loaded = 0, total = 0;
      for (const f of this.files.values()) { loaded += f.loaded; total += f.total; }
      this.onProgress?.(Math.min(100, Math.round((loaded / total) * 100)));
    }
  }

  _request(type, payload = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      try { this._start().postMessage({ id, type, ...payload }); }
      catch (e) { this.pending.delete(id); reject(e); }
    });
  }

  init() { return this.ready ? Promise.resolve() : this._request('init'); }
  embed(texts) { return this._request('embed', { texts }); }
}
