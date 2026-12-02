// PinVault — YouTube downloads (service-worker side).
//
// Flow for one click in the popup:
//   1. YT_DOWNLOAD returns immediately; the popup is free to close.
//   2. The offscreen engine picks the streams (usually already cached because
//      the popup — or simply visiting the video — pre-warmed them).
//   3. The offscreen document navigates a hidden iframe to
//      chrome-extension://<id>/yt-stream/<jobId>. This service worker answers
//      that request with a streamed Response, so Chrome treats it as a normal
//      download: it shows up in the Downloads bubble/tab right away with real
//      progress, pause-free and cancellable from Chrome's own UI.
//   4. While Chrome pulls bytes, video + audio are fetched from googlevideo in
//      ranged chunks (switching player clients on 403) and merged on the fly.

import { RangeSource, chunksOf } from './yt-range.js';
import { mergeFragmentedMp4 } from './yt-fmp4.js';

const STREAM_PREFIX = '/yt-stream/';
const OPFS_DIR = 'pinvault-youtube';
const MAX_KEPT_JOBS = 12;
const MAX_CONCURRENT = 2;
const PROGRESS_THROTTLE_MS = 700;
const STREAM_START_TIMEOUT_MS = 30000;
const TERMINAL = new Set(['done', 'error', 'cancelled']);

const YT_UA = {
  ANDROID_VR:
    'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  TV: 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version',
  IOS: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
  VISIONOS: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
};
const RULE_GVS_ORIGIN = 9001;
const RULE_GVS_ANDROID_VR = 9002;
const RULE_GVS_TV = 9003;
const RULE_INNERTUBE = 9004;
const RULE_GVS_IOS = 9005;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isValidVideoId = (id) => typeof id === 'string' && /^[\w-]{11}$/.test(id);
const isValidListId = (id) => typeof id === 'string' && /^[\w-]{10,}$/.test(id);

// ---------------------------------------------------------------------------
// Network rules: make the extension's own googlevideo requests look like they
// come from the matching YouTube client (yt-dlp sends the same headers).
// Scoped to this extension's requests, so normal browsing is untouched.
// ---------------------------------------------------------------------------
async function installYouTubeNetworkRules() {
  const ownRequests = { initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest', 'other'] };
  const uaRule = (id, clientParam, ua) => ({
    id,
    priority: 2,
    action: { type: 'modifyHeaders', requestHeaders: [{ header: 'User-Agent', operation: 'set', value: ua }] },
    condition: { ...ownRequests, regexFilter: `^https://[^/]+\\.googlevideo\\.com/videoplayback\\?.*[?&]c=${clientParam}(&|$)` },
  });
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [RULE_GVS_ORIGIN, RULE_GVS_ANDROID_VR, RULE_GVS_TV, RULE_GVS_IOS],
    addRules: [
      {
        id: RULE_GVS_ORIGIN,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: 'Origin', operation: 'set', value: 'https://www.youtube.com' },
            { header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' },
          ],
        },
        condition: { ...ownRequests, requestDomains: ['googlevideo.com'] },
      },
      uaRule(RULE_GVS_ANDROID_VR, 'ANDROID_VR', YT_UA.ANDROID_VR),
      uaRule(RULE_GVS_TV, 'TVHTML5[A-Z_]*', YT_UA.TV),
      uaRule(RULE_GVS_IOS, 'IOS', YT_UA.IOS),
    ],
  });
}

async function setInnertubeUserAgent(ua) {
  const requestHeaders = [
    { header: 'Origin', operation: 'set', value: 'https://www.youtube.com' },
    { header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' },
  ];
  if (ua) requestHeaders.push({ header: 'User-Agent', operation: 'set', value: ua });
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [RULE_INNERTUBE],
    addRules: [
      {
        id: RULE_INNERTUBE,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders },
        condition: {
          initiatorDomains: [chrome.runtime.id],
          resourceTypes: ['xmlhttprequest', 'other'],
          requestDomains: ['youtube.com', 'youtubei.googleapis.com'],
        },
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// Offscreen engine lifecycle
// ---------------------------------------------------------------------------
let creatingOffscreen = null;

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreenDocument()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = (async () => {
      await installYouTubeNetworkRules();
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['IFRAME_SCRIPTING', 'BLOBS'],
        justification: 'Resolve YouTube streams in a sandbox and hand finished downloads to Chrome.',
      });
      for (let i = 0; i < 50; i++) {
        try {
          const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'PING' });
          if (res?.ok) return;
        } catch (_) {}
        await sleep(60);
      }
      throw new Error('The YouTube download engine failed to start. Try reloading the extension.');
    })().finally(() => {
      creatingOffscreen = null;
    });
  }
  await creatingOffscreen;
}

async function sendToOffscreen(message) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', ...message });
  if (!res) throw new Error('No response from the YouTube download engine.');
  if (!res.ok) throw new Error(res.error || 'YouTube download engine error.');
  return res;
}

// ---------------------------------------------------------------------------
// Read-only page context (nothing is injected into YouTube's UI)
// ---------------------------------------------------------------------------
async function readYouTubePageContext(tabId, videoId) {
  if (typeof tabId !== 'number' || tabId < 0) return {};
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [videoId],
      func: (vid) => {
        const cfg = window.ytcfg && typeof window.ytcfg.get === 'function' ? window.ytcfg : null;
        const visitorData =
          (cfg && (cfg.get('VISITOR_DATA') || cfg.get('INNERTUBE_CONTEXT')?.client?.visitorData)) || null;
        let response = null;
        try {
          response = document.querySelector('#movie_player')?.getPlayerResponse?.() || null;
        } catch (_) {}
        if (response?.videoDetails?.videoId !== vid) {
          response = window.ytInitialPlayerResponse?.videoDetails?.videoId === vid ? window.ytInitialPlayerResponse : null;
        }
        const details = response?.videoDetails || {};
        const thumbs = details.thumbnail?.thumbnails || [];
        return {
          visitorData,
          title: details.title || null,
          author: details.author || null,
          lengthSeconds: Number(details.lengthSeconds) || 0,
          thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url : null,
        };
      },
    });
    return injection?.result || {};
  } catch (_) {
    return {};
  }
}

// Fallback for lists the API can't page through (e.g. "Mix" radio lists).
async function readPlaylistFromPage(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) return null;
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const items = [];
        const seen = new Set();
        const push = (id, title) => {
          if (!id || seen.has(id) || !/^[\w-]{11}$/.test(id)) return;
          seen.add(id);
          items.push({ videoId: id, title: (title || '').trim() });
        };
        const idFrom = (href) => {
          try {
            return new URL(href, location.href).searchParams.get('v');
          } catch (_) {
            return null;
          }
        };
        document.querySelectorAll('ytd-playlist-panel-video-renderer').forEach((el) => {
          const data = el.data || el.__data?.data;
          push(data?.videoId || idFrom(el.querySelector('a')?.href), data?.title?.simpleText || el.querySelector('#video-title')?.textContent);
        });
        document.querySelectorAll('ytd-playlist-video-renderer').forEach((el) => {
          const a = el.querySelector('a#video-title');
          push(a && idFrom(a.href), a?.textContent);
        });
        const title =
          document.querySelector('ytd-playlist-panel-renderer .title')?.textContent?.trim() ||
          document.querySelector('ytd-playlist-header-renderer #title, yt-page-header-renderer h1')?.textContent?.trim() ||
          document.title.replace(/ - YouTube$/, '');
        return { title, items };
      },
    });
    const result = injection?.result;
    return result?.items?.length ? result : null;
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Job state (chrome.storage.session, read by the popup)
// ---------------------------------------------------------------------------
let jobsChain = Promise.resolve();

function mutateJobs(mutator) {
  const run = jobsChain.then(async () => {
    const { ytJobs = {} } = await chrome.storage.session.get('ytJobs');
    const result = mutator(ytJobs);
    const ids = Object.keys(ytJobs).sort((a, b) => (ytJobs[b].createdAt || 0) - (ytJobs[a].createdAt || 0));
    for (const id of ids.slice(MAX_KEPT_JOBS)) {
      if (TERMINAL.has(ytJobs[id].status)) delete ytJobs[id];
    }
    await chrome.storage.session.set({ ytJobs });
    updateBadge(ytJobs);
    return result;
  });
  jobsChain = run.catch(() => {});
  return run;
}

function patchJob(jobId, patch) {
  return mutateJobs((all) => {
    const job = all[jobId];
    if (!job) return null;
    if (TERMINAL.has(job.status) && !TERMINAL.has(patch.status)) return job;
    Object.assign(job, patch);
    return { ...job };
  });
}

let badgeErrorUntil = 0;
function updateBadge(jobs) {
  const list = Object.values(jobs);
  const running = list.filter((j) => !TERMINAL.has(j.status)).length + queue.length;
  const hasRecentError = list.some((j) => j.status === 'error' && Date.now() - (j.finishedAt || 0) < 60000);
  if (hasRecentError) badgeErrorUntil = Date.now() + 60000;
  const text = running ? String(running) : Date.now() < badgeErrorUntil ? '!' : '';
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: running ? '#e60023' : '#991b1b' }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Settings & filenames
// ---------------------------------------------------------------------------
async function getSettings() {
  return chrome.storage.local.get({ useSubfolder: true, downloadCount: 0, lastFile: '' });
}

async function recordDownload(filename) {
  const { downloadCount } = await getSettings();
  await chrome.storage.local.set({ downloadCount: (downloadCount || 0) + 1, lastFile: filename });
}

function cleanSegment(raw, fallback, max = 100) {
  const cleaned = String(raw || '')
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1F\x7F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s~]+|[.\s]+$/g, '')
    .slice(0, max)
    .trim();
  if (!cleaned || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned)) return fallback;
  return cleaned;
}

function toAscii(raw) {
  return String(raw || '')
    .normalize('NFKD')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\x20-\x7E]/g, '');
}

function buildYouTubeFilename(job, plan, useSubfolder, { ascii = false } = {}) {
  const title = ascii ? toAscii(plan.title || job.title) : plan.title || job.title;
  const base = cleanSegment(title, `youtube_${job.videoId}`);
  const name = plan.kind === 'audio' ? `${base}.${plan.ext}` : `${base} [${plan.label}].${plan.ext}`;
  const parts = [];
  if (useSubfolder) parts.push('YouTube');
  if (job.playlist) {
    parts.push(cleanSegment(job.playlist.title, 'Playlist', 80));
    const width = String(job.playlist.total || 1).length;
    parts.push(`${String(job.playlist.index).padStart(Math.max(2, width), '0')} - ${name}`);
  } else {
    parts.push(name);
  }
  return parts.join('/');
}

// The real (Unicode, sub-foldered) name is applied in onDeterminingFilename.
// This header is only the fallback if the OS rejects that name, so it is kept
// plain ASCII — a UTF-8 filename* here would hit the same rejection and Chrome
// would save the file as "download".
function contentDisposition(asciiPath) {
  const name = asciiPath.split('/').pop().replace(/["\\]/g, '') || 'video.mp4';
  return `attachment; filename="${name}"`;
}

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------
const runtime = new Map(); // jobId -> { job, plan, filename, controller, ... }
const running = new Set(); // jobIds counted against MAX_CONCURRENT
let queue = []; // pending playlist items

let keepAliveTimer = null;
function syncKeepAlive() {
  if (running.size > 0 && !keepAliveTimer) {
    // Any extension API call resets the service worker's idle timer.
    keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000);
  } else if (running.size === 0 && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function newJobId() {
  return `yt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

async function finishJob(jobId, patch) {
  const rt = runtime.get(jobId);
  if (rt) {
    rt.controller.abort();
    runtime.delete(jobId);
    if (rt.plan?.path === 'remux') {
      sendToOffscreen({ type: 'YT_CLEANUP', jobId }).catch(() => {});
    }
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'CLOSE_STREAM_FRAME', jobId }).catch(() => {});
  }
  running.delete(jobId);
  syncKeepAlive();
  await patchJob(jobId, { ...patch, finishedAt: Date.now() });
  pumpQueue();
}

/**
 * Start one download. Resolves as soon as the job is recorded; the rest runs
 * in the background so the popup never waits on the network.
 */
async function startJob(request) {
  const jobId = newJobId();
  const job = {
    jobId,
    videoId: request.videoId,
    height: Number(request.height) || 1080,
    kind: request.kind === 'audio' ? 'audio' : 'video',
    title: String(request.title || ''),
    label: request.kind === 'audio' ? 'Audio' : `${Number(request.height) || 1080}p`,
    playlist: request.playlist || null,
    status: 'preparing',
    phase: 'Finding streams…',
    progress: 0,
    createdAt: Date.now(),
  };
  running.add(jobId);
  syncKeepAlive();
  await mutateJobs((all) => {
    all[jobId] = job;
  });
  prepareJob(job, request).catch((err) => finishJob(jobId, { status: 'error', phase: 'Failed', error: err?.message || String(err) }));
  return jobId;
}

async function prepareJob(job, request) {
  const page = request.tabId != null ? await readYouTubePageContext(request.tabId, job.videoId) : {};
  const { plan } = await sendToOffscreen({
    type: 'YT_RESOLVE',
    videoId: job.videoId,
    height: job.height,
    kind: job.kind,
    visitorData: page.visitorData || null,
    page,
  });
  const settings = await getSettings();
  const filename = buildYouTubeFilename(job, plan, settings.useSubfolder);
  const asciiFilename = buildYouTubeFilename(job, plan, settings.useSubfolder, { ascii: true });
  const controller = new AbortController();
  const rt = { job, plan, filename, asciiFilename, controller, visitorData: page.visitorData || null, streamStarted: false };
  runtime.set(job.jobId, rt);

  await patchJob(job.jobId, {
    title: plan.title,
    label: plan.kind === 'audio' ? 'Audio' : plan.label,
    filename,
    status: 'starting',
    phase: plan.path === 'remux' ? 'Preparing WebM → MP4…' : 'Starting in Chrome…',
    bytesTotal: plan.size || 0,
  });

  if (plan.path === 'remux') {
    rt.remux = deferred();
    await sendToOffscreen({
      type: 'YT_REMUX_START',
      job: { jobId: job.jobId, videoId: job.videoId, visitorData: rt.visitorData, plan },
    });
  } else {
    // Start fetching right away so the first bytes are ready when Chrome asks.
    rt.sources = buildSources(rt);
  }

  await sendToOffscreen({ type: 'OPEN_STREAM', jobId: job.jobId, url: chrome.runtime.getURL(`${STREAM_PREFIX.slice(1)}${job.jobId}`) });
  setTimeout(() => {
    const current = runtime.get(job.jobId);
    if (current && !current.streamStarted) {
      finishJob(job.jobId, { status: 'error', phase: 'Failed', error: 'Chrome didn’t start the download. Check that downloads aren’t blocked, then try again.' });
    }
  }, STREAM_START_TIMEOUT_MS);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function buildSources(rt) {
  const make = (ref) => {
    if (!ref) return null;
    const tried = [ref.client];
    const source = new RangeSource({
      size: ref.size,
      signal: rt.controller.signal,
      getUrl: () => ref.url,
      refresh: async (status) => {
        patchJob(rt.job.jobId, { phase: `YouTube refused a piece (HTTP ${status}) — switching player…` }).catch(() => {});
        const res = await sendToOffscreen({
          type: 'YT_REFRESH_URL',
          videoId: rt.job.videoId,
          itag: ref.itag,
          size: ref.size,
          exclude: tried,
          visitorData: rt.visitorData,
        });
        tried.push(res.client);
        return res.url;
      },
    });
    // Kick off the first request immediately.
    source.fill();
    return source;
  };
  return { video: make(rt.plan.video), audio: make(rt.plan.audio) };
}

// ---------------------------------------------------------------------------
// The streamed Response Chrome downloads
// ---------------------------------------------------------------------------
async function* remuxedFile(rt) {
  const { fileName, dir } = await rt.remux.promise;
  const root = await navigator.storage.getDirectory();
  const handle = await (await root.getDirectoryHandle(dir)).getFileHandle(fileName);
  const file = await handle.getFile();
  rt.declared = file.size;
  const reader = file.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

function bodyFor(rt) {
  const { plan } = rt;
  if (plan.path === 'remux') return { iterator: remuxedFile(rt), length: 0 };

  const { video, audio } = rt.sources;
  if (video && audio) {
    const declared = plan.video.size && plan.audio.size ? plan.video.size + plan.audio.size : 0;
    return {
      length: declared,
      iterator: mergeFragmentedMp4({
        video,
        audio,
        videoSize: plan.video.size,
        audioSize: plan.audio.size,
        durationSec: plan.durationSec,
        declaredSize: declared,
      }),
    };
  }
  const only = video || audio;
  const ref = video ? plan.video : plan.audio;
  return { iterator: chunksOf(only), length: ref.size || 0 };
}

function streamResponse(jobId) {
  const rt = runtime.get(jobId);
  if (!rt) return new Response('This download link has expired.', { status: 404 });
  if (rt.streamStarted) return new Response('Already downloading.', { status: 409 });
  rt.streamStarted = true;

  const { iterator, length } = bodyFor(rt);
  rt.declared = length;
  let sent = 0;
  let lastReport = 0;

  const report = (force = false) => {
    if (!force && Date.now() - lastReport < PROGRESS_THROTTLE_MS) return;
    lastReport = Date.now();
    const total = rt.declared || 0;
    patchJob(jobId, {
      status: 'downloading',
      phase: 'Downloading in Chrome…',
      progress: total ? Math.min(sent / total, 0.999) : 0,
      bytesDone: sent,
      bytesTotal: total,
    }).catch(() => {});
  };

  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) {
          controller.close();
          report(true);
          return;
        }
        sent += value.byteLength;
        controller.enqueue(value);
        report();
      } catch (err) {
        controller.error(err);
        if (runtime.has(jobId)) {
          const cancelled = err?.name === 'AbortError';
          finishJob(jobId, cancelled
            ? { status: 'cancelled', phase: 'Cancelled' }
            : { status: 'error', phase: 'Failed', error: err?.message || 'Download failed.' });
        }
      }
    },
    cancel() {
      rt.controller.abort();
      iterator.return?.().catch?.(() => {});
    },
  });

  const headers = {
    'Content-Type': rt.plan.kind === 'audio' ? 'audio/mp4' : 'video/mp4',
    'Content-Disposition': contentDisposition(rt.asciiFilename),
    'Cache-Control': 'no-store',
  };
  if (length) headers['Content-Length'] = String(length);
  report(true);
  return new Response(body, { status: 200, headers });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(STREAM_PREFIX)) return;
  const jobId = decodeURIComponent(url.pathname.slice(STREAM_PREFIX.length));
  event.respondWith(streamResponse(jobId));
});

// ---------------------------------------------------------------------------
// Chrome download tracking
// ---------------------------------------------------------------------------
function jobIdFromDownloadUrl(url) {
  const prefix = chrome.runtime.getURL(STREAM_PREFIX.slice(1));
  if (!url || !url.startsWith(prefix)) return null;
  return decodeURIComponent(url.slice(prefix.length).split(/[?#]/)[0]);
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const jobId = jobIdFromDownloadUrl(item.finalUrl || item.url);
  const rt = jobId && runtime.get(jobId);
  if (rt?.filename) {
    suggest({ filename: rt.filename, conflictAction: 'uniquify' });
    return;
  }
  suggest();
});

chrome.downloads.onCreated.addListener((item) => {
  const jobId = jobIdFromDownloadUrl(item.finalUrl || item.url);
  if (!jobId) return;
  const rt = runtime.get(jobId);
  if (rt) rt.downloadId = item.id;
  patchJob(jobId, { downloadId: item.id }).catch(() => {});
  // Chrome owns the download now; the trigger frame can go.
  setTimeout(() => {
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'CLOSE_STREAM_FRAME', jobId }).catch(() => {});
  }, 3000);
});

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state || !['complete', 'interrupted'].includes(delta.state.current)) return;
  const { ytJobs = {} } = await chrome.storage.session.get('ytJobs');
  const job = Object.values(ytJobs).find((j) => j.downloadId === delta.id && !TERMINAL.has(j.status));
  if (!job) return;
  if (delta.state.current === 'complete') {
    const [item] = await chrome.downloads.search({ id: delta.id });
    await finishJob(job.jobId, { status: 'done', phase: 'Saved', progress: 1, bytesDone: item?.fileSize || job.bytesDone });
    await recordDownload(item?.filename?.split(/[\\/]/).pop() || job.filename || '');
    return;
  }
  const reason = delta.error?.current || '';
  if (/USER_CANCELED/.test(reason)) {
    await finishJob(job.jobId, { status: 'cancelled', phase: 'Cancelled' });
  } else {
    const current = (await chrome.storage.session.get('ytJobs')).ytJobs?.[job.jobId];
    await finishJob(job.jobId, {
      status: 'error',
      phase: 'Failed',
      error: current?.error || `Chrome stopped the download (${reason || 'interrupted'}).`,
    });
  }
});

// ---------------------------------------------------------------------------
// Playlists
// ---------------------------------------------------------------------------
const playlistCache = new Map(); // listId -> { playlist, at }

async function getPlaylistInfo(listId, tabId) {
  const cached = playlistCache.get(listId);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.playlist;
  let playlist = null;
  if (!/^RD/.test(listId)) {
    try {
      playlist = (await sendToOffscreen({ type: 'YT_PLAYLIST', listId })).playlist;
    } catch (_) {}
  }
  if (!playlist?.items?.length) {
    const fromPage = await readPlaylistFromPage(tabId);
    if (fromPage) playlist = { listId, ...fromPage };
  }
  if (!playlist?.items?.length) throw new Error('Couldn’t read this playlist. Make sure it’s public or unlisted.');
  playlistCache.set(listId, { playlist, at: Date.now() });
  return playlist;
}

async function persistQueue() {
  await chrome.storage.session.set({
    ytQueue: queue.map((q) => ({ videoId: q.videoId, title: q.title, height: q.height, kind: q.kind, playlist: q.playlist })),
  });
  const { ytJobs = {} } = await chrome.storage.session.get('ytJobs');
  updateBadge(ytJobs);
}

function pumpQueue() {
  let changed = false;
  while (running.size < MAX_CONCURRENT && queue.length) {
    const next = queue.shift();
    changed = true;
    startJob(next).catch(() => {});
  }
  if (changed) persistQueue().catch(() => {});
}

async function enqueuePlaylist({ listId, height, kind, tabId }) {
  const playlist = await getPlaylistInfo(listId, tabId);
  const total = playlist.items.length;
  const items = playlist.items.map((item, i) => ({
    videoId: item.videoId,
    title: item.title,
    height,
    kind,
    playlist: { listId, title: playlist.title, index: i + 1, total },
  }));
  queue.push(...items);
  await persistQueue();
  pumpQueue();
  // Warm the engine for the first few so they start instantly.
  for (const item of items.slice(0, 3)) {
    sendToOffscreen({ type: 'YT_WARM', videoId: item.videoId }).catch(() => {});
  }
  return { count: total, title: playlist.title };
}

// ---------------------------------------------------------------------------
// Messages from the popup and the offscreen engine
// ---------------------------------------------------------------------------
async function handleYouTubeMessage(message) {
  switch (message.type) {
    case 'PV_SET_INNERTUBE_UA':
      await setInnertubeUserAgent(message.ua || null);
      return { ok: true };

    case 'YT_GET_INFO': {
      if (!isValidVideoId(message.videoId)) throw new Error('This page is not a YouTube video.');
      const page = await readYouTubePageContext(message.tabId, message.videoId);
      const res = await sendToOffscreen({ type: 'YT_INFO', videoId: message.videoId, visitorData: page.visitorData || null, page });
      return { ok: true, info: res.info };
    }

    case 'YT_DOWNLOAD': {
      if (!isValidVideoId(message.videoId)) throw new Error('This page is not a YouTube video.');
      const jobId = await startJob({
        videoId: message.videoId,
        height: message.height,
        kind: message.kind,
        title: message.title,
        tabId: message.tabId,
      });
      return { ok: true, jobId };
    }

    case 'YT_PLAYLIST_INFO': {
      if (!isValidListId(message.listId)) throw new Error('Not a valid playlist.');
      const playlist = await getPlaylistInfo(message.listId, message.tabId);
      return { ok: true, playlist: { title: playlist.title, count: playlist.items.length } };
    }

    case 'YT_DOWNLOAD_PLAYLIST': {
      if (!isValidListId(message.listId)) throw new Error('Not a valid playlist.');
      const result = await enqueuePlaylist({
        listId: message.listId,
        height: Number(message.height) || 1080,
        kind: message.kind === 'audio' ? 'audio' : 'video',
        tabId: message.tabId,
      });
      return { ok: true, ...result };
    }

    case 'YT_CLEAR_QUEUE':
      queue = [];
      await persistQueue();
      return { ok: true };

    case 'YT_CANCEL': {
      const rt = runtime.get(message.jobId);
      if (rt?.downloadId != null) {
        await chrome.downloads.cancel(rt.downloadId).catch(() => {});
      }
      if (rt?.plan?.path === 'remux') {
        await sendToOffscreen({ type: 'YT_CANCEL', jobId: message.jobId }).catch(() => {});
      }
      await finishJob(message.jobId, { status: 'cancelled', phase: 'Cancelled' });
      return { ok: true };
    }

    case 'YT_DISMISS':
      await mutateJobs((all) => {
        delete all[message.jobId];
      });
      return { ok: true };

    case 'YT_JOB_UPDATE':
      await patchJob(message.jobId, message.patch || {});
      return { ok: true };

    case 'YT_REMUX_DONE': {
      runtime.get(message.jobId)?.remux?.resolve({ fileName: message.fileName, dir: message.dir || OPFS_DIR });
      return { ok: true };
    }

    case 'YT_REMUX_FAILED': {
      const rt = runtime.get(message.jobId);
      rt?.remux?.reject(new Error(message.error || 'Download failed.'));
      if (!rt?.streamStarted) {
        await finishJob(message.jobId, message.cancelled
          ? { status: 'cancelled', phase: 'Cancelled' }
          : { status: 'error', phase: 'Failed', error: message.error || 'Download failed.' });
      }
      return { ok: true };
    }

    default:
      return null;
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'background') return false;
  handleYouTubeMessage(message)
    .then((res) => sendResponse(res || { ok: false, error: 'Unknown request.' }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || 'Something went wrong.' }));
  return true;
});

// ---------------------------------------------------------------------------
// Pre-warm: resolve streams while the user is still watching, so the popup's
// quality buttons are ready to use the moment it opens.
// ---------------------------------------------------------------------------
function videoIdFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.replace(/^(www|m|music)\./, '');
    if (host === 'youtu.be') return url.pathname.split('/')[1] || null;
    if (host !== 'youtube.com') return null;
    if (url.pathname === '/watch') return url.searchParams.get('v');
    return (/^\/(?:shorts|live)\/([\w-]{11})/.exec(url.pathname) || [])[1] || null;
  } catch (_) {
    return null;
  }
}

const warmTimers = new Map();
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  const videoId = videoIdFromUrl(tab.url || '');
  if (!isValidVideoId(videoId)) return;
  clearTimeout(warmTimers.get(tabId));
  warmTimers.set(tabId, setTimeout(async () => {
    warmTimers.delete(tabId);
    const page = await readYouTubePageContext(tabId, videoId);
    sendToOffscreen({ type: 'YT_WARM', videoId, visitorData: page.visitorData || null }).catch(() => {});
  }, 1200));
});

// On service-worker start, resume any queued playlist items and clear stale jobs.
(async () => {
  const { ytQueue = [], ytJobs = {} } = await chrome.storage.session.get(['ytQueue', 'ytJobs']);
  let stale = false;
  for (const job of Object.values(ytJobs)) {
    if (!TERMINAL.has(job.status)) {
      Object.assign(job, { status: 'error', phase: 'Failed', error: 'The extension restarted during this download. Please try again.', finishedAt: Date.now() });
      stale = true;
    }
  }
  if (stale) await chrome.storage.session.set({ ytJobs });
  if (ytQueue.length && queue.length === 0) {
    queue = ytQueue;
    pumpQueue();
  }
  updateBadge(ytJobs);
})().catch(() => {});

// Test hook (harmless in production).
self.__pvYt = { startJob, runtime, ensureOffscreen, handleYouTubeMessage, mutateJobs, sendToOffscreen, playlistCache, queue: () => queue };
