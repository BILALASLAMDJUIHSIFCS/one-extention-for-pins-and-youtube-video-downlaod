// PinVault — ranged googlevideo downloader with client failover.
//
// Reads one YouTube stream as an ordered sequence of chunks using the `range=`
// query parameter (yt-dlp's anti-throttling approach), keeping a couple of
// requests in flight for speed.
//
// The important part is what happens on HTTP 403/410: a URL from one player
// client can start working and then get refused partway through the file
// (missing PO token, expired signature, IP binding). Every client serves
// byte-identical files for the same itag, so instead of failing we ask for a
// fresh URL from the next client and resume at the exact same byte offset.

const REFUSED = new Set([401, 403, 410]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function abortError() {
  return new DOMException('Download cancelled', 'AbortError');
}

export class RangeSource {
  /**
   * @param {object} opts
   * @param {number} opts.size                 Exact stream size in bytes (0 if unknown).
   * @param {() => Promise<string>} opts.getUrl     Initial URL.
   * @param {(status: number) => Promise<string>} opts.refresh  URL from another client; throws when none left.
   * @param {AbortSignal} [opts.signal]
   * @param {(bytes: number) => void} [opts.onBytes]
   * @param {number} [opts.firstChunk]  Small first request so playback data arrives fast.
   * @param {number} [opts.chunkSize]
   * @param {number} [opts.parallel]
   * @param {number} [opts.maxSwitches]
   */
  constructor({ size, getUrl, refresh, signal, onBytes, firstChunk = 1 << 20, chunkSize = 8 << 20, parallel = 2, maxSwitches = 8 }) {
    this.size = Number(size) || 0;
    this.getUrl = getUrl;
    this.refresh = refresh;
    this.signal = signal;
    this.onBytes = onBytes || (() => {});
    this.chunkSize = chunkSize;
    this.parallel = this.size ? parallel : 1;
    this.maxSwitches = maxSwitches;
    this.switches = 0;
    this.generation = 0;
    this.urlPromise = null;
    this.inflight = [];
    this.nextStart = 0;
    this.firstChunk = firstChunk;
    this.done = false;
  }

  currentUrl() {
    if (!this.urlPromise) this.urlPromise = Promise.resolve().then(this.getUrl);
    return this.urlPromise;
  }

  async switchUrl(generation, status) {
    if (generation === this.generation) {
      this.generation++;
      if (++this.switches > this.maxSwitches) {
        throw Object.assign(new Error(`YouTube refused the stream (HTTP ${status}) on every player client.`), { status });
      }
      this.urlPromise = Promise.resolve().then(() => this.refresh(status));
      // A failed refresh must not poison later attempts with a rejected promise.
      this.urlPromise.catch(() => {});
    }
    await this.urlPromise;
  }

  planNext() {
    if (this.done) return null;
    const start = this.nextStart;
    const length = start === 0 ? this.firstChunk : this.chunkSize;
    if (this.size) {
      if (start >= this.size) return null;
      const end = Math.min(start + length, this.size) - 1;
      this.nextStart = end + 1;
      return [start, end];
    }
    this.nextStart = start + length;
    return [start, start + length - 1];
  }

  fill() {
    while (this.inflight.length < this.parallel) {
      const range = this.planNext();
      if (!range) break;
      const promise = this.fetchRange(range[0], range[1]);
      promise.catch(() => {});
      this.inflight.push({ range, promise });
    }
  }

  /** @returns {Promise<Uint8Array | null>} next chunk in order, or null at the end. */
  async read() {
    if (this.signal?.aborted) throw abortError();
    this.fill();
    const next = this.inflight.shift();
    if (!next) return null;
    const data = await next.promise;
    if (!this.size) {
      const requested = next.range[1] - next.range[0] + 1;
      if (data.byteLength < requested) this.done = true;
    }
    this.fill();
    return data;
  }

  async fetchRange(start, end) {
    let networkFailures = 0;
    for (;;) {
      if (this.signal?.aborted) throw abortError();
      const generation = this.generation;
      const url = await this.currentUrl();
      let res;
      try {
        res = await fetch(`${url}&range=${start}-${end}`, { credentials: 'omit', cache: 'no-store', signal: this.signal });
      } catch (err) {
        if (this.signal?.aborted || err?.name === 'AbortError') throw abortError();
        if (++networkFailures > 5) throw new Error('Network error while downloading from YouTube.');
        await sleep(600 * networkFailures);
        continue;
      }

      if (REFUSED.has(res.status)) {
        res.body?.cancel().catch(() => {});
        await this.switchUrl(generation, res.status);
        continue;
      }
      if (res.status === 416 && !this.size) return new Uint8Array(0);
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        if (res.status >= 500 || res.status === 429) {
          if (++networkFailures > 5) throw new Error(`YouTube server error (HTTP ${res.status}).`);
          await sleep(800 * networkFailures);
          continue;
        }
        throw Object.assign(new Error(`YouTube refused the stream (HTTP ${res.status}).`), { status: res.status });
      }

      let data;
      try {
        data = new Uint8Array(await res.arrayBuffer());
      } catch (err) {
        if (this.signal?.aborted || err?.name === 'AbortError') throw abortError();
        if (++networkFailures > 5) throw new Error('Connection dropped while downloading from YouTube.');
        await sleep(600 * networkFailures);
        continue;
      }
      if (this.size && data.byteLength !== end - start + 1) {
        if (++networkFailures > 5) throw new Error('YouTube sent an incomplete piece of the stream.');
        await sleep(400 * networkFailures);
        continue;
      }
      this.onBytes(data.byteLength);
      return data;
    }
  }

  cancel() {
    this.done = true;
    this.inflight.length = 0;
  }
}

/** Convenience: drain a source as an async iterator. */
export async function* chunksOf(source) {
  for (;;) {
    const chunk = await source.read();
    if (!chunk) return;
    if (chunk.byteLength) yield chunk;
  }
}
