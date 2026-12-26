# TubeChat – YouTube Summary + RAG Chat (Chrome MV3)

A Chrome side-panel extension that summarises a YouTube video and lets you chat with it. Answers are grounded in the video's transcript using Retrieval-Augmented Generation (RAG).

![TubeChat demo](screenshots/demo.png)

## Features
- One-click summary in the Chrome side panel (long videos: up to 8 sampled sections, then merged)
- Chat with the video; answers use only the 2 most relevant transcript chunks
- "How this was answered" shows the question vector, the chunks used and their similarity scores
- Embeddings run fully in the browser (no API key), Groq is used only for the summary and answers
- Keyword (BM25) fallback if embeddings fail
- Per-video cache, so switching tabs doesn't redo the work

## How it works
1. **Transcript**: a content script fetches the video's captions.
2. **Chunking**: ~150 words per chunk with 25 words of overlap, so context isn't cut at chunk edges.
3. **Embeddings**: `Xenova/all-MiniLM-L6-v2` (quantized) runs in a Web Worker via Transformers.js (ONNX/WASM).
4. **Retrieval**: the question is embedded with the same model, cosine similarity picks the top 2 chunks.
5. **Generation**: Groq (`groq-sdk`) answers using only those 2 chunks.

## Tech stack
JavaScript, Chrome Extension (Manifest V3, Side Panel API), Transformers.js, ONNX Runtime Web, Groq API, esbuild

## Install (no build needed)
1. Download `tubechat-extension.zip` from [Releases](../../releases/latest) and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder.
4. Click the TubeChat icon, open **Settings** and paste your [Groq API key](https://console.groq.com/keys).

The first run downloads the ~23 MB embedding model once; it is cached afterwards. The API key is stored only in your browser (`chrome.storage.local`).

## Build from source
```
npm install
npm run build   # outputs dist/ and tubechat-extension.zip
npm test        # tests with mocked Chrome / Worker / Groq
```

## Project structure
| File | Purpose |
|---|---|
| `src/panel.js` | UI and pipeline orchestration |
| `src/content.js` | Caption fetching on youtube.com |
| `src/embed-worker.js` | MiniLM embeddings in a Web Worker |
| `src/rag.js` | Chunking, cosine similarity, BM25 fallback |
| `src/llm.js` | Groq summary and answer calls |
| `src/store.js` | Per-video cache and settings |

## Limitations
- Needs a video with captions available.
- YouTube changes its caption endpoints from time to time, so transcript fetching may need updates.
