// Persistent per-video cache (chrome.storage.local) + settings.
const PREFIX = 'ytrag:v1:';
const INDEX_KEY = 'ytrag:index';
const MAX_VIDEOS = 25;
let queue = Promise.resolve();

export async function loadVideo(id) {
  const r = await chrome.storage.local.get(PREFIX + id);
  return r[PREFIX + id] || null;
}

export function saveVideo(id, data) {
  queue = queue.then(async () => {
    const { [INDEX_KEY]: idx = [] } = await chrome.storage.local.get(INDEX_KEY);
    const next = [id, ...idx.filter((x) => x !== id)];
    const evicted = next.splice(MAX_VIDEOS);
    await chrome.storage.local.set({ [PREFIX + id]: data, [INDEX_KEY]: next });
    if (evicted.length) await chrome.storage.local.remove(evicted.map((e) => PREFIX + e));
  }).catch((e) => console.warn('[TubeChat] cache save failed', e));
  return queue;
}

export async function clearVideos() {
  const { [INDEX_KEY]: idx = [] } = await chrome.storage.local.get(INDEX_KEY);
  await chrome.storage.local.remove([INDEX_KEY, ...idx.map((i) => PREFIX + i)]);
}

export async function getSettings() {
  const r = await chrome.storage.local.get(['groqKey', 'groqModel']);
  return { key: r.groqKey || '', model: r.groqModel || '' };
}
export const setKey = (key) => chrome.storage.local.set({ groqKey: key });
export const setModel = (model) => chrome.storage.local.set({ groqModel: model });
