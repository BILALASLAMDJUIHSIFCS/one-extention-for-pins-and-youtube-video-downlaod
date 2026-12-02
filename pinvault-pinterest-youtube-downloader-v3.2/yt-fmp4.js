// PinVault — streaming, lossless merger for YouTube's fragmented MP4 (DASH) streams.
//
// YouTube serves video-only and audio-only streams as fragmented MP4:
//   ftyp · moov · sidx · (moof · mdat) × N
// Merging them never needs to decode or even demux samples. We build one init
// segment that holds both tracks, then interleave the untouched moof+mdat pairs
// from both inputs by timestamp, only rewriting track IDs, sequence numbers and
// (if present) absolute base offsets. Output is produced strictly in order, so
// it can be streamed straight into Chrome's download manager while the inputs
// are still downloading.

const enc = new TextEncoder();
const dec = new TextDecoder('latin1');

// ---------------------------------------------------------------------------
// Box helpers
// ---------------------------------------------------------------------------
function readType(bytes, at) {
  return dec.decode(bytes.subarray(at, at + 4));
}

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readUint64(dv, at) {
  return dv.getUint32(at) * 2 ** 32 + dv.getUint32(at + 4);
}

function writeUint64(dv, at, value) {
  dv.setUint32(at, Math.floor(value / 2 ** 32));
  dv.setUint32(at + 4, value >>> 0);
}

/** Parse direct children of a container payload. Returns [{ type, start, size, headerSize }]. */
function children(bytes, from = 0, to = bytes.byteLength) {
  const out = [];
  const dv = view(bytes);
  let at = from;
  while (at + 8 <= to) {
    let size = dv.getUint32(at);
    const type = readType(bytes, at + 4);
    let headerSize = 8;
    if (size === 1) {
      size = readUint64(dv, at + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < headerSize || at + size > to) break;
    out.push({ type, start: at, size, headerSize });
    at += size;
  }
  return out;
}

function findChild(bytes, type, from, to) {
  return children(bytes, from, to).find((c) => c.type === type) || null;
}

function makeBox(type, ...payloads) {
  const size = 8 + payloads.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(size);
  const dv = view(out);
  dv.setUint32(0, size);
  out.set(enc.encode(type), 4);
  let at = 8;
  for (const p of payloads) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function freeBox(size) {
  const out = new Uint8Array(size);
  view(out).setUint32(0, size);
  out.set(enc.encode('free'), 4);
  return out;
}

function concat(parts) {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Top-level box reader over a sequential chunk source
// ---------------------------------------------------------------------------
/**
 * @typedef {{ read(): Promise<Uint8Array | null> }} ChunkSource
 */
export class BoxReader {
  /** @param {ChunkSource} source */
  constructor(source) {
    this.source = source;
    this.chunks = [];
    this.buffered = 0;
    this.position = 0; // absolute offset of the first buffered byte
    this.ended = false;
  }

  async fill(min) {
    while (this.buffered < min && !this.ended) {
      const chunk = await this.source.read();
      if (!chunk) {
        this.ended = true;
        break;
      }
      if (chunk.byteLength) {
        this.chunks.push(chunk);
        this.buffered += chunk.byteLength;
      }
    }
    return this.buffered >= min;
  }

  peekBytes(n) {
    const out = new Uint8Array(n);
    let at = 0;
    for (const c of this.chunks) {
      const take = Math.min(c.byteLength, n - at);
      out.set(c.subarray(0, take), at);
      at += take;
      if (at >= n) break;
    }
    return out;
  }

  take(n) {
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      const c = this.chunks[0];
      const take = Math.min(c.byteLength, n - at);
      out.set(c.subarray(0, take), at);
      at += take;
      if (take === c.byteLength) this.chunks.shift();
      else this.chunks[0] = c.subarray(take);
    }
    this.buffered -= n;
    this.position += n;
    return out;
  }

  /** @returns {Promise<{ type: string, start: number, bytes: Uint8Array } | null>} */
  async next() {
    if (!(await this.fill(8))) {
      if (this.buffered > 0) throw new Error('Stream ended in the middle of an MP4 box.');
      return null;
    }
    const head = this.peekBytes(Math.min(16, this.buffered));
    const dv = view(head);
    let size = dv.getUint32(0);
    const type = readType(head, 4);
    if (size === 1) {
      if (!(await this.fill(16))) throw new Error('Truncated MP4 box header.');
      size = readUint64(view(this.peekBytes(16)), 8);
    } else if (size === 0) {
      // Box runs to the end of the stream.
      while (await this.fill(this.buffered + 1)) {}
      size = this.buffered;
    }
    if (size < 8) throw new Error(`Invalid MP4 box size for "${type}".`);
    if (!(await this.fill(size))) throw new Error(`Stream ended inside the "${type}" box.`);
    const start = this.position;
    return { type, start, bytes: this.take(size) };
  }
}

// ---------------------------------------------------------------------------
// Init segment (ftyp + moov) parsing
// ---------------------------------------------------------------------------
function parseTrack(moov, trak) {
  const tkhd = findChild(moov, 'tkhd', trak.start + 8, trak.start + trak.size);
  const mdia = findChild(moov, 'mdia', trak.start + 8, trak.start + trak.size);
  const mdhd = mdia && findChild(moov, 'mdhd', mdia.start + 8, mdia.start + mdia.size);
  const hdlr = mdia && findChild(moov, 'hdlr', mdia.start + 8, mdia.start + mdia.size);
  if (!tkhd || !mdhd) return null;
  const dv = view(moov);
  const tkVersion = moov[tkhd.start + 8];
  const trackId = dv.getUint32(tkhd.start + (tkVersion === 1 ? 28 : 20));
  const mdVersion = moov[mdhd.start + 8];
  const timescale = dv.getUint32(mdhd.start + (mdVersion === 1 ? 28 : 20));
  const handler = hdlr ? readType(moov, hdlr.start + 16) : '';
  return { trak, trackId, timescale, handler };
}

function parseInit(moovBytes) {
  const moov = moovBytes;
  const kids = children(moov, 8);
  const mvhd = kids.find((k) => k.type === 'mvhd');
  if (!mvhd) throw new Error('MP4 stream has no movie header.');
  const dv = view(moov);
  const mvVersion = moov[mvhd.start + 8];
  const movieTimescale = dv.getUint32(mvhd.start + (mvVersion === 1 ? 28 : 20));
  const tracks = kids.filter((k) => k.type === 'trak').map((t) => parseTrack(moov, t)).filter(Boolean);
  const mvex = kids.find((k) => k.type === 'mvex');
  const trexes = mvex
    ? children(moov, mvex.start + 8, mvex.start + mvex.size).filter((c) => c.type === 'trex')
    : [];
  return { moov, mvhd, movieTimescale, tracks, trexes };
}

function pickTrack(init, handler) {
  return init.tracks.find((t) => t.handler === handler) || init.tracks[0] || null;
}

function cloneBox(src, box) {
  return src.slice(box.start, box.start + box.size);
}

/** Copy a trak box, set its track_ID and rescale movie-timescale durations. */
function rewriteTrak(init, track, newId, toTimescale) {
  const trak = cloneBox(init.moov, track.trak);
  const dv = view(trak);
  const scale = (v) => Math.round((v * toTimescale) / (init.movieTimescale || toTimescale));
  const tkhd = findChild(trak, 'tkhd', 8);
  if (tkhd) {
    const v1 = trak[tkhd.start + 8] === 1;
    dv.setUint32(tkhd.start + (v1 ? 28 : 20), newId);
    if (init.movieTimescale !== toTimescale) {
      const durAt = tkhd.start + (v1 ? 36 : 28);
      if (v1) writeUint64(dv, durAt, scale(readUint64(dv, durAt)));
      else dv.setUint32(durAt, Math.min(scale(dv.getUint32(durAt)), 0xffffffff));
    }
  }
  const edts = findChild(trak, 'edts', 8);
  const elst = edts && findChild(trak, 'elst', edts.start + 8, edts.start + edts.size);
  if (elst && init.movieTimescale !== toTimescale) {
    const v1 = trak[elst.start + 8] === 1;
    const count = dv.getUint32(elst.start + 12);
    let at = elst.start + 16;
    for (let i = 0; i < count; i++) {
      if (v1) {
        writeUint64(dv, at, scale(readUint64(dv, at)));
        at += 20;
      } else {
        dv.setUint32(at, Math.min(scale(dv.getUint32(at)), 0xffffffff));
        at += 12;
      }
    }
  }
  return trak;
}

function makeTrex(init, track, newId) {
  const source = init.trexes.find((t) => view(init.moov).getUint32(t.start + 12) === track.trackId) || init.trexes[0];
  if (source) {
    const trex = cloneBox(init.moov, source);
    view(trex).setUint32(12, newId);
    return trex;
  }
  const payload = new Uint8Array(24);
  const dv = view(payload);
  dv.setUint32(4, newId);
  dv.setUint32(8, 1); // default_sample_description_index
  return makeBox('trex', payload);
}

function makeMehd(fragmentDuration) {
  const payload = new Uint8Array(12);
  payload[0] = 1; // version 1 → 64-bit duration
  writeUint64(view(payload), 4, fragmentDuration);
  return makeBox('mehd', payload);
}

function makeFtyp(videoCodecBrand) {
  const brands = ['isom', 'iso6', 'iso2', videoCodecBrand, 'mp41'].filter(Boolean);
  const payload = new Uint8Array(8 + brands.length * 4);
  payload.set(enc.encode('isom'), 0);
  view(payload).setUint32(4, 0x200);
  brands.forEach((b, i) => payload.set(enc.encode(b), 8 + i * 4));
  return makeBox('ftyp', payload);
}

function codecBrandOf(moov) {
  const text = dec.decode(moov);
  if (text.includes('av01')) return 'av01';
  if (text.includes('avc1') || text.includes('avc3')) return 'avc1';
  return null;
}

function buildMergedInit(videoInit, audioInit, durationSec) {
  const videoTrack = pickTrack(videoInit, 'vide');
  const audioTrack = pickTrack(audioInit, 'soun');
  if (!videoTrack || !audioTrack) throw new Error('Could not find the video or audio track in YouTube’s streams.');

  const timescale = videoInit.movieTimescale || 1000;
  const mvhd = cloneBox(videoInit.moov, videoInit.mvhd);
  const dv = view(mvhd);
  const v1 = mvhd[8] === 1;
  const durationUnits = durationSec > 0 ? Math.round(durationSec * timescale) : 0;
  if (durationUnits) {
    const durAt = v1 ? 32 : 24;
    if (v1) writeUint64(dv, durAt, durationUnits);
    else dv.setUint32(durAt, Math.min(durationUnits, 0xffffffff));
  }
  dv.setUint32(mvhd.byteLength - 4, 3); // next_track_ID

  const mvexParts = [];
  if (durationUnits) mvexParts.push(makeMehd(durationUnits));
  mvexParts.push(makeTrex(videoInit, videoTrack, 1), makeTrex(audioInit, audioTrack, 2));

  const moov = makeBox(
    'moov',
    mvhd,
    rewriteTrak(videoInit, videoTrack, 1, timescale),
    rewriteTrak(audioInit, audioTrack, 2, timescale),
    makeBox('mvex', ...mvexParts)
  );
  return {
    init: concat([makeFtyp(codecBrandOf(videoInit.moov)), moov]),
    videoTimescale: videoTrack.timescale,
    audioTimescale: audioTrack.timescale,
  };
}

// ---------------------------------------------------------------------------
// Fragment handling
// ---------------------------------------------------------------------------
const DROPPED_TYPES = new Set(['sidx', 'ssix', 'mfra', 'styp', 'ftyp', 'moov']);

function fragmentTime(moof, timescale) {
  for (const traf of children(moof, 8).filter((c) => c.type === 'traf')) {
    const tfdt = findChild(moof, 'tfdt', traf.start + 8, traf.start + traf.size);
    if (!tfdt) continue;
    const dv = view(moof);
    const v1 = moof[tfdt.start + 8] === 1;
    const t = v1 ? readUint64(dv, tfdt.start + 12) : dv.getUint32(tfdt.start + 12);
    return t / (timescale || 1);
  }
  return null;
}

/** Rewrite a moof in place: sequence number, track ID and absolute base offsets. */
function patchMoof(moof, { sequence, trackId, inStart, outStart }) {
  const dv = view(moof);
  for (const c of children(moof, 8)) {
    if (c.type === 'mfhd') dv.setUint32(c.start + 12, sequence);
    if (c.type !== 'traf') continue;
    const tfhd = findChild(moof, 'tfhd', c.start + 8, c.start + c.size);
    if (!tfhd) continue;
    const flags = dv.getUint32(tfhd.start + 8) & 0xffffff;
    dv.setUint32(tfhd.start + 12, trackId);
    if (flags & 0x1) {
      const at = tfhd.start + 16;
      writeUint64(dv, at, readUint64(dv, at) - inStart + outStart);
    }
  }
}

class FragmentReader {
  constructor(reader, timescale, firstMoof, sizeHint, durationSec) {
    this.reader = reader;
    this.timescale = timescale;
    this.pending = firstMoof;
    this.sizeHint = sizeHint;
    this.durationSec = durationSec;
    this.droppedBytes = 0;
  }

  /** @returns {Promise<{ time: number, boxes: Array<{ type: string, start: number, bytes: Uint8Array }> } | null>} */
  async next() {
    const boxes = [];
    let box = this.pending || (await this.reader.next());
    this.pending = null;
    while (box && DROPPED_TYPES.has(box.type)) {
      this.droppedBytes += box.bytes.byteLength;
      box = await this.reader.next();
    }
    if (!box) return null;
    boxes.push(box);
    if (box.type === 'moof') {
      for (;;) {
        const nextBox = await this.reader.next();
        if (!nextBox) break;
        if (nextBox.type === 'moof') {
          this.pending = nextBox;
          break;
        }
        if (DROPPED_TYPES.has(nextBox.type)) {
          this.droppedBytes += nextBox.bytes.byteLength;
          continue;
        }
        boxes.push(nextBox);
      }
    }
    let time = box.type === 'moof' ? fragmentTime(box.bytes, this.timescale) : null;
    if (time == null) {
      // No tfdt: fall back to how far through the file we are.
      time = this.sizeHint && this.durationSec ? (box.start / this.sizeHint) * this.durationSec : box.start;
    }
    return { time, boxes };
  }
}

async function readPrefix(reader) {
  let ftyp = null;
  let moov = null;
  let prefixBytes = 0;
  for (;;) {
    const box = await reader.next();
    if (!box) throw new Error('YouTube stream ended before any media data.');
    if (box.type === 'moof') return { ftyp, moov, prefixBytes, firstMoof: box };
    if (box.type === 'mdat' && !moov) throw new Error('Unexpected media layout (mdat before moov).');
    if (box.type === 'mdat') throw Object.assign(new Error('Stream is not fragmented.'), { notFragmented: true });
    if (box.type === 'ftyp') ftyp = box.bytes;
    if (box.type === 'moov') moov = box.bytes;
    prefixBytes += box.bytes.byteLength;
  }
}

/**
 * Merge a video-only and an audio-only fragmented MP4 into one fragmented MP4,
 * yielding output bytes strictly in order.
 *
 * When `declaredSize` is given (the Content-Length promised to the browser),
 * output is padded with `free` boxes so exactly that many bytes are produced.
 * Pass videoSize + audioSize: the merged init segment is always smaller than
 * the two original init segments combined, so the padding is never negative.
 *
 * @param {{ video: ChunkSource, audio: ChunkSource, videoSize?: number, audioSize?: number,
 *           durationSec?: number, declaredSize?: number, onOutput?: (bytes: number) => void }} opts
 */
export async function* mergeFragmentedMp4({ video, audio, videoSize = 0, audioSize = 0, durationSec = 0, declaredSize = 0 }) {
  const videoReader = new BoxReader(video);
  const audioReader = new BoxReader(audio);
  const [vPrefix, aPrefix] = await Promise.all([readPrefix(videoReader), readPrefix(audioReader)]);
  if (!vPrefix.moov || !aPrefix.moov) throw new Error('YouTube stream is missing its MP4 header.');

  const videoInit = parseInit(vPrefix.moov);
  const audioInit = parseInit(aPrefix.moov);
  const merged = buildMergedInit(videoInit, audioInit, durationSec);

  let emitted = 0;
  let init = merged.init;
  if (declaredSize) {
    const budget = vPrefix.prefixBytes + aPrefix.prefixBytes;
    const gap = budget - init.byteLength;
    if (gap >= 8) init = concat([init, freeBox(gap)]);
    else if (gap !== 0) throw new Error('Could not size the merged MP4 header.');
  }
  emitted += init.byteLength;
  yield init;

  const v = new FragmentReader(videoReader, merged.videoTimescale, vPrefix.firstMoof, videoSize, durationSec);
  const a = new FragmentReader(audioReader, merged.audioTimescale, aPrefix.firstMoof, audioSize, durationSec);
  let vHead = await v.next();
  let aHead = await a.next();
  let sequence = 1;

  while (vHead || aHead) {
    const useVideo = vHead && (!aHead || vHead.time <= aHead.time);
    const frag = useVideo ? vHead : aHead;
    const trackId = useVideo ? 1 : 2;
    const fragParts = [];
    for (const box of frag.boxes) {
      if (box.type === 'moof') {
        patchMoof(box.bytes, { sequence: sequence++, trackId, inStart: box.start, outStart: emitted + byteLength(fragParts) });
      }
      fragParts.push(box.bytes);
    }
    const out = fragParts.length === 1 ? fragParts[0] : concat(fragParts);
    emitted += out.byteLength;
    yield out;
    if (useVideo) vHead = await v.next();
    else aHead = await a.next();
  }

  if (declaredSize) {
    const tail = declaredSize - emitted;
    if (tail < 0) throw new Error('Merged file came out larger than expected.');
    if (tail > 0 && tail < 8) throw new Error('Could not pad the merged MP4.');
    if (tail > 0) {
      // A free box's size field is 32-bit; split very large gaps.
      let left = tail;
      while (left > 0) {
        const size = left > 0x7fffffff ? 0x7fffffff : left;
        const rest = left - size;
        const chunk = rest > 0 && rest < 8 ? size - 8 : size;
        yield freeBox(chunk);
        left -= chunk;
      }
    }
  }
}

function byteLength(parts) {
  return parts.reduce((n, p) => n + p.byteLength, 0);
}
