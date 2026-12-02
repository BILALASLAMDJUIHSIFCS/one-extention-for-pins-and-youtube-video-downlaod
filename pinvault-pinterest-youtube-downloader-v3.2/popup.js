// PinVault popup.
// YouTube: quality buttons render instantly from the tab's URL and title; one
// click hands the download to the background, which streams it into Chrome's
// own Downloads list. Sizes / availability fill in when the (usually already
// pre-warmed) stream lookup answers.

const $ = (id) => document.getElementById(id);

const LADDER = [
  { height: 4320, badge: '8K', hiddenUntilAvailable: true },
  { height: 2160, badge: '4K' },
  { height: 1440, badge: '2K' },
  { height: 1080, badge: 'Full HD', featured: true },
  { height: 720, badge: 'HD' },
  { height: 480, badge: 'SD' },
  { height: 360, badge: 'SD' },
  { height: 240, badge: 'Low' },
  { height: 144, badge: 'Low' },
];

const state = {
  tab: null,
  videoId: null,
  listId: null,
  scope: 'video',
  info: null,
  playlist: null,
};

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------
function parseYouTubeUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch (_) {
    return { videoId: null, listId: null };
  }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  let videoId = null;
  if (host === 'youtu.be') {
    videoId = url.pathname.split('/')[1];
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.pathname === '/watch') videoId = url.searchParams.get('v');
    else videoId = (/^\/(?:shorts|live|embed|v)\/([\w-]{11})/.exec(url.pathname) || [])[1];
  }
  const listId = url.searchParams.get('list');
  return {
    videoId: videoId && /^[\w-]{11}$/.test(videoId) ? videoId : null,
    listId: listId && /^[\w-]{10,}$/.test(listId) ? listId : null,
  };
}

function detectSite(rawUrl) {
  let host = '';
  try {
    host = new URL(rawUrl).hostname;
  } catch (_) {}
  if (/(^|\.)pinterest\.[a-z.]+$/i.test(host)) return 'pinterest';
  if (/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(host)) return 'youtube';
  return 'other';
}

function formatBytes(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function formatDuration(totalSec) {
  const s = Math.max(0, Math.round(totalSec || 0));
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function showPanel(name) {
  for (const panel of ['pinterestPanel', 'youtubePanel', 'otherPanel']) {
    $(panel).hidden = panel !== name;
  }
}

function setChip(text) {
  const chip = $('siteChip');
  chip.textContent = text || '';
  chip.hidden = !text;
}

async function sendToBackground(message) {
  const res = await chrome.runtime.sendMessage({ target: 'background', ...message });
  if (!res?.ok) throw new Error(res?.error || 'Something went wrong.');
  return res;
}

// ---------------------------------------------------------------------------
// Quality buttons (rendered before any network request)
// ---------------------------------------------------------------------------
function renderQualityButtons() {
  const grid = $('qualityGrid');
  grid.replaceChildren();
  for (const step of LADDER) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `q${step.featured ? ' is-featured' : ''}`;
    button.dataset.height = String(step.height);
    button.hidden = Boolean(step.hiddenUntilAvailable);

    const res = document.createElement('span');
    res.className = 'q-res';
    res.textContent = `${step.height}p`;
    const sub = document.createElement('span');
    sub.className = 'q-sub';
    sub.textContent = step.badge;
    button.append(res, sub);
    button.setAttribute('aria-label', `Download ${step.height}p`);
    button.addEventListener('click', () => onQualityClick(button, { height: step.height, kind: 'video' }));
    grid.append(button);
  }
  $('audioButton').addEventListener('click', (e) => onQualityClick(e.currentTarget, { height: 0, kind: 'audio' }));
}

function applyInfo(info) {
  const byHeight = new Map(info.heights.map((h) => [h.height, h]));
  const scopeIsPlaylist = state.scope === 'playlist';
  for (const button of $('qualityGrid').querySelectorAll('.q')) {
    const height = Number(button.dataset.height);
    const step = LADDER.find((s) => s.height === height);
    const option = byHeight.get(height);
    const sub = button.querySelector('.q-sub');
    const res = button.querySelector('.q-res');
    if (button.classList.contains('is-sent')) continue;

    if (scopeIsPlaylist) {
      // Each playlist video falls back to its best quality at or below this one.
      button.hidden = Boolean(step.hiddenUntilAvailable);
      button.disabled = false;
      res.textContent = `${height}p`;
      sub.textContent = step.badge;
      continue;
    }
    if (option) {
      button.hidden = false;
      button.disabled = false;
      res.textContent = option.label;
      const size = option.size ? `~${formatBytes(option.size)}` : step.badge;
      sub.textContent = option.path === 'remux' ? `${size} · ${option.codec}` : size;
      button.title = `${option.label} · ${option.codec}${option.path === 'remux' ? ' (converted to MP4 after download)' : ''}`;
    } else {
      button.hidden = Boolean(step.hiddenUntilAvailable);
      button.disabled = true;
      res.textContent = `${height}p`;
      sub.textContent = 'Not available';
      button.title = '';
    }
  }
  const audioSub = $('audioSub');
  if (!$('audioButton').classList.contains('is-sent')) {
    audioSub.textContent = info.audio
      ? `M4A · ${info.audio.kbps ? `${info.audio.kbps} kbps · ` : ''}${info.audio.size ? `~${formatBytes(info.audio.size)}` : 'AAC'}`
      : 'M4A';
  }
}

function setInfoLine(kind, text) {
  const line = $('infoLine');
  line.classList.toggle('is-error', kind === 'error');
  $('infoSpinner').hidden = kind !== 'loading';
  $('infoText').textContent = text;
  $('infoRetry').hidden = kind !== 'error';
}

async function loadInfo() {
  if (!state.videoId) return;
  setInfoLine('loading', 'Checking available qualities…');
  try {
    const { info } = await sendToBackground({ type: 'YT_GET_INFO', tabId: state.tab.id, videoId: state.videoId });
    state.info = info;
    $('ytTitle').textContent = info.title || $('ytTitle').textContent;
    $('ytAuthor').textContent = info.author || '';
    if (info.durationSec) {
      $('ytDuration').textContent = formatDuration(info.durationSec);
      $('ytDuration').hidden = false;
    }
    applyInfo(info);
    if (state.scope === 'video') {
      setInfoLine('ok', info.maxHeight ? `Ready · up to ${info.maxHeight}p · one click to download` : 'Ready');
    }
  } catch (err) {
    if (state.scope === 'video') setInfoLine('error', err.message);
  }
}

async function loadPlaylist() {
  if (!state.listId) return;
  try {
    const { playlist } = await sendToBackground({ type: 'YT_PLAYLIST_INFO', listId: state.listId, tabId: state.tab.id });
    state.playlist = playlist;
    $('playlistCount').textContent = `· ${playlist.count}`;
    if (state.scope === 'playlist') {
      setInfoLine('ok', `${playlist.title} · ${playlist.count} videos · pick a quality to download all`);
    }
  } catch (err) {
    if (state.scope === 'playlist') setInfoLine('error', err.message);
  }
}

function setScope(scope) {
  state.scope = scope;
  for (const btn of document.querySelectorAll('[data-scope]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.scope === scope));
  }
  $('videoCard').hidden = scope === 'playlist' && !state.videoId;
  if (scope === 'playlist') {
    if (state.playlist) {
      setInfoLine('ok', `${state.playlist.title} · ${state.playlist.count} videos · pick a quality to download all`);
    } else {
      setInfoLine('loading', 'Reading playlist…');
      loadPlaylist();
    }
    applyInfo(state.info || { heights: [], audio: null });
  } else if (state.info) {
    applyInfo(state.info);
    setInfoLine('ok', `Ready · up to ${state.info.maxHeight}p · one click to download`);
  } else {
    loadInfo();
  }
}

// ---------------------------------------------------------------------------
// One-click download
// ---------------------------------------------------------------------------
let toastTimer = null;
function showToast(text, isError = false) {
  const toast = $('toast');
  toast.textContent = text;
  toast.classList.toggle('is-error', isError);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, isError ? 8000 : 4500);
}

function markSent(button, text) {
  const sub = button.querySelector('.q-sub');
  const previous = sub.textContent;
  button.classList.add('is-sent');
  sub.textContent = text;
  setTimeout(() => {
    button.classList.remove('is-sent');
    sub.textContent = previous;
  }, 2500);
}

async function onQualityClick(button, { height, kind }) {
  const label = kind === 'audio' ? 'Audio' : `${height}p`;
  try {
    if (state.scope === 'playlist') {
      markSent(button, 'Queuing…');
      const res = await sendToBackground({
        type: 'YT_DOWNLOAD_PLAYLIST',
        listId: state.listId,
        height,
        kind,
        tabId: state.tab.id,
      });
      showToast(`Queued ${res.count} videos at ${label}. They’ll appear in Chrome’s downloads, 2 at a time.`);
      return;
    }
    markSent(button, 'Sent ✓');
    const title = state.info?.title || $('ytTitle').textContent;
    await sendToBackground({ type: 'YT_DOWNLOAD', videoId: state.videoId, height, kind, title, tabId: state.tab.id });
    showToast(`${label} is starting in Chrome’s downloads — you can close this popup.`);
  } catch (err) {
    button.classList.remove('is-sent');
    showToast(err.message, true);
  }
}

// ---------------------------------------------------------------------------
// Recent downloads
// ---------------------------------------------------------------------------
const TERMINAL = new Set(['done', 'error', 'cancelled']);

function renderJobs(jobsMap = {}, queue = []) {
  const jobs = Object.values(jobsMap).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 5);
  const list = $('jobsList');
  list.replaceChildren();
  $('jobsSection').hidden = jobs.length === 0 && queue.length === 0;
  $('queueInfo').hidden = queue.length === 0;
  $('queueText').textContent = queue.length ? `${queue.length} queued` : '';

  for (const job of jobs) {
    const item = document.createElement('li');
    item.className = `job${job.status === 'done' ? ' is-done' : ''}${job.status === 'error' ? ' is-error' : ''}`;

    const top = document.createElement('div');
    top.className = 'job-top';
    const name = document.createElement('span');
    name.className = 'job-name';
    name.textContent = job.title || job.videoId;
    name.title = job.filename || job.title || '';
    const tag = document.createElement('span');
    tag.className = 'job-tag';
    tag.textContent = job.kind === 'audio' ? 'M4A' : job.label;

    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'job-action';
    if (!TERMINAL.has(job.status)) {
      action.textContent = 'Cancel';
      action.setAttribute('aria-label', `Cancel download of ${job.title || 'video'}`);
      action.addEventListener('click', () => sendToBackground({ type: 'YT_CANCEL', jobId: job.jobId }).catch(() => {}));
    } else if (job.status === 'done' && typeof job.downloadId === 'number') {
      action.textContent = 'Show';
      action.setAttribute('aria-label', `Show ${job.title || 'file'} in folder`);
      action.addEventListener('click', () => chrome.downloads.show(job.downloadId));
    } else {
      action.textContent = 'Dismiss';
      action.setAttribute('aria-label', `Remove ${job.title || 'download'} from the list`);
      action.addEventListener('click', () => sendToBackground({ type: 'YT_DISMISS', jobId: job.jobId }).catch(() => {}));
    }
    top.append(name, tag, action);

    const pct = Math.round((job.status === 'done' ? 1 : job.progress || 0) * 100);
    const progress = document.createElement('div');
    progress.className = 'progress';
    progress.setAttribute('role', 'progressbar');
    progress.setAttribute('aria-label', `Progress for ${job.title || 'download'}`);
    progress.setAttribute('aria-valuenow', String(pct));
    progress.setAttribute('aria-valuemin', '0');
    progress.setAttribute('aria-valuemax', '100');
    const bar = document.createElement('div');
    bar.className = 'progress-bar';
    bar.style.width = `${pct}%`;
    progress.append(bar);

    const status = document.createElement('div');
    status.className = 'job-status';
    const phase = document.createElement('span');
    phase.textContent = job.status === 'error' ? job.error || 'Failed' : job.phase || '';
    const detail = document.createElement('span');
    if (job.status === 'downloading' && job.bytesTotal) {
      detail.textContent = `${formatBytes(job.bytesDone)} / ${formatBytes(job.bytesTotal)}`;
    } else if (job.status === 'downloading' && job.bytesDone) {
      detail.textContent = formatBytes(job.bytesDone);
    } else if (!TERMINAL.has(job.status) && pct) {
      detail.textContent = `${pct}%`;
    }
    status.append(phase, detail);

    item.append(top, progress, status);
    list.append(item);
  }
}

async function refreshJobs() {
  const { ytJobs = {}, ytQueue = [] } = await chrome.storage.session.get(['ytJobs', 'ytQueue']);
  renderJobs(ytJobs, ytQueue);
}

// ---------------------------------------------------------------------------
// Settings & stats
// ---------------------------------------------------------------------------
async function initSettings() {
  const data = await chrome.storage.local.get({ useSubfolder: true, downloadCount: 0, lastFile: '' });
  const checkbox = $('useSubfolder');
  checkbox.checked = Boolean(data.useSubfolder);
  checkbox.addEventListener('change', () => chrome.storage.local.set({ useSubfolder: checkbox.checked }));
  renderStats(data);
}

function renderStats({ downloadCount, lastFile }) {
  $('dlCount').textContent = String(downloadCount || 0);
  $('lastFile').textContent = lastFile || '';
  $('lastFileRow').hidden = !lastFile;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && (changes.ytJobs || changes.ytQueue)) refreshJobs();
  if (area === 'local' && (changes.downloadCount || changes.lastFile)) {
    chrome.storage.local.get({ downloadCount: 0, lastFile: '' }).then(renderStats);
  }
});

// ---------------------------------------------------------------------------
// Boot — render first, fetch after
// ---------------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tab = tab || null;
  const url = tab?.url || '';
  const site = detectSite(url);

  initSettings();
  refreshJobs();
  $('clearQueue').addEventListener('click', () => sendToBackground({ type: 'YT_CLEAR_QUEUE' }).catch(() => {}));

  if (site === 'pinterest') {
    setChip('Pinterest');
    showPanel('pinterestPanel');
    return;
  }

  if (site !== 'youtube') {
    showPanel('otherPanel');
    return;
  }

  setChip('YouTube');
  const { videoId, listId } = parseYouTubeUrl(url);
  state.videoId = videoId;
  state.listId = listId;

  if (!videoId && !listId) {
    $('otherTitle').textContent = 'Open a video or playlist';
    $('otherText').textContent = 'Open any YouTube video, Short or playlist, then click PinVault to download it in one click.';
    showPanel('otherPanel');
    return;
  }

  // Everything below is synchronous: the buttons are on screen immediately.
  renderQualityButtons();
  showPanel('youtubePanel');
  $('infoRetry').addEventListener('click', () => (state.scope === 'playlist' ? loadPlaylist() : loadInfo()));

  if (videoId) {
    const thumb = $('ytThumb');
    thumb.src = `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
    thumb.alt = 'Video thumbnail';
    $('ytTitle').textContent = (tab.title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/, '') || 'YouTube video';
  }

  if (listId) {
    $('scopeRow').hidden = false;
    for (const btn of document.querySelectorAll('[data-scope]')) {
      btn.addEventListener('click', () => setScope(btn.dataset.scope));
    }
    loadPlaylist();
  }

  if (videoId) {
    loadInfo();
  } else {
    // A /playlist page: there is no single video to download.
    $('scopeRow').hidden = true;
    setScope('playlist');
  }
});
