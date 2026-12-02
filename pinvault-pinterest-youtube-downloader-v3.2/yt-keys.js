// PinVault keyboard shortcuts for YouTube:
//   A  -> back 5 seconds
//   D  -> forward 5 seconds
//   B  -> 2x speed on / off. Stays at 2x across videos, ads and page reloads until B is pressed again.
(() => {
  if (window.__pvYtKeys) return;
  window.__pvYtKeys = true;

  const SEEK_SECONDS = 5;
  const BOOST_RATE = 2;
  const STORAGE_KEY = 'ytSpeedBoost';
  const SPEED_UI = '.ytp-settings-menu, .ytp-popup, ytd-menu-popup-renderer, tp-yt-iron-dropdown, yt-sheet-view-model, ytm-menu-popup-renderer, ytmusic-menu-popup-renderer';

  let boost = false;
  let rateBeforeBoost = 1;
  let lastSpeedIntent = 0;

  // Physical key positions as a fallback for non-Latin keyboard layouts (Cyrillic, Hindi, Arabic…).
  const CODE_TO_KEY = { KeyA: 'a', KeyD: 'd', KeyB: 'b' };

  chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    boost = stored[STORAGE_KEY] === true;
    if (boost) applyBoostTo(findVideo());
  }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEY in changes)) return;
    const next = changes[STORAGE_KEY].newValue === true;
    if (next === boost) return;
    boost = next;
    const video = findVideo();
    if (video) video.playbackRate = boost ? BOOST_RATE : rateBeforeBoost;
  });

  function isTypingTarget(event) {
    const el = event.composedPath?.()[0] || event.target;
    if (!(el instanceof Element)) return false;
    if (el.isContentEditable || el.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')) return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(type);
    }
    return false;
  }

  function isVisible(video) {
    const r = video.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }

  // The largest visible video with media loaded: the watch-page player, the active Short or the mini-player.
  function findVideo() {
    let best = null;
    let bestArea = 0;
    for (const video of document.querySelectorAll('video')) {
      if (video.readyState === 0 && !video.currentSrc) continue;
      if (!isVisible(video)) continue;
      const r = video.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) { best = video; bestArea = area; }
    }
    return best;
  }

  function seekBy(video, delta) {
    let target = video.currentTime + delta;
    const { seekable } = video;
    if (seekable && seekable.length) {
      const start = seekable.start(0);
      const end = seekable.end(seekable.length - 1);
      target = Math.min(Math.max(target, start), end);
    } else if (Number.isFinite(video.duration)) {
      target = Math.min(Math.max(target, 0), video.duration);
    } else {
      target = Math.max(target, 0);
    }
    video.currentTime = target;
  }

  function applyBoostTo(video) {
    if (!boost || !video) return;
    if (video.playbackRate !== BOOST_RATE) video.playbackRate = BOOST_RATE;
  }

  function setBoost(on) {
    boost = on;
    chrome.storage.local.set({ [STORAGE_KEY]: on }).catch(() => {});
  }

  function toggleBoost(video) {
    if (boost) {
      setBoost(false);
      video.playbackRate = rateBeforeBoost;
    } else {
      rateBeforeBoost = video.playbackRate === BOOST_RATE ? 1 : video.playbackRate || 1;
      setBoost(true);
      video.playbackRate = BOOST_RATE;
    }
  }

  window.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (isTypingTarget(event)) return;

    const typed = event.key && event.key.length === 1 && /[a-z]/i.test(event.key) ? event.key.toLowerCase() : CODE_TO_KEY[event.code];
    if (typed !== 'a' && typed !== 'd' && typed !== 'b') {
      // YouTube's own speed keys (Shift+< / Shift+>) mean the user is picking a speed themselves.
      if (event.key === '<' || event.key === '>') lastSpeedIntent = Date.now();
      return;
    }

    const video = findVideo();
    if (!video) return;

    event.preventDefault();
    event.stopImmediatePropagation();

    if (typed === 'a') {
      seekBy(video, -SEEK_SECONDS);
    } else if (typed === 'd') {
      seekBy(video, SEEK_SECONDS);
    } else if (!event.repeat) {
      toggleBoost(video);
    }
  }, true);

  // Clicking inside YouTube's speed menus counts as choosing a speed manually.
  document.addEventListener('pointerdown', (event) => {
    const el = event.composedPath?.()[0] || event.target;
    if (el instanceof Element && el.closest(SPEED_UI)) lastSpeedIntent = Date.now();
  }, true);

  // Media events don't bubble, but they do pass through the capture phase on document.
  for (const type of ['loadedmetadata', 'loadeddata', 'playing']) {
    document.addEventListener(type, (event) => {
      if (event.target instanceof HTMLVideoElement) applyBoostTo(event.target);
    }, true);
  }

  // YouTube resets the speed to 1x on every new video and ad. Put 2x back unless the user picked a speed.
  document.addEventListener('ratechange', (event) => {
    const video = event.target;
    if (!boost || !(video instanceof HTMLVideoElement)) return;
    if (video.playbackRate === BOOST_RATE) return;
    if (Date.now() - lastSpeedIntent < 1500) {
      rateBeforeBoost = video.playbackRate;
      setBoost(false);
      return;
    }
    applyBoostTo(video);
  }, true);

  // YouTube is a single-page app: re-check after in-app navigation too.
  document.addEventListener('yt-navigate-finish', () => {
    setTimeout(() => applyBoostTo(findVideo()), 300);
  });
})();
