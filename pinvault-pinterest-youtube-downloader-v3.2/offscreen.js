// PinVault — YouTube engine (offscreen document).
//   • Resolves stream URLs with YouTube.js (LuanRT/YouTube.js), keeping a
//     catalog per player client so a refused URL can be swapped for one from
//     another client mid-download.
//   • Reads playlists.
//   • Starts downloads by navigating a hidden iframe to the service worker's
//     stream URL — that is what makes the file appear in Chrome's own
//     Downloads list immediately, with live progress.
//   • Fallback for WebM-only qualities: downloads to OPFS, remuxes to MP4 with
//     Mediabunny, and lets the service worker stream the result to Chrome.

import { Innertube, Platform, UniversalCache } from './lib/youtubei.min.js';
import { planFormats, summarizeFormats } from './yt-formats.js';
import { mergeToMp4, BlobSource, StreamTarget } from './yt-mux.js';
import { RangeSource } from './yt-range.js';

const CATALOG_TTL_MS = 25 * 60 * 1000;
const PROGRESS_THROTTLE_MS = 400;
const OPFS_DIR = 'pinvault-youtube';

// Player clients that work without a Proof-of-Origin token (see yt-dlp's PO
// Token Guide), in the order they are tried. Each is probed before use, and
// the downloader moves to the next one whenever YouTube refuses a stream.
const PLAYER_CLIENTS = [
  { name: 'ANDROID_VR', credentials: 'omit' },
  { name: 'TV_SIMPLY', credentials: 'omit' },
  { name: 'TV', credentials: 'include' },
  { name: 'VISIONOS', credentials: 'omit' },
  { name: 'WEB_EMBEDDED', credentials: 'omit' },
  { name: 'IOS', credentials: 'omit' },
  { name: 'MWEB', credentials: 'include' },
  { name: 'WEB', credentials: 'include' },
];

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;

  const handlers = {
    PING: async () => ({ ok: true }),
    YT_WARM: async () => {
      getInnertube(message.visitorData).catch(() => {});
      if (message.videoId) getCatalog(message.videoId, message.visitorData).catch(() => {});
      return { ok: true };
    },
    YT_INFO: async () => ({ ok: true, info: await getVideoInfo(message) }),
    YT_RESOLVE: async () => ({ ok: true, plan: await resolvePlan(message) }),
    YT_REFRESH_URL: async () => ({ ok: true, ...(await refreshUrl(message)) }),
    YT_PLAYLIST: async () => ({ ok: true, playlist: await getPlaylist(message.listId) }),
    OPEN_STREAM: async () => {
      openStreamFrame(message.jobId, message.url);
      return { ok: true };
    },
    CLOSE_STREAM_FRAME: async () => {
      closeStreamFrame(message.jobId);
      return { ok: true };
    },
    YT_REMUX_START: async () => {
      startRemux(message.job);
      return { ok: true };
    },
    YT_CANCEL: async () => {
      remuxJobs.get(message.jobId)?.controller.abort();
      return { ok: true };
    },
    YT_CLEANUP: async () => {
      await cleanupRemux(message.jobId);
      return { ok: true };
    },
  };

  const handler = handlers[message.type];
  if (!handler) return false;

  handler()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: friendlyError(err) }));
  return true;
});

function toBackground(payload) {
  return chrome.runtime.sendMessage({ target: 'background', ...payload }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Sandboxed evaluator for YouTube's signature / n-parameter cipher
// ---------------------------------------------------------------------------
const sandboxFrame = document.createElement('iframe');
sandboxFrame.src = 'sandbox.html';
const sandboxReady = new Promise((resolve) => sandboxFrame.addEventListener('load', resolve, { once: true }));
document.body.appendChild(sandboxFrame);

let evalSeq = 0;
const pendingEvals = new Map();

window.addEventListener('message', (event) => {
  if (event.source !== sandboxFrame.contentWindow) return;
  const { id, result, error } = event.data || {};
  const pending = pendingEvals.get(id);
  if (!pending) return;
  pendingEvals.delete(id);
  if (error) pending.reject(new Error(`Player script error: ${error}`));
  else pending.resolve(result);
});

async function sandboxEval(code) {
  await sandboxReady;
  const id = ++evalSeq;
  return new Promise((resolve, reject) => {
    pendingEvals.set(id, { resolve, reject });
    sandboxFrame.contentWindow.postMessage({ id, code }, '*');
    setTimeout(() => {
      if (pendingEvals.delete(id)) reject(new Error('YouTube player script timed out.'));
    }, 20000);
  });
}

Platform.shim.eval = (data) => sandboxEval(data.output);

// ---------------------------------------------------------------------------
// YouTube.js session
// ---------------------------------------------------------------------------
let activeCredentials = 'omit';
let currentInnertubeUa;
let innertubePromise = null;

async function setInnertubeUserAgent(ua) {
  if (ua === currentInnertubeUa) return;
  currentInnertubeUa = ua;
  await toBackground({ type: 'PV_SET_INNERTUBE_UA', ua });
}

// Browsers silently drop a custom User-Agent from fetch(), so the client UA
// YouTube.js asks for is applied through a declarativeNetRequest session rule.
async function innertubeFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (/youtube\.com\/youtubei\/|youtubei\.googleapis\.com/.test(url)) {
    const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
    const ua = headers.get('User-Agent') || '';
    await setInnertubeUserAgent(ua && !ua.startsWith('Mozilla/') ? ua : null);
  }
  return fetch(input, { ...init, credentials: activeCredentials });
}

function getInnertube(visitorData) {
  if (!innertubePromise) {
    innertubePromise = Innertube.create({
      retrieve_player: true,
      generate_session_locally: true,
      retrieve_innertube_config: false,
      enable_session_cache: false,
      visitor_data: visitorData || undefined,
      // Persistent cache: the player script is only downloaded once, which is
      // what makes every popup after the first one open instantly.
      cache: new UniversalCache(true),
      fetch: innertubeFetch,
    }).catch((err) => {
      innertubePromise = null;
      throw err;
    });
  }
  return innertubePromise;
}
// Warm up as soon as the engine starts.
getInnertube().catch(() => {});

// Innertube requests share one credentials/UA slot, so player lookups run one at a time.
let lookupChain = Promise.resolve();
function withLookupLock(task) {
  const run = lookupChain.then(task, task);
  lookupChain = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------
// Catalogs: videoId -> { preferred, byClient: Map<client, entry> }
// ---------------------------------------------------------------------------
const catalogs = new Map();
const inflightCatalogs = new Map();

function videoState(videoId) {
  if (!catalogs.has(videoId)) catalogs.set(videoId, { preferred: null, byClient: new Map() });
  return catalogs.get(videoId);
}

function isFresh(entry) {
  return entry && Date.now() - entry.fetchedAt < CATALOG_TTL_MS;
}

async function fetchClientEntry(videoId, client, visitorData, { fresh = false } = {}) {
  const state = videoState(videoId);
  const cached = state.byClient.get(client.name);
  if (!fresh && isFresh(cached)) return cached;

  return withLookupLock(async () => {
    const again = state.byClient.get(client.name);
    if (!fresh && isFresh(again)) return again;
    const yt = await getInnertube(visitorData);
    try {
      activeCredentials = client.credentials;
      const info = await yt.getBasicInfo(videoId, { client: client.name });
      const status = info.playability_status?.status;
      if (status !== 'OK') {
        throw Object.assign(new Error(info.playability_status?.reason || status || 'Video unavailable'), { playability: true });
      }
      if (info.basic_info?.is_live) {
        throw Object.assign(new Error('Live streams can’t be downloaded while they are live.'), { fatal: true });
      }
      const formats = info.streaming_data?.adaptive_formats || [];
      const entry = {
        client: client.name,
        yt,
        info,
        formats,
        byItag: new Map(formats.map((f) => [f.itag, f])),
        fetchedAt: Date.now(),
      };
      state.byClient.set(client.name, entry);
      return entry;
    } finally {
      activeCredentials = 'omit';
    }
  });
}

async function urlFor(entry, format) {
  const url = await format.decipher(entry.yt.session.player);
  if (!url) throw new Error('Could not unlock the YouTube stream URL.');
  return url;
}

async function probe(url, size) {
  try {
    const end = size ? Math.min(2047, size - 1) : 2047;
    const res = await fetch(`${url}&range=0-${end}`, { credentials: 'omit', cache: 'no-store' });
    await res.arrayBuffer().catch(() => {});
    return res.ok;
  } catch (_) {
    return false;
  }
}

async function probeEntry(entry, durationSec) {
  const plan = planFormats(entry.formats, { height: 1080, kind: 'video', durationSec });
  const video = entry.byItag.get(plan.videoItags[0]);
  const audio = entry.byItag.get(plan.audioItags[0]);
  if (!video) return false;
  const [videoOk, audioOk] = await Promise.all([
    probe(await urlFor(entry, video), Number(video.content_length) || 0),
    audio ? probe(await urlFor(entry, audio), Number(audio.content_length) || 0) : true,
  ]);
  return videoOk && audioOk;
}

/** First client whose streams actually download. Cached per video. */
function getCatalog(videoId, visitorData) {
  const state = videoState(videoId);
  const preferred = state.preferred && state.byClient.get(state.preferred);
  if (isFresh(preferred)) return Promise.resolve(preferred);
  if (inflightCatalogs.has(videoId)) return inflightCatalogs.get(videoId);

  const run = (async () => {
    const failures = [];
    for (const client of PLAYER_CLIENTS) {
      try {
        const entry = await fetchClientEntry(videoId, client, visitorData);
        const durationSec = entry.info.basic_info?.duration || 0;
        if (!summarizeFormats(entry.formats, durationSec).heights.length) {
          failures.push(`${client.name}: no downloadable streams`);
          continue;
        }
        if (!(await probeEntry(entry, durationSec))) {
          failures.push(`${client.name}: stream blocked`);
          continue;
        }
        state.preferred = client.name;
        return entry;
      } catch (err) {
        if (err?.fatal) throw err;
        failures.push(`${client.name}: ${err?.message || err}`);
      }
    }
    const reason = failures.find((f) => /sign in|age|private|unavailable|members|bot/i.test(f)) || failures[0] || '';
    throw new Error(`YouTube didn’t return downloadable streams for this video.${reason ? ` (${reason})` : ''}`);
  })().finally(() => inflightCatalogs.delete(videoId));

  inflightCatalogs.set(videoId, run);
  return run;
}

function describe(entry, page = {}) {
  const basic = entry.info.basic_info || {};
  const thumbs = basic.thumbnail || [];
  return {
    title: basic.title || page.title || `YouTube video ${entry.info.basic_info?.id || ''}`.trim(),
    author: basic.author || page.author || '',
    durationSec: basic.duration || page.lengthSeconds || 0,
    thumbnail: page.thumbnail || thumbs[0]?.url || '',
  };
}

async function getVideoInfo({ videoId, visitorData, page = {} }) {
  const entry = await getCatalog(videoId, visitorData);
  const meta = describe(entry, page);
  return {
    videoId,
    ...meta,
    thumbnail: meta.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    client: entry.client,
    ...summarizeFormats(entry.formats, meta.durationSec),
  };
}

async function streamRef(entry, itag) {
  if (itag == null) return null;
  const format = entry.byItag.get(itag);
  if (!format) return null;
  return {
    itag,
    size: Number(format.content_length) || 0,
    mime: format.mime_type || '',
    url: await urlFor(entry, format),
    client: entry.client,
  };
}

async function resolvePlan({ videoId, visitorData, height, kind, page = {} }) {
  const entry = await getCatalog(videoId, visitorData);
  const meta = describe(entry, page);
  const plan = planFormats(entry.formats, { height: Number(height) || 1080, kind, durationSec: meta.durationSec });
  return {
    ...plan,
    ...meta,
    videoId,
    client: entry.client,
    video: await streamRef(entry, plan.videoItags[0]),
    audio: await streamRef(entry, plan.audioItags[0]),
  };
}

/**
 * A fresh URL for the same itag from a client that hasn't failed yet. Files
 * are byte-identical across clients, so the download resumes where it stopped.
 */
async function refreshUrl({ videoId, itag, size, exclude = [], visitorData }) {
  const excluded = new Set(exclude);
  const passes = [
    PLAYER_CLIENTS.filter((c) => !excluded.has(c.name)).map((c) => [c, false]),
    // Last resort: re-sign URLs from clients that failed (handles expiry).
    PLAYER_CLIENTS.filter((c) => excluded.has(c.name)).map((c) => [c, true]),
  ].flat();

  for (const [client, fresh] of passes) {
    try {
      const entry = await fetchClientEntry(videoId, client, visitorData, { fresh });
      const format = entry.byItag.get(itag);
      if (!format) continue;
      const length = Number(format.content_length) || 0;
      if (size && length && length !== size) continue;
      const url = await urlFor(entry, format);
      if (await probe(url, length)) return { url, client: client.name };
    } catch (err) {
      if (err?.fatal) throw err;
    }
  }
  throw new Error('YouTube refused the stream on every player client. Open the video on YouTube once (signed in), then try again.');
}

// ---------------------------------------------------------------------------
// Playlists
// ---------------------------------------------------------------------------
const MAX_PLAYLIST_ITEMS = 500;

async function getPlaylist(listId) {
  if (!/^[\w-]{10,}$/.test(listId || '')) throw new Error('Not a valid playlist.');
  const yt = await getInnertube();
  let page = await withLookupLock(() => yt.getPlaylist(listId));
  const title = page.info?.title?.toString?.() || page.info?.title || 'Playlist';
  const items = [];
  const seen = new Set();
  const collect = (p) => {
    for (const v of p.videos || p.items || []) {
      const id = v.id || v.video_id;
      if (!id || seen.has(id) || !/^[\w-]{11}$/.test(id)) continue;
      seen.add(id);
      items.push({ videoId: id, title: v.title?.toString?.() || v.title?.text || '' });
    }
  };
  collect(page);
  while (page.has_continuation && items.length < MAX_PLAYLIST_ITEMS) {
    page = await withLookupLock(() => page.getContinuation());
    collect(page);
  }
  return { listId, title: String(title), items: items.slice(0, MAX_PLAYLIST_ITEMS) };
}

// ---------------------------------------------------------------------------
// Hand-off to Chrome's download manager
// ---------------------------------------------------------------------------
const streamFrames = new Map();

function openStreamFrame(jobId, url) {
  closeStreamFrame(jobId);
  const frame = document.createElement('iframe');
  frame.src = url;
  document.body.appendChild(frame);
  const timer = setTimeout(() => closeStreamFrame(jobId), 5 * 60 * 1000);
  streamFrames.set(jobId, { frame, timer });
}

function closeStreamFrame(jobId) {
  const entry = streamFrames.get(jobId);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.frame.remove();
  streamFrames.delete(jobId);
}

// ---------------------------------------------------------------------------
// Remux fallback (WebM-only qualities): download → OPFS → MP4
// ---------------------------------------------------------------------------
const remuxJobs = new Map(); // jobId -> { controller, files }

async function opfsDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OPFS_DIR, { create: true });
}

async function clearStaleFiles() {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(OPFS_DIR, { recursive: true });
  } catch (_) {}
}
clearStaleFiles();

async function removeFiles(names) {
  const dir = await opfsDir().catch(() => null);
  if (!dir) return;
  await Promise.all(names.map((n) => dir.removeEntry(n).catch(() => {})));
}

function makeReporter(jobId) {
  let lastSent = 0;
  let pending = null;
  let timer = null;
  const flush = () => {
    timer = null;
    if (!pending) return;
    const patch = pending;
    pending = null;
    lastSent = Date.now();
    toBackground({ type: 'YT_JOB_UPDATE', jobId, patch });
  };
  return (patch, { immediate = false } = {}) => {
    pending = { ...(pending || {}), ...patch };
    if (immediate || Date.now() - lastSent >= PROGRESS_THROTTLE_MS) {
      clearTimeout(timer);
      flush();
    } else if (!timer) {
      timer = setTimeout(flush, PROGRESS_THROTTLE_MS);
    }
  };
}

function sourceFor(job, ref, signal, onBytes) {
  const tried = [ref.client];
  return new RangeSource({
    size: ref.size,
    signal,
    onBytes,
    getUrl: () => ref.url,
    refresh: async () => {
      const next = await refreshUrl({ videoId: job.videoId, itag: ref.itag, size: ref.size, exclude: tried, visitorData: job.visitorData });
      tried.push(next.client);
      return next.url;
    },
  });
}

async function downloadToFile(source, fileName) {
  const dir = await opfsDir();
  const handle = await dir.getFileHandle(fileName, { create: true });
  const writable = await handle.createWritable({ keepExistingData: false });
  try {
    for (;;) {
      const chunk = await source.read();
      if (!chunk) break;
      await writable.write(chunk);
    }
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
  return handle;
}

function startRemux(job) {
  const controller = new AbortController();
  const state = { controller, files: [] };
  remuxJobs.set(job.jobId, state);
  runRemux(job, state).catch(() => {});
}

async function runRemux(job, state) {
  const { jobId, plan } = job;
  const { signal } = state.controller;
  const report = makeReporter(jobId);

  try {
    const total = (plan.video?.size || 0) + (plan.audio?.size || 0);
    let done = 0;
    const onBytes = (n) => {
      done += n;
      report({
        status: 'downloading',
        phase: 'Downloading (WebM → MP4)…',
        progress: total ? Math.min(done / total, 1) * 0.9 : 0,
        bytesDone: done,
        bytesTotal: total,
      });
    };

    const videoName = `${jobId}-video`;
    const audioName = `${jobId}-audio`;
    const outName = `${jobId}-out.${plan.ext}`;
    state.files.push(videoName, audioName, outName);

    const [videoHandle, audioHandle] = await Promise.all([
      plan.video ? downloadToFile(sourceFor(job, plan.video, signal, onBytes), videoName) : null,
      plan.audio ? downloadToFile(sourceFor(job, plan.audio, signal, onBytes), audioName) : null,
    ]);

    report({ status: 'merging', phase: 'Merging audio into video…', progress: 0.9 }, { immediate: true });
    const dir = await opfsDir();
    const outHandle = await dir.getFileHandle(outName, { create: true });
    const writable = await outHandle.createWritable({ keepExistingData: false });
    await mergeToMp4({
      videoSource: videoHandle ? new BlobSource(await videoHandle.getFile()) : null,
      audioSource: audioHandle ? new BlobSource(await audioHandle.getFile()) : null,
      target: new StreamTarget(writable, { chunked: true, chunkSize: 8 * 1024 * 1024 }),
      signal,
      onProgress: (r) => report({ status: 'merging', phase: 'Merging audio into video…', progress: 0.9 + r * 0.09 }),
    });
    await removeFiles([videoName, audioName]);

    const outFile = await outHandle.getFile();
    report({ status: 'saving', phase: 'Saving…', progress: 0.99, bytesTotal: outFile.size }, { immediate: true });
    await toBackground({ type: 'YT_REMUX_DONE', jobId, fileName: outName, dir: OPFS_DIR, size: outFile.size });
  } catch (err) {
    const cancelled = signal.aborted || err?.name === 'AbortError';
    await toBackground({ type: 'YT_REMUX_FAILED', jobId, cancelled, error: friendlyError(err) });
    await cleanupRemux(jobId);
  }
}

async function cleanupRemux(jobId) {
  const state = remuxJobs.get(jobId);
  if (!state) return;
  await removeFiles(state.files);
  remuxJobs.delete(jobId);
}

function friendlyError(err) {
  const msg = String(err?.message || err || 'Unknown error');
  if (/QuotaExceeded/i.test(msg)) return 'Not enough free disk space for this download.';
  if (/Failed to fetch|NetworkError/i.test(msg)) return 'Network error — check your connection and try again.';
  return msg.length > 220 ? `${msg.slice(0, 217)}…` : msg;
}

// Test hook (harmless in production).
globalThis.__pv = { catalogs, videoState, PLAYER_CLIENTS };
