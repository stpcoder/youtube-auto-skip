// Detects HLS media requested by the page and offers a local download action.
// Runs in the isolated content-script world, so it can use chrome.runtime but
// never touches the page's JavaScript objects.
(() => {
  'use strict';

  // The general content bundle is also evaluated by DOM-less fixture tests.
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function' ||
      typeof addEventListener !== 'function' || typeof MutationObserver !== 'function') return;

  const KEY = Symbol.for('yas.media.detector');
  if (globalThis[KEY]) return;
  globalThis[KEY] = true;

  const isTop = (() => { try { return window.top === window; } catch { return false; } })();
  const mediaById = new Map();
  const reportTimers = new Map();
  const pendingSegments = [];
  let apiUrl = '';
  let tabMedia = [];
  let button = null;
  let buttonLabel = null;
  let wrapElement = null;
  let toastTimer = 0;
  let scanScheduled = false;
  let lastHref = location.href;
  let lastTitle = '';

  const text = (key, substitutions = []) => {
    try { return chrome.i18n.getMessage(key, substitutions.map(String)) || key; }
    catch { return key; }
  };
  const notify = () => {
    if (!isTop) return;
    updateButton();
  };
  const send = message => {
    try {
      const result = chrome.runtime.sendMessage(message);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch { /* The extension context can disappear during updates. */ }
  };
  const requestState = () => {
    try {
      chrome.runtime.sendMessage({ type: 'YAS_MEDIA_STATE_REQUEST' }, response => {
        if (response?.media) setTabMedia(response.media);
      });
    } catch { /* The extension is reloading. */ }
  };

  function pageTitle() {
    if (lastTitle) return lastTitle;
    const og = document.querySelector('meta[property="og:title"]')?.content;
    const twitter = document.querySelector('meta[name="twitter:title"]')?.content;
    const heading = document.querySelector('h1')?.textContent;
    const title = (og || twitter || document.title || heading || location.hostname)
      .replace(/\s+/g, ' ').trim().slice(0, 200);
    if (title && title !== location.hostname) lastTitle = title;
    return title || location.hostname;
  }

  function pageDuration() {
    for (const video of document.querySelectorAll('video')) {
      if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
    }
    const timeline = document.querySelector('[data-duration]');
    const value = Number(timeline?.dataset?.duration);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  function mediaId(url) {
    try {
      const parsed = new URL(url);
      return `${parsed.origin}${parsed.pathname}`.slice(0, 400);
    } catch {
      return '';
    }
  }

  function queueReport(id) {
    if (reportTimers.has(id)) return;
    reportTimers.set(id, setTimeout(() => {
      reportTimers.delete(id);
      const media = mediaById.get(id);
      if (!media) return;
      send({ type: 'YAS_MEDIA_REPORT', media: publicMedia(media) });
    }, 250));
  }

  function publicMedia(media) {
    return {
      id: media.id,
      playlistUrl: media.playlistUrl,
      segmentTemplate: media.segmentTemplate || '',
      apiUrl: media.apiUrl || '',
      title: media.title || pageTitle(),
      duration: Number(media.duration) || pageDuration() || 0,
      pageUrl: media.pageUrl || location.href,
      frameUrl: media.frameUrl || location.href,
      host: media.host || location.hostname,
      detectedAt: media.detectedAt,
      updatedAt: Date.now(),
    };
  }

  function recordPlaylist(url) {
    const id = mediaId(url.href);
    if (!id) return;
    const now = Date.now();
    let media = mediaById.get(id);
    if (!media) {
      media = {
        id,
        playlistUrl: url.href,
        segmentTemplate: '',
        apiUrl,
        title: pageTitle(),
        duration: pageDuration(),
        pageUrl: location.href,
        frameUrl: location.href,
        host: url.hostname,
        detectedAt: now,
      };
      mediaById.set(id, media);
    } else {
      media.playlistUrl = url.href;
      media.updatedAt = now;
      if (!media.apiUrl && apiUrl) media.apiUrl = apiUrl;
      if (!media.duration) media.duration = pageDuration();
      if (!media.title && pageTitle()) media.title = pageTitle();
    }
    queueReport(id);
    flushPendingSegments();
  }

  function recordSegment(url) {
    let best = null;
    let bestLength = -1;
    for (const media of mediaById.values()) {
      try {
        const playlist = new URL(media.playlistUrl);
        if (playlist.host !== url.host) continue;
        const directory = playlist.pathname.slice(0, playlist.pathname.lastIndexOf('/') + 1);
        if (directory && !url.pathname.startsWith(directory)) continue;
        if (directory.length > bestLength) { best = media; bestLength = directory.length; }
      } catch { /* Ignore a malformed captured URL. */ }
    }
    if (!best) {
      // Resource Timing can deliver a segment before its playlist. Keep a
      // bounded tail so it can still provide the page-added query token.
      if (!pendingSegments.some(item => item.href === url.href)) pendingSegments.push(url);
      if (pendingSegments.length > 24) pendingSegments.shift();
      return;
    }
    const now = Date.now();
    // Segments change every few seconds; the only value taken from a segment
    // URL is the page-added query token, so refresh it at a low rate.
    if (!best.segmentTemplate || now - (best.templateAt || 0) > 8000) {
      best.segmentTemplate = url.href;
      best.templateAt = now;
      best.updatedAt = now;
      queueReport(best.id);
    }
  }

  function flushPendingSegments() {
    if (!pendingSegments.length) return;
    for (const url of pendingSegments.splice(0)) recordSegment(url);
  }

  function ingest(raw) {
    if (typeof raw !== 'string' || raw.length > 8192) return;
    let url;
    try { url = new URL(raw, location.href); } catch { return; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    if (/\.m3u8$/i.test(url.pathname) || /(?:^|[?&])(?:format|type)=m3u8(?:&|$)/i.test(url.search)) {
      recordPlaylist(url);
      return;
    }
    if (/\.(?:ts|m4s)$/i.test(url.pathname)) { recordSegment(url); return; }
    if (/\.mp4$/i.test(url.pathname) && url.search) {
      // Fragmented HLS commonly uses .mp4 or .m4s fragments. Only treat it as a
      // fragment when a playlist on the same host/prefix has already appeared.
      recordSegment(url);
      return;
    }
    if (/^\/api\/video\/[^/]+$/.test(url.pathname)) {
      apiUrl = url.href;
      let changed = false;
      for (const media of mediaById.values()) {
        if (!media.apiUrl) { media.apiUrl = apiUrl; changed = true; }
      }
      if (changed) for (const media of mediaById.values()) queueReport(media.id);
    }
  }

  function scanDom() {
    lastTitle = '';
    for (const element of document.querySelectorAll('video, source[src], audio[src]')) {
      const value = element.currentSrc || element.src || element.getAttribute('src');
      if (value) ingest(value);
    }
    const duration = pageDuration();
    if (duration) for (const media of mediaById.values()) media.duration ||= duration;
    lastHref = location.href;
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(() => {
      scanScheduled = false;
      scanDom();
      if (isTop) updateButton();
    }, 300);
  }

  function validMedia(item) {
    return item && typeof item === 'object' &&
      typeof item.id === 'string' && item.id.length <= 400 &&
      typeof item.playlistUrl === 'string' &&
      /^https?:\/\//.test(item.playlistUrl) && item.playlistUrl.length <= 8192;
  }

  function setTabMedia(list) {
    if (!isTop) return;
    const next = Array.isArray(list) ? list.filter(validMedia).slice(0, 8) : [];
    tabMedia = next;
    updateButton();
  }

  function updateButton() {
    if (!isTop) return;
    if (!tabMedia.length) {
      if (button) button.style.display = 'none';
      return;
    }
    ensureButton();
    button.style.display = 'block';
    const count = tabMedia.length;
    buttonLabel.textContent = count > 1 ? `${text('mediaSave')} (${count})` : text('mediaSave');
    const titles = [...new Set(tabMedia.map(item => item.title || item.host).filter(Boolean))];
    button.title = titles.join('\n') || text('mediaSave');
    button.setAttribute('aria-label', button.title);
  }

  function showToast(message) {
    if (!isTop) return;
    ensureButton();
    let toast = wrapElement?.querySelector('[data-yas-media-toast]');
    if (!toast) {
      toast = document.createElement('div');
      toast.dataset.yasMediaToast = '1';
      toast.style.cssText = 'margin-top:8px;max-width:320px;padding:8px 10px;border-radius:10px;background:#1b2430;color:#fff;font:12px/1.4 system-ui,sans-serif;box-shadow:0 4px 18px #0006;';
      wrapElement?.appendChild(toast);
    }
    toast.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.remove(), 6000);
  }

  function openDownload() {
    try {
      const result = chrome.runtime.sendMessage({ type: 'YAS_MEDIA_OPEN' });
      if (result && typeof result.then === 'function') {
        result.then(response => {
          if (!response?.ok) {
            console.debug('[yas-media] open failed:', response?.reason || 'unknown');
            showToast(text('mediaOpenFailed'));
          }
        }).catch(error => {
          console.debug('[yas-media] open failed:', error?.message || error);
          showToast(text('mediaOpenFailed'));
        });
      }
    } catch {
      showToast(text('mediaOpenFailed'));
    }
  }

  function overlayParent() {
    const fullscreen = document.fullscreenElement;
    if (fullscreen && fullscreen.tagName !== 'VIDEO' && typeof fullscreen.appendChild === 'function') {
      return fullscreen;
    }
    return document.body || document.documentElement;
  }

  function ensureButton() {
    if (button || !document.documentElement) return;
    const host = document.createElement('div');
    host.id = 'yas-media-download';
    host.dataset.yasMedia = '1';
    host.style.cssText = 'all:initial;position:fixed;right:18px;bottom:18px;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .wrap { display:flex; align-items:flex-end; flex-direction:column; font:13px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif; }
      button { all: unset; box-sizing:border-box; display:inline-flex; align-items:center; gap:7px; min-height:38px; padding:9px 14px; border:1px solid #ffffff33; border-radius:999px; background:#111b26e8; color:#fff; font:600 13px/1.2 inherit; letter-spacing:.01em; cursor:pointer; box-shadow:0 6px 24px #0006; backdrop-filter:blur(8px); opacity:.94; transition:opacity .15s,transform .15s,background .15s; }
      button:hover { opacity:1; transform:translateY(-1px); background:#0b5d7a; }
      button:active { transform:translateY(0); }
      button:focus-visible { outline:2px solid #58c8ed; outline-offset:3px; }
      svg { width:16px; height:16px; flex:none; }
      @media (prefers-reduced-motion:reduce) { button { transition:none; } }
    `;
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrapElement = wrap;
    const action = document.createElement('button');
    action.type = 'button';
    action.addEventListener('click', openDownload);
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', 'currentColor');
    icon.setAttribute('stroke-width', '2');
    icon.setAttribute('stroke-linecap', 'round');
    icon.setAttribute('stroke-linejoin', 'round');
    icon.setAttribute('aria-hidden', 'true');
    for (const d of ['M12 3v12', 'm7 10 5 5 5-5', 'M5 21h14']) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      icon.appendChild(path);
    }
    buttonLabel = document.createElement('span');
    action.append(icon, buttonLabel);
    wrap.append(action);
    shadow.append(style, wrap);
    button = host;
    const parent = overlayParent();
    parent.appendChild(host);
  }

  function keepInFullscreen() {
    if (!button) return;
    const parent = overlayParent();
    if (parent && button.parentNode !== parent) parent.appendChild(button);
  }

  function extractPlaylists(source) {
    if (typeof source !== 'string') return [];
    const text = source.replace(/&amp;/g, '&').replace(/\\\//g, '/').replace(/\\u0026/gi, '&').replace(/\\(["'])/g, '$1');
    const found = [];
    const patterns = [
      /<source[^>]+src=["']([^"']+\.m3u8[^"']*)["']/gi,
      /["'](https?:\/\/[^"'\s]+\.m3u8(?:\?[^"'\s]*)?)["']/gi,
      /["']([^"'\s]+\.m3u8(?:\?[^"'\s]*)?)["']/gi,
    ];
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        if (!found.includes(match[1])) found.push(match[1]);
        if (found.length >= 32) return found;
      }
    }
    return found;
  }

  // Picks the playlist of the same media from a document. A page can list
  // several videos, and a single-page app can already show another one, so a
  // candidate must match the captured playlist path unless the document is
  // known to belong to this media.
  function choosePlaylist(candidates, base, media, trusted) {
    const absolute = candidates.map(value => {
      try {
        const url = new URL(value, base);
        return /^https?:$/.test(url.protocol) ? url.href : '';
      } catch { return ''; }
    }).filter(Boolean);
    const same = absolute.find(url => mediaId(url) === media.id);
    if (same) return same;
    if (!trusted) return null;
    let file = '';
    try { file = new URL(media.playlistUrl).pathname.split('/').pop(); } catch { /* Keep empty. */ }
    return absolute.find(url => { try { return new URL(url).pathname.split('/').pop() === file; } catch { return false; } }) ||
      (absolute.length === 1 ? absolute[0] : null);
  }

  async function refresh(id, knownUrl) {
    const media = mediaById.get(id);
    if (!media) return { ok: false, reason: 'not-found' };
    const result = playlistUrl => {
      media.playlistUrl = playlistUrl;
      media.updatedAt = Date.now();
      queueReport(id);
      return {
        ok: true,
        playlistUrl,
        segmentTemplate: media.segmentTemplate || '',
        apiUrl: media.apiUrl || '',
      };
    };
    // The player may already have requested a fresh signed playlist.
    if (typeof knownUrl === 'string' && media.playlistUrl && media.playlistUrl !== knownUrl &&
        Date.now() - (media.updatedAt || 0) < 10 * 60 * 1000) {
      return result(media.playlistUrl);
    }
    const candidates = [];
    // The API address was captured with this media and identifies it. The
    // current page address does so only while it is the page that played it.
    if (media.apiUrl) candidates.push({ url: media.apiUrl, trusted: true });
    const here = location.href;
    if (here !== 'about:blank') {
      candidates.push({ url: here, trusted: [media.pageUrl, media.frameUrl].includes(here) });
    }
    let rejected = '';
    const seen = new Set();
    for (const candidate of candidates) {
      if (seen.has(candidate.url)) continue;
      seen.add(candidate.url);
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        let response;
        try {
          response = await fetch(candidate.url, {
            credentials: 'include',
            cache: 'no-store',
            signal: controller.signal,
            headers: { Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' },
          });
        } finally { clearTimeout(timer); }
        if (!response.ok) continue;
        const body = await response.text();
        if (/^\s*#EXTM3U/.test(body)) {
          if (mediaId(candidate.url) === id) return result(candidate.url);
          continue;
        }
        let sources = extractPlaylists(body);
        if (!sources.length && /^\s*[{[]/.test(body)) {
          try {
            const json = JSON.parse(body);
            if (json?.status === false) { rejected = String(json.reason || 'rejected'); continue; }
            for (const value of [json?.player, json?.html, json?.url, json?.source, json?.playlist, json?.hls, json?.file]) {
              sources.push(...extractPlaylists(typeof value === 'string' ? value : ''));
              if (typeof value === 'string' && /\.m3u8/i.test(value) && !/[<"'\s]/.test(value)) sources.push(value);
            }
          } catch { /* The response may still be HTML. */ }
        }
        sources = [...new Set(sources)];
        const playlist = choosePlaylist(sources, candidate.url, media, candidate.trusted);
        if (playlist) return result(playlist);
      } catch { /* Try the next document. */ }
    }
    return { ok: false, reason: rejected || 'refresh-failed' };
  }

  const bytesToBase64 = bytes => {
    let binary = '';
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
    }
    return btoa(binary);
  };

  async function pageFetch(message) {
    if (typeof message.url !== 'string' || message.url.length > 8192) return { ok: false, status: 0 };
    let url;
    try { url = new URL(message.url, location.href); } catch { return { ok: false, status: 0 }; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, status: 0 };
    const headers = {};
    if (typeof message.range === 'string' && /^bytes=\d*-\d*$/.test(message.range)) headers.Range = message.range;
    // Ask like the page's own player (an XHR without credentials): cookies
    // only for its own origin. A CDN that answers with a specific
    // Access-Control-Allow-Origin but no Allow-Credentials rejects
    // credentialed requests. Retry with cookies only when refused for auth.
    let status = 0;
    for (const credentials of ['same-origin', 'include']) {
      const controller = new AbortController();
      // Abort only a stalled transfer, not a slow but progressing one.
      let timer = setTimeout(() => controller.abort(), 45000);
      const touch = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), 45000); };
      try {
        const response = await fetch(url.href, { credentials, cache: 'no-store', headers, signal: controller.signal });
        status = response.status;
        if (!response.ok) {
          try { controller.abort(); } catch { /* Already finished. */ }
          if ((status === 401 || status === 403) && credentials === 'same-origin') continue;
          return { ok: false, status };
        }
        if (message.kind === 'text') {
          const body = await response.text();
          if (body.length > 5000000) return { ok: false, status: 413 };
          return { ok: true, text: body };
        }
        let bytes;
        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader();
          const chunks = [];
          let length = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            touch();
            chunks.push(value);
            length += value.length;
            // Extension messages are limited to 64 MiB of JSON; base64 adds a third.
            if (length > 40 * 1024 * 1024) { controller.abort(); return { ok: false, status: 413 }; }
          }
          bytes = new Uint8Array(length);
          let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        } else {
          bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.length > 40 * 1024 * 1024) return { ok: false, status: 413 };
        }
        const declared = Number(response.headers.get('content-length'));
        if (!response.headers.get('content-encoding') && Number.isSafeInteger(declared) && declared > 0 && bytes.length < declared) {
          return { ok: false, status: 0, reason: 'short body' };
        }
        return {
          ok: true,
          base64: bytesToBase64(bytes),
          contentRange: response.headers.get('content-range') || '',
        };
      } catch (error) {
        // A CORS refusal of the credentialed retry keeps the first answer.
        if (credentials === 'include' && status) return { ok: false, status };
        return { ok: false, status: 0, reason: String(error?.message || error) };
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: false, status };
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (message?.type === 'YAS_MEDIA_STATE') {
      setTabMedia(message.media);
      return false;
    }
    if (message?.type === 'YAS_MEDIA_STATE_REQUEST') {
      reply({ media: [...mediaById.values()].map(publicMedia) });
      return false;
    }
    if (message?.type === 'YAS_MEDIA_SNAPSHOT') {
      reply({ media: [...mediaById.values()].map(publicMedia) });
      return false;
    }
    if (message?.type === 'YAS_MEDIA_FETCH_TEXT' || message?.type === 'YAS_MEDIA_FETCH_BYTES') {
      pageFetch({
        url: message.url,
        kind: message.type === 'YAS_MEDIA_FETCH_TEXT' ? 'text' : 'bytes',
        range: message.range,
      }).then(reply);
      return true;
    }
    if (message?.type === 'YAS_MEDIA_REFRESH') {
      refresh(message.id, message.knownUrl).then(reply, error => reply({ ok: false, reason: String(error?.message || error) }));
      return true;
    }
    return false;
  });

  function start() {
    if (!document.documentElement) { setTimeout(start, 20); return; }
    if (isTop) {
      updateButton();
      document.addEventListener('fullscreenchange', keepInFullscreen);
      requestState();
    }
    scanDom();
    try {
      const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) ingest(entry.name);
      });
      try { observer.observe({ type: 'resource', buffered: true }); }
      catch { observer.observe({ entryTypes: ['resource'] }); }
    } catch { /* Resource Timing is unavailable in some embedded frames. */ }
    // The player may replace the <video> source after metadata from a script.
    document.addEventListener('loadedmetadata', scheduleScan, true);
    document.addEventListener('durationchange', scheduleScan, true);
    document.addEventListener('play', scheduleScan, true);
    const mutations = new MutationObserver(scheduleScan);
    mutations.observe(document.documentElement, { childList: true, subtree: true });
    let scans = 0;
    const timer = setInterval(() => {
      scanDom();
      if (++scans >= 20) clearInterval(timer);
    }, 1500);
  }

  start();
})();
