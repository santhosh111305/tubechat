# TubeChat – YouTube summary + RAG chat (Chrome MV3)

Load it: unzip `tubechat-extension.zip`, open `chrome://extensions`, enable Developer mode,
click **Load unpacked** and pick the unzipped folder (manifest.json is directly inside).

Rebuild from source: `npm install && npm run build` (outputs `dist/` and `tubechat-extension.zip`).
Tests (mocked chrome/Worker/Groq): `npm test`.

Layout: `src/panel.js` (UI + pipeline) · `src/embed-worker.js` (Transformers.js, MiniLM) · `src/content.js` (captions)
· `src/llm.js` (groq-sdk) · `src/rag.js` (chunking, cosine, BM25 fallback) · `src/store.js` (cache).
