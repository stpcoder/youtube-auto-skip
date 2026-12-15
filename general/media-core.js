// Shared, dependency-free HLS helpers for the media download page.
// This file is plain browser JavaScript and is also loaded by Node tests.
(() => {
  'use strict';

  const MAX_URL = 8192;
  const nonEmptyString = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_URL;
  const absolute = (value, base) => {
    if (!nonEmptyString(value)) return null;
    try {
      const url = new URL(value, base);
      return /^https?:$/.test(url.protocol) ? url.href : null;
    } catch {
      return null;
    }
  };

  function attributes(text) {
    const result = {};
    // Attribute values may contain commas inside quoted strings.
    const pattern = /([A-Z0-9-]+)=("(?:[^"\\]|\\.)*"|[^,]*)/gi;
    for (const match of String(text).matchAll(pattern)) {
      let value = match[2].trim();
      if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
      result[match[1].toUpperCase()] = value;
    }
    return result;
  }

  function byteRange(value) {
    const match = /^(\d+)(?:@(\d+))?$/.exec(String(value || '').trim());
    if (!match) return null;
    const length = Number(match[1]);
    if (!Number.isSafeInteger(length) || length < 1) return null;
    return { length, offset: match[2] === undefined ? null : Number(match[2]) };
  }

  function parsePlaylist(text, baseUrl) {
    if (typeof text !== 'string') throw Error('playlist: not text');
    const source = text.replace(/^\uFEFF/, '');
    const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!/^#EXTM3U(?:\s|$)/.test(lines[0] || '')) throw Error('playlist: missing #EXTM3U');
    const variants = [];
    const renditions = [];
    const segments = [];
    let pendingVariant = null;
    let pendingSegment = null;
    let currentKey = null;
    let currentMap = null;
    let mediaSequence = 0;
    let targetDuration = 0;
    let endList = false;
    let discontinuity = false;
    let encrypted = false;
    let duration = 0;
    let lastRange = { url: '', end: 0 };
    let gap = false;
    let skipped = 0;

    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        pendingVariant = attributes(line.slice('#EXT-X-STREAM-INF:'.length));
        continue;
      }
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const item = attributes(line.slice('#EXT-X-MEDIA:'.length));
        renditions.push({
          type: String(item.TYPE || '').toUpperCase(),
          groupId: item['GROUP-ID'] || '',
          name: item.NAME || '',
          language: item.LANGUAGE || '',
          isDefault: /^YES$/i.test(item.DEFAULT || ''),
          url: item.URI ? absolute(item.URI, baseUrl) : null,
        });
        continue;
      }
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = Math.max(0, Number.parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0);
        continue;
      }
      if (line.startsWith('#EXT-X-TARGETDURATION:')) {
        targetDuration = Number(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0;
        continue;
      }
      if (line.startsWith('#EXT-X-ENDLIST')) {
        endList = true;
        continue;
      }
      if (line === '#EXT-X-GAP') {
        // A gap has no media data; the URI must not be requested.
        gap = true;
        continue;
      }
      if (line.startsWith('#EXT-X-DISCONTINUITY')) {
        discontinuity = true;
        continue;
      }
      if (line.startsWith('#EXTINF:')) {
        const value = Number(line.slice('#EXTINF:'.length).split(',')[0]) || 0;
        if (pendingSegment) pendingSegment.duration = value;
        else pendingSegment = { duration: value };
        continue;
      }
      if (line.startsWith('#EXT-X-BYTERANGE:')) {
        pendingSegment ??= { duration: 0 };
        pendingSegment.byteRange = byteRange(line.slice('#EXT-X-BYTERANGE:'.length));
        continue;
      }
      if (line.startsWith('#EXT-X-KEY:')) {
        const key = attributes(line.slice('#EXT-X-KEY:'.length));
        if (!key.METHOD || key.METHOD === 'NONE') currentKey = null;
        else {
          currentKey = {
            method: key.METHOD,
            url: absolute(key.URI, baseUrl),
            iv: key.IV || null,
            keyFormat: key.KEYFORMAT || 'identity',
          };
          encrypted = true;
        }
        continue;
      }
      if (line.startsWith('#EXT-X-MAP:')) {
        const map = attributes(line.slice('#EXT-X-MAP:'.length));
        currentMap = map.URI ? {
          url: absolute(map.URI, baseUrl),
          byteRange: map.BYTERANGE ? byteRange(map.BYTERANGE) : null,
        } : null;
        continue;
      }
      if (line.startsWith('#')) continue;

      if (pendingVariant) {
        const url = absolute(line, baseUrl);
        if (url) variants.push({
          url,
          bandwidth: Number(pendingVariant.BANDWIDTH) || 0,
          averageBandwidth: Number(pendingVariant['AVERAGE-BANDWIDTH']) || 0,
          resolution: pendingVariant.RESOLUTION || '',
          codecs: pendingVariant.CODECS || '',
          audio: pendingVariant.AUDIO || '',
        });
        pendingVariant = null;
        continue;
      }

      const segment = pendingSegment || { duration: 0 };
      const url = absolute(line, baseUrl);
      let range = url ? segment.byteRange || null : null;
      if (range) {
        // HLS allows the offset to be omitted for the next chunk of the
        // same resource. Resolve it before the request layer sees it.
        const offset = range.offset === null
          ? (lastRange.url === url ? lastRange.end : 0)
          : range.offset;
        range = { length: range.length, offset };
        lastRange = { url, end: offset + range.length };
      }
      if (url && gap) {
        // A gap still occupies a media sequence number (used for AES IVs).
        skipped++;
      } else if (url) {
        segments.push({
          url,
          duration: segment.duration,
          byteRange: range,
          key: currentKey ? { ...currentKey } : null,
          map: currentMap ? { ...currentMap } : null,
          discontinuity,
          sequence: mediaSequence + segments.length + skipped,
        });
        duration += segment.duration;
        discontinuity = false;
      }
      pendingSegment = null;
      gap = false;
    }

    const master = variants.length > 0 && segments.length === 0;
    return {
      master,
      variants,
      renditions,
      segments,
      duration,
      targetDuration,
      endList,
      encrypted,
      mediaSequence,
    };
  }

  // Some players append a per-play token that is absent from the playlist. Reuse
  // only parameters that the playlist did not already provide.
  function mergeExtraQuery(url, templateUrl) {
    if (!nonEmptyString(templateUrl)) return url;
    try {
      const target = new URL(url);
      const template = new URL(templateUrl);
      if (target.host !== template.host) return url;
      for (const [key, value] of template.searchParams) {
        if (!target.searchParams.has(key)) target.searchParams.append(key, value);
      }
      return target.href;
    } catch {
      return url;
    }
  }

  function parseExpiry(url) {
    try {
      const value = new URL(url).searchParams.get('expires');
      const seconds = Number(value);
      return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
    } catch {
      return 0;
    }
  }

  function filename(title, extension) {
    const cleanExtension = String(extension || 'mp4').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'mp4';
    const text = String(title || '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '')
      .slice(0, 120);
    // Windows refuses device names as file names even with an extension.
    const safe = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(text) ? `${text}_` : text;
    return `${safe || 'video'}.${cleanExtension}`;
  }

  const isBytes = bytes => bytes instanceof Uint8Array ||
    (bytes && typeof bytes === 'object' && bytes.constructor?.name === 'Uint8Array' && typeof bytes.length === 'number');

  // Returns the offset of the first MPEG-TS sync packet, or -1. Some hosts put
  // a fake image/header in front of each segment so it is cached as a picture;
  // players skip to the first run of sync bytes, so the downloader does too.
  function tsStart(bytes, maxScan = 65536) {
    if (!isBytes(bytes) || bytes.length < 188) return -1;
    const limit = Math.min(bytes.length - 188, maxScan);
    for (let start = 0; start <= limit; start++) {
      if (bytes[start] !== 0x47) continue;
      // Require several consecutive sync bytes (or all packets of a tiny
      // segment) so a stray 0x47 inside a disguising header is not accepted.
      const available = Math.floor((bytes.length - start) / 188);
      const needed = Math.min(5, available);
      let packets = 0;
      while (packets < needed && bytes[start + packets * 188] === 0x47) packets++;
      if (packets === needed) return start;
    }
    return -1;
  }

  function isMpegTs(bytes) {
    if (!isBytes(bytes) || bytes.length < 188 * 2) return false;
    return tsStart(bytes, 0) === 0;
  }

  // Strips a disguising prefix and a trailing partial packet. Returns null when
  // the payload does not contain MPEG-TS at all (for example an HTML error).
  function normalizeTs(bytes) {
    const start = tsStart(bytes);
    if (start < 0) return null;
    const usable = Math.floor((bytes.length - start) / 188) * 188;
    if (usable < 188) return null;
    return start === 0 && usable === bytes.length ? bytes : bytes.subarray(start, start + usable);
  }

  const BOXES = new Set(['ftyp', 'styp', 'moov', 'moof', 'mdat', 'sidx', 'emsg', 'prft', 'free', 'skip', 'uuid']);
  function boxType(bytes, offset) {
    return String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
  }
  // True when the payload starts with a plausible ISO-BMFF box.
  function isMp4Box(bytes) {
    if (!isBytes(bytes) || bytes.length < 8) return false;
    const size = ((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3];
    return BOXES.has(boxType(bytes, 0)) && (size === 0 || size === 1 || size >= 8);
  }

  // Detects the common failure where a server answers 200 with a web page.
  function looksLikeText(bytes) {
    if (!isBytes(bytes) || !bytes.length) return true;
    let index = 0;
    while (index < bytes.length && index < 64 && (bytes[index] === 0x20 || bytes[index] === 0x09 ||
      bytes[index] === 0x0a || bytes[index] === 0x0d || bytes[index] === 0xef || bytes[index] === 0xbb || bytes[index] === 0xbf)) index++;
    const first = bytes[index];
    return first === 0x3c || first === 0x7b || first === 0x5b; // <, {, [
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${Math.round(value)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let amount = value / 1024;
    let unit = 0;
    while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit++; }
    return `${amount >= 100 ? Math.round(amount) : amount.toFixed(1)} ${units[unit]}`;
  }

  function formatDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const rest = total % 60;
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
      : `${minutes}:${String(rest).padStart(2, '0')}`;
  }

  // Returns exactly range.length bytes of the requested range, or a shorter
  // array when the response does not contain all of it. Handles servers that
  // honor Range (206, body starts at Content-Range's first byte) and servers
  // that ignore it (200, full resource).
  function sliceByteRange(bytes, range, contentRange) {
    if (!range) return bytes;
    const match = /bytes\s+(\d+)-(\d+)?/i.exec(contentRange || '');
    const wanted = Number.isInteger(range.offset) ? range.offset : (match ? Number(match[1]) : 0);
    let bodyStart;
    if (match) bodyStart = Number(match[1]);
    else if (bytes.length === range.length) bodyStart = wanted; // 206 with a hidden header.
    else bodyStart = 0; // The whole resource.
    const from = wanted - bodyStart;
    if (from < 0 || from >= bytes.length) return bytes.subarray(0, 0);
    if (from === 0 && bytes.length === range.length) return bytes;
    return bytes.subarray(from, Math.min(bytes.length, from + range.length));
  }

  function rangeHeader(range) {
    if (!range) return '';
    const offset = Number.isInteger(range.offset) ? range.offset : 0;
    return `bytes=${offset}-${offset + range.length - 1}`;
  }

  // Chooses the variant in a refreshed master playlist that corresponds to the
  // one the user picked: same resolution and closest bandwidth.
  function matchVariant(variants, selected) {
    if (!Array.isArray(variants) || !variants.length) return null;
    const sorted = [...variants].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    if (!selected) return sorted[0];
    const path = url => { try { return new URL(url).pathname; } catch { return ''; } };
    const samePath = sorted.find(item => path(item.url) && path(item.url) === path(selected.url));
    if (samePath) return samePath;
    const pool = selected.resolution ? sorted.filter(item => item.resolution === selected.resolution) : [];
    const candidates = pool.length ? pool : sorted;
    const target = selected.bandwidth || selected.averageBandwidth || 0;
    return candidates.reduce((best, item) =>
      Math.abs((item.bandwidth || 0) - target) < Math.abs((best.bandwidth || 0) - target) ? item : best, candidates[0]);
  }

  // Maps the not-yet-written tail of the old segment list onto a refreshed
  // playlist. Returns the replacement tail, or null when the two playlists do
  // not describe the same media (another video, a different rendition).
  function alignSegments(oldSegments, start, fresh) {
    if (!Array.isArray(oldSegments) || !Array.isArray(fresh) || !fresh.length) return null;
    if (start >= oldSegments.length) return fresh.slice(oldSegments.length);
    const anchor = oldSegments[start];
    const durationOf = list => list.reduce((sum, item) => sum + (Number(item.duration) || 0), 0);
    const oldTotal = durationOf(oldSegments);
    const newTotal = durationOf(fresh);
    if (oldTotal > 0 && newTotal > 0 && Math.abs(oldTotal - newTotal) > Math.max(2, oldTotal * 0.02)) return null;
    let index = fresh.findIndex(item => item.sequence === anchor.sequence);
    if (index < 0 || (fresh.length === oldSegments.length && index !== start)) {
      // Sequence numbers can restart when a playlist is re-signed; fall back
      // to the position only when the playlist shape is identical.
      if (fresh.length !== oldSegments.length) return null;
      index = start;
    }
    const check = Math.min(3, fresh.length - index, oldSegments.length - start);
    for (let offset = 0; offset < check; offset++) {
      const a = oldSegments[start + offset];
      const b = fresh[index + offset];
      if (Math.abs((Number(a.duration) || 0) - (Number(b.duration) || 0)) > 0.05) return null;
    }
    return fresh.slice(index);
  }

  globalThis.YASMediaCore = Object.freeze({
    parsePlaylist,
    attributes,
    byteRange,
    mergeExtraQuery,
    parseExpiry,
    filename,
    isMpegTs,
    tsStart,
    normalizeTs,
    isMp4Box,
    looksLikeText,
    rangeHeader,
    matchVariant,
    alignSegments,
    formatBytes,
    formatDuration,
    sliceByteRange,
  });
})();
