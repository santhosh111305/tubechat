// Groq (official groq-sdk) – used ONLY for the summary and the answers. Embeddings are local.
import Groq from 'groq-sdk';
import { stripThink, fmtTime } from './rag.js';

const client = (key) => new Groq({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 3, timeout: 90_000 });

// Not chat models: speech, TTS, safety classifiers, embeddings…
const NON_CHAT = /whisper|tts|guard|safeguard|orpheus|playai|embed|transcri|moderation/i;

export async function listModels(key) {
  const res = await client(key).models.list();
  return (res.data || [])
    .filter((m) => m.active !== false && !NON_CHAT.test(m.id))
    .map((m) => ({ id: m.id, owner: m.owned_by, ctx: m.context_window }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Soft default: prefer a fast model if the list has one; the user can always pick another. */
export function pickDefaultModel(models) {
  return (models.find((m) => /instant/i.test(m.id)) || models.find((m) => /versatile/i.test(m.id)) || models[0])?.id || '';
}

async function complete({ key, model, messages, temperature = 0.3, max_tokens = 900, onDelta, signal }) {
  const c = client(key);
  if (!onDelta) {
    const res = await c.chat.completions.create({ model, messages, temperature, max_tokens }, { signal });
    return stripThink(res.choices?.[0]?.message?.content || '');
  }
  const stream = await c.chat.completions.create({ model, messages, temperature, max_tokens, stream: true }, { signal });
  let text = '';
  for await (const part of stream) {
    const d = part.choices?.[0]?.delta?.content;
    if (d) { text += d; onDelta(stripThink(text)); }
  }
  return stripThink(text);
}

// ---------- summary ----------
export const SINGLE_PASS_WORDS = 3500;  // up to this many words -> one request
export const MAX_SECTIONS = 8;          // long videos: at most 8 sampled sections
export const SECTION_SAMPLE_WORDS = 1400;

export function planSections(words) {
  const n = words.length;
  if (n <= SINGLE_PASS_WORDS) return { single: true, sections: [words.join(' ')], coverage: 1 };
  const k = Math.min(MAX_SECTIONS, Math.ceil(n / SECTION_SAMPLE_WORDS));
  const size = n / k;
  const sections = [];
  let taken = 0;
  for (let i = 0; i < k; i++) {
    const start = Math.floor(i * size);
    const end = Math.floor((i + 1) * size);
    const slice = words.slice(start, Math.min(end, start + SECTION_SAMPLE_WORDS));
    taken += slice.length;
    sections.push(slice.join(' '));
  }
  return { single: false, sections, coverage: taken / n };
}

const SUMMARY_SYSTEM =
  'You summarise YouTube videos from their transcripts. Write in English, stay faithful to the transcript and never invent facts. Use concise markdown.';

export async function summarize({ key, model, title, words, onDelta, onProgress, signal }) {
  const plan = planSections(words);
  const head = `Video title: ${title || '(unknown)'}\n\n`;

  if (plan.single) {
    onProgress?.('Writing summary…');
    const text = await complete({
      key, model, signal, onDelta, max_tokens: 900,
      messages: [
        { role: 'system', content: SUMMARY_SYSTEM },
        { role: 'user', content: `${head}Transcript:\n${plan.sections[0]}\n\nWrite:\n**Overview** – 2-3 sentences.\n**Key points** – 4-7 bullet points with concrete details.\n**Takeaway** – one sentence.` },
      ],
    });
    return { text, meta: { sections: 1, sampled: false, coverage: 1 } };
  }

  const notes = [];
  for (let i = 0; i < plan.sections.length; i++) {
    onProgress?.(`Reading section ${i + 1} of ${plan.sections.length}…`);
    const note = await complete({
      key, model, signal, max_tokens: 450, temperature: 0.2,
      messages: [
        { role: 'system', content: SUMMARY_SYSTEM },
        { role: 'user', content: `${head}This is section ${i + 1} of ${plan.sections.length}, sampled from a long video.\n\nTranscript excerpt:\n${plan.sections[i]}\n\nSummarise it in 3-5 bullet points. Keep names, numbers and concrete claims.` },
      ],
    });
    notes.push(`Section ${i + 1}:\n${note}`);
  }
  onProgress?.('Merging sections…');
  const text = await complete({
    key, model, signal, onDelta, max_tokens: 1000,
    messages: [
      { role: 'system', content: SUMMARY_SYSTEM },
      { role: 'user', content: `${head}Below are notes from ${plan.sections.length} sections sampled evenly across a long video (not the whole transcript). Merge them into one coherent summary.\n\n${notes.join('\n\n')}\n\nWrite:\n**Overview** – 2-3 sentences.\n**Key points** – 5-8 bullet points.\n**Takeaway** – one sentence.\nDo not claim coverage of parts that were not sampled.` },
    ],
  });
  return { text, meta: { sections: plan.sections.length, sampled: true, coverage: plan.coverage } };
}

// ---------- answers (only from the retrieved chunks) ----------
const ANSWER_SYSTEM =
  'You answer questions about a YouTube video using ONLY the transcript excerpts you are given. ' +
  "If the excerpts do not contain the answer, say you couldn't find it in the retrieved parts of the video – do not guess and do not use outside knowledge. " +
  'Be concise. Cite timestamps like [12:34] when they help.';

export async function answer({ key, model, question, chunks, onDelta, signal }) {
  const context = chunks.map((c, i) => `[Excerpt ${i + 1} – starts at ${fmtTime(c.start)}]\n${c.text}`).join('\n\n');
  return complete({
    key, model, signal, onDelta, temperature: 0.2, max_tokens: 700,
    messages: [
      { role: 'system', content: ANSWER_SYSTEM },
      { role: 'user', content: `Transcript excerpts:\n\n${context}\n\nQuestion: ${question}` },
    ],
  });
}
