// PinVault — YouTube format planner.
// Maps YouTube's adaptive (DASH) streams onto a fixed quality ladder so the
// popup can show buttons instantly, before any network request has finished.
// Every video option pairs a video-only stream with an audio-only stream so the
// saved file always has sound.
//
// Preference per height (yt-dlp-style: resolution > fps > codec > bitrate):
//   1. MP4-container video (H.264, then AV1) + AAC → merged on the fly and
//      streamed straight into Chrome's download manager.
//   2. WebM-only heights (VP9, usually 1440p/4K without AV1) → downloaded,
//      remuxed into MP4, then handed to Chrome.

export const QUALITY_LADDER = [4320, 2160, 1440, 1080, 720, 480, 360, 240, 144];

const CODEC_LABELS = { avc: 'H.264', vp9: 'VP9', av1: 'AV1', aac: 'AAC', opus: 'Opus' };
const VIDEO_CODEC_RANK = { avc: 0, av1: 1, vp9: 2 };

export function codecOf(mimeType = '') {
  const match = /codecs="([^"]+)"/i.exec(mimeType);
  const codec = (match?.[1] || '').toLowerCase().trim();
  if (codec.startsWith('avc1') || codec.startsWith('avc3')) return 'avc';
  if (codec.startsWith('vp9') || codec.startsWith('vp09')) return 'vp9';
  if (codec.startsWith('av01')) return 'av1';
  if (codec.startsWith('mp4a')) return 'aac';
  if (codec.startsWith('opus')) return 'opus';
  return codec.split('.')[0] || 'unknown';
}

export function containerOf(mimeType = '') {
  return /\/webm/i.test(mimeType) ? 'webm' : 'mp4';
}

function isHdr(format) {
  const transfer = format.color_info?.transfer_characteristics || '';
  return /HDR/i.test(format.quality_label || '') || /2084|B67|HLG/i.test(transfer);
}

function isPlayable(format) {
  if (!format || typeof format.itag !== 'number') return false;
  if (Array.isArray(format.drm_families) && format.drm_families.length > 0) return false;
  return Boolean(format.url || format.signature_cipher || format.cipher);
}

function resolutionOf(format) {
  const fromLabel = /^(\d{3,4})p/.exec(format.quality_label || '');
  if (fromLabel) return Number(fromLabel[1]);
  const w = Number(format.width) || 0;
  const h = Number(format.height) || 0;
  return w && h ? Math.min(w, h) : h;
}

function bucketOf(res) {
  return QUALITY_LADDER.find((h) => res >= h) || 144;
}

export function sizeOf(format, durationSec) {
  const exact = Number(format?.content_length) || 0;
  if (exact) return exact;
  const bitrate = Number(format?.average_bitrate || format?.bitrate) || 0;
  return bitrate && durationSec ? Math.round((bitrate * durationSec) / 8) : 0;
}

export function badgeFor(height) {
  if (height >= 4320) return '8K';
  if (height >= 2160) return '4K';
  if (height >= 1440) return '2K';
  if (height >= 1080) return 'Full HD';
  if (height >= 720) return 'HD';
  return 'SD';
}

function audioPool(formats) {
  const audio = formats.filter((f) =>
    isPlayable(f) && (f.mime_type || '').startsWith('audio/') && ['aac', 'opus'].includes(codecOf(f.mime_type)) && !f.is_drc
  );
  // Prefer the original-language track when YouTube offers dubbed audio.
  const original = audio.filter((f) => !f.audio_track || f.audio_track.audio_is_default || f.is_original);
  return original.length > 0 ? original : audio;
}

const byBitrate = (a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);

export function aacFormats(formats) {
  return audioPool(formats).filter((f) => codecOf(f.mime_type) === 'aac').sort(byBitrate);
}

function anyAudioFormats(formats) {
  const pool = audioPool(formats);
  return [...pool].sort((a, b) => {
    const ca = codecOf(a.mime_type) === 'aac' ? 0 : 1;
    const cb = codecOf(b.mime_type) === 'aac' ? 0 : 1;
    return ca - cb || byBitrate(a, b);
  });
}

/** Group playable video streams by ladder height, best candidate first. */
function videoBuckets(formats) {
  const videos = formats.filter((f) =>
    isPlayable(f) &&
    (f.mime_type || '').startsWith('video/') &&
    codecOf(f.mime_type) in VIDEO_CODEC_RANK &&
    !isHdr(f) &&
    resolutionOf(f) > 0
  );
  const buckets = new Map();
  for (const f of videos) {
    const h = bucketOf(resolutionOf(f));
    if (!buckets.has(h)) buckets.set(h, []);
    buckets.get(h).push(f);
  }
  for (const list of buckets.values()) {
    list.sort((a, b) => {
      // MP4 first (streamable), then higher fps, then codec, then bitrate.
      const ca = containerOf(a.mime_type) === 'mp4' ? 0 : 1;
      const cb = containerOf(b.mime_type) === 'mp4' ? 0 : 1;
      if (ca !== cb) return ca - cb;
      const fa = Number(a.fps) || 30;
      const fb = Number(b.fps) || 30;
      if (fa !== fb) return fb - fa;
      const ra = VIDEO_CODEC_RANK[codecOf(a.mime_type)];
      const rb = VIDEO_CODEC_RANK[codecOf(b.mime_type)];
      if (ra !== rb) return ra - rb;
      return byBitrate(a, b);
    });
  }
  return buckets;
}

/** Per-height summary for the popup. */
export function summarizeFormats(formats = [], durationSec = 0) {
  const buckets = videoBuckets(formats);
  const aac = aacFormats(formats);
  const anyAudio = anyAudioFormats(formats);
  const heights = [...buckets.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([height, list]) => {
      const best = list[0];
      const streamable = containerOf(best.mime_type) === 'mp4' && aac.length > 0;
      const audio = streamable ? aac[0] : anyAudio[0];
      const fps = Number(best.fps) || 30;
      return {
        height,
        fps,
        label: fps > 30 ? `${height}p${fps}` : `${height}p`,
        codec: CODEC_LABELS[codecOf(best.mime_type)] || '',
        path: streamable ? 'stream' : 'remux',
        size: sizeOf(best, durationSec) + (audio ? sizeOf(audio, durationSec) : 0),
      };
    });
  const topAudio = aac[0] || null;
  return {
    heights,
    maxHeight: heights[0]?.height || 0,
    audio: topAudio
      ? { size: sizeOf(topAudio, durationSec), kbps: Math.round((Number(topAudio.bitrate) || 0) / 1000) }
      : null,
  };
}

/**
 * Choose concrete streams for a requested quality.
 * Falls back to the best available height at or below the request (or the
 * lowest available one if the request is below everything on offer).
 * @param {Array<object>} formats
 * @param {{ height?: number, kind?: 'video' | 'audio', durationSec?: number }} request
 */
export function planFormats(formats = [], { height = 1080, kind = 'video', durationSec = 0 } = {}) {
  const aac = aacFormats(formats);
  if (kind === 'audio') {
    const audio = aac.length ? aac : anyAudioFormats(formats);
    if (!audio.length) throw new Error('This video has no downloadable audio stream.');
    const top = audio[0];
    return {
      kind: 'audio',
      path: containerOf(top.mime_type) === 'mp4' ? 'stream' : 'remux',
      label: 'Audio',
      height: 0,
      fps: 0,
      ext: 'm4a',
      videoItags: [],
      audioItags: audio.map((f) => f.itag),
      size: sizeOf(top, durationSec),
    };
  }

  const buckets = videoBuckets(formats);
  const available = [...buckets.keys()].sort((a, b) => b - a);
  if (!available.length) throw new Error('This video has no downloadable video streams.');
  const chosen = available.find((h) => h <= height) ?? available[available.length - 1];
  const list = buckets.get(chosen);
  const best = list[0];
  const streamable = containerOf(best.mime_type) === 'mp4' && aac.length > 0;
  const audio = streamable ? aac : anyAudioFormats(formats);
  const candidates = streamable ? list.filter((f) => containerOf(f.mime_type) === 'mp4') : list;
  const fps = Number(best.fps) || 30;

  return {
    kind: 'video',
    path: streamable ? 'stream' : 'remux',
    label: fps > 30 ? `${chosen}p${fps}` : `${chosen}p`,
    height: chosen,
    fps,
    ext: 'mp4',
    codec: CODEC_LABELS[codecOf(best.mime_type)] || '',
    videoItags: candidates.map((f) => f.itag),
    audioItags: audio.map((f) => f.itag),
    size: sizeOf(best, durationSec) + (audio[0] ? sizeOf(audio[0], durationSec) : 0),
  };
}
