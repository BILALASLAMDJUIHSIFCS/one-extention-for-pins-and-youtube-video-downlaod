// PinVault — lossless audio + video merger.
// Copies the already-encoded YouTube video track and audio track into a single
// MP4 container without re-encoding (powered by Mediabunny, MPL-2.0).

import {
  Input,
  Output,
  BlobSource,
  ALL_FORMATS,
  Mp4OutputFormat,
  StreamTarget,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  EncodedAudioPacketSource,
} from './lib/mediabunny.min.mjs';

export { BlobSource, StreamTarget };

async function copyTrack(track, packetSource, { signal, onPacket }) {
  const decoderConfig = await track.getDecoderConfig();
  const sink = new EncodedPacketSink(track);
  let first = true;

  for await (const packet of sink.packets()) {
    if (signal?.aborted) throw new DOMException('Download cancelled', 'AbortError');
    if (first) {
      await packetSource.add(packet, { decoderConfig });
      first = false;
    } else {
      await packetSource.add(packet);
    }
    onPacket?.(packet.timestamp + packet.duration);
  }
}

/**
 * Merge a video-only file and an audio-only file into one MP4.
 * @param {object} opts
 * @param {import('./lib/mediabunny.min.mjs').Source} opts.videoSource
 * @param {import('./lib/mediabunny.min.mjs').Source | null} opts.audioSource
 * @param {import('./lib/mediabunny.min.mjs').Target} opts.target
 * @param {(ratio: number) => void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 */
export async function mergeToMp4({ videoSource, audioSource, target, onProgress, signal }) {
  const videoInput = videoSource ? new Input({ source: videoSource, formats: ALL_FORMATS }) : null;
  const audioInput = audioSource ? new Input({ source: audioSource, formats: ALL_FORMATS }) : null;

  const videoTrack = videoInput ? await videoInput.getPrimaryVideoTrack() : null;
  const audioTrack = audioInput ? await audioInput.getPrimaryAudioTrack() : null;

  if (videoInput && !videoTrack) throw new Error('The downloaded video stream has no video track.');
  if (audioInput && !audioTrack) throw new Error('The downloaded audio stream has no audio track.');

  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: false }),
    target,
  });

  let videoPacketSource = null;
  let audioPacketSource = null;

  if (videoTrack) {
    if (!videoTrack.codec) throw new Error('Unsupported video codec in the downloaded stream.');
    videoPacketSource = new EncodedVideoPacketSource(videoTrack.codec);
    output.addVideoTrack(videoPacketSource, { rotation: videoTrack.rotation ?? 0 });
  }
  if (audioTrack) {
    if (!audioTrack.codec) throw new Error('Unsupported audio codec in the downloaded stream.');
    audioPacketSource = new EncodedAudioPacketSource(audioTrack.codec);
    output.addAudioTrack(audioPacketSource);
  }

  await output.start();

  const videoDuration = videoInput ? await videoInput.computeDuration() : 0;
  const audioDuration = audioInput ? await audioInput.computeDuration() : 0;
  const totalDuration = Math.max(videoDuration, audioDuration, 0.001);
  let videoDone = 0;
  let audioDone = 0;
  const report = () => {
    const parts = (videoTrack ? 1 : 0) + (audioTrack ? 1 : 0);
    const sum = (videoTrack ? Math.min(videoDone / totalDuration, 1) : 0) +
      (audioTrack ? Math.min(audioDone / totalDuration, 1) : 0);
    onProgress?.(parts ? sum / parts : 1);
  };

  try {
    // Tracks are interleaved by the muxer, so both copies must run concurrently.
    await Promise.all([
      videoTrack && copyTrack(videoTrack, videoPacketSource, {
        signal,
        onPacket: (t) => { videoDone = t; report(); },
      }).then(() => videoPacketSource.close()),
      audioTrack && copyTrack(audioTrack, audioPacketSource, {
        signal,
        onPacket: (t) => { audioDone = t; report(); },
      }).then(() => audioPacketSource.close()),
    ]);
    await output.finalize();
  } catch (err) {
    await output.cancel().catch(() => {});
    throw err;
  } finally {
    videoInput?.dispose?.();
    audioInput?.dispose?.();
  }

  onProgress?.(1);
  return {
    videoCodec: videoTrack?.codec ?? null,
    audioCodec: audioTrack?.codec ?? null,
    duration: totalDuration,
  };
}
