// Plays the services' endless fragmented MP4 streams in a <video>.
// Chrome, Edge and Firefox take them directly as video.src. Safari on iPhone and iPad (and every iOS browser,
// they all use WebKit) only plays files it can fetch in byte ranges, which a live or freshly converted stream
// cannot offer. There the stream is fetched here and fed in through (Managed)MediaSource instead.
// Add ?mse to the page address to try that path in another browser.

const ua = navigator.userAgent;
const appleWebKit = /iPhone|iPad|iPod/.test(ua)
  || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)                       // iPad asking for desktop pages
  || (navigator.vendor === 'Apple Computer, Inc.' && !/CriOS|FxiOS|Chrome|Chromium|Firefox/.test(ua));
const forced = new URLSearchParams(location.search).has('mse');
const MediaSourceType = window.ManagedMediaSource || window.MediaSource;
export const usesMediaSource = !!MediaSourceType && (appleWebKit || forced);

const KEEP_BEHIND = 30;   // s of played video kept for jumping back
const streams = new WeakMap();

export function setStream(video, url, {live = false} = {}) {
  clearStream(video, {reload: false});
  if (!usesMediaSource) { video.src = url; return; }

  const source = new MediaSourceType();
  const controller = new AbortController();
  const entry = {controller, source, buffer: null, queue: [], finished: false};
  streams.set(video, entry);
  video.disableRemotePlayback = true;          // required for ManagedMediaSource without an AirPlay fallback
  video.src = URL.createObjectURL(source);

  const failed = () => {
    if (streams.get(video) !== entry || controller.signal.aborted) return;
    controller.abort();
    video.dispatchEvent(new Event('error'));
  };

  const pump = () => {
    const buffer = entry.buffer;
    if (!buffer || buffer.updating || streams.get(video) !== entry || source.readyState !== 'open') return;
    // drop what has long been played, so the buffer never fills up
    if (buffer.buffered.length && video.currentTime - buffer.buffered.start(0) > KEEP_BEHIND * 2) {
      buffer.remove(0, video.currentTime - KEEP_BEHIND);
      return;
    }
    if (entry.queue.length) {
      const chunks = entry.queue.splice(0);
      const data = chunks.length === 1 ? chunks[0] : concat(chunks);
      try { buffer.appendBuffer(data); }
      catch (error) {
        if (error.name !== 'QuotaExceededError') { failed(); return; }
        entry.queue.unshift(data);             // full: free older data first, then try again
        if (video.currentTime > 5) buffer.remove(0, video.currentTime - 5);
      }
      return;
    }
    if (entry.finished) { try { source.endOfStream(); } catch { /* already ended */ } }
  };

  source.addEventListener('sourceopen', async () => {
    URL.revokeObjectURL(video.src);
    let response;
    try { response = await fetch(url, {signal: controller.signal, cache: 'no-store'}); }
    catch { failed(); return; }
    if (!response.ok || !response.body) { failed(); return; }
    const reader = response.body.getReader();
    let head = [];
    try {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        if (streams.get(video) !== entry) return;
        if (!entry.buffer) {
          // the codec is only known once the start of the file (moov) is here
          head.push(value);
          const start = concat(head);
          const codec = codecOf(start);
          if (!codec) { if (start.length > 2_000_000) { failed(); return; } continue; }
          entry.buffer = source.addSourceBuffer(`video/mp4; codecs="${codec}"`);
          entry.buffer.addEventListener('updateend', () => {
            // live streams keep the camera's timestamps: start where the data is
            const ranges = entry.buffer?.buffered;
            if (ranges?.length) {
              if (video.currentTime < ranges.start(0)) video.currentTime = ranges.start(0);
              // live: stay close to now instead of drifting behind
              if (live && ranges.end(ranges.length - 1) - video.currentTime > 4) video.currentTime = ranges.end(ranges.length - 1) - 1;
            }
            video.dispatchEvent(new Event('progress'));
            pump();
          });
          entry.queue.push(start);
          head = null;
        } else entry.queue.push(value);
        pump();
      }
      entry.finished = true;
      pump();
    } catch (error) {
      if (error.name !== 'AbortError') failed();
    }
  }, {once: true});
}

export function clearStream(video, {reload = true} = {}) {
  const entry = streams.get(video);
  if (entry) { streams.delete(video); entry.controller.abort(); }
  if (reload) { video.pause(); video.removeAttribute('src'); video.load(); }
}

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

// RFC 6381 codec string from the avcC box of the init segment, e.g. avc1.64001f
function codecOf(data) {
  const at = indexOf(data, [0x61, 0x76, 0x63, 0x43]);                 // 'avcC'
  if (at < 0 || at + 8 > data.length) return '';
  const hex = byte => byte.toString(16).padStart(2, '0');
  // the box must be complete, otherwise the moov is not either
  if (indexOf(data, [0x6d, 0x6f, 0x6f, 0x66]) < 0 && indexOf(data, [0x6d, 0x76, 0x65, 0x78]) < 0) return '';
  return `avc1.${hex(data[at + 5])}${hex(data[at + 6])}${hex(data[at + 7])}`;
}
function indexOf(data, pattern) {
  outer: for (let i = 0; i <= data.length - pattern.length; i++) {
    for (let j = 0; j < pattern.length; j++) if (data[i + j] !== pattern[j]) continue outer;
    return i;
  }
  return -1;
}
