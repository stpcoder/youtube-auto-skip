(() => {
  'use strict';

  const core = globalThis.YASMediaCore;
  const FALLBACK = {
    mediaTitle: 'Media download',
    mediaSubtitle: 'Collect the HLS segments requested by the player and save them as one local video file.',
    mediaNoMedia: 'No media has been detected yet.',
    mediaNoMediaHint: 'Start playback first, then reopen this page. The download action appears after the player requests its HLS playlist.',
    mediaReload: 'Check again',
    mediaSave: 'Save video',
    mediaOpenFailed: 'Could not open the download page.',
    mediaDuration: 'Duration',
    mediaSegments: 'Segments',
    mediaQuality: 'Quality',
    mediaFormat: 'Format',
    mediaFormatMp4: 'MP4 (remux)',
    mediaFormatMp4Original: 'MP4 (original)',
    mediaFormatTs: 'MPEG-TS (original)',
    mediaSaveLocation: 'Choose location and save',
    mediaCancel: 'Stop',
    mediaCancelConfirm: 'Stop and keep the partial file?',
    mediaPause: 'Pause',
    mediaResume: 'Resume',
    mediaRetry: 'Retry',
    mediaStatusPreparing: 'Preparing the playlist…',
    mediaStatusDownloading: 'Downloading segments…',
    mediaStatusComplete: 'Saved $1 segments ($2).',
    mediaStatusPartial: 'Saved $1 of $2 segments.',
    mediaStatusCanceled: 'Stopped. The partial file was kept.',
    mediaSize: 'Written',
    mediaSpeed: 'Speed',
    mediaEta: 'Remaining',
    mediaReady: 'Ready. Choose a location to start.',
    mediaErrorExpired: 'The signed media address expired and the page did not issue a fresh one. The partial file was kept.',
    mediaErrorHttp: 'The server rejected a segment request (HTTP $1).',
    mediaErrorNetwork: 'The segment request failed. Check the connection and retry.',
    mediaErrorPlaylist: 'Could not read the HLS playlist.',
    mediaErrorNotTs: 'A downloaded segment is not MPEG-TS. The file may be damaged.',
    mediaErrorRemux: 'Could not remux the TS stream to MP4. Use the TS output instead.',
    mediaErrorRateLimit: 'The server kept refusing requests as too frequent (HTTP 429). The partial file was kept; retry in a few minutes to continue.',
    mediaThrottled: 'The server is limiting requests (HTTP 429). Slowing down and resuming in $1 s…',
    mediaErrorBadData: 'The server returned something other than video data for a segment (often an expired or blocked address).',
    mediaSeparateAudio: 'This quality keeps its audio in a separate playlist, which is not merged: the file may have no sound.',
    mediaErrorUnsupported: 'This stream uses an encryption method that this page cannot handle.',
    mediaErrorPicker: 'This browser does not support writing directly to a file. Use Chrome 111+ on a computer.',
    mediaErrorTab: 'The source tab is no longer available. Reopen the page from the video tab.',
    mediaErrorGeneric: 'Download failed: $1',
    mediaPartialNote: 'A partial file is still a playable video. Retry after the player refreshes its address to continue from the next segment.',
    mediaCompleteNote: 'The file is complete.',
    mediaKeepOpen: 'Keep this tab open until the download finishes.',
    mediaLocalOnly: 'Everything runs locally. The selected file is written directly; video data is never uploaded.',
    mediaPrepared: '$1 segments · $2 · The signed address can expire; the partial file is kept if it does.',
    mediaUnsupported: 'Not available',
  };
  const text = (key, substitutions = []) => {
    let value = '';
    try { value = chrome.i18n.getMessage(key, substitutions.map(String)); } catch { /* Not an extension page. */ }
    if (!value) {
      value = FALLBACK[key] || key;
      value = value.replace(/\$(\d)/g, (_, index) => substitutions[Number(index) - 1] ?? '');
    }
    return value;
  };
  const $ = id => document.getElementById(id);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const base64ToBytes = base64 => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  };

  class MediaError extends Error {
    constructor(code, detail) {
      super(code);
      this.name = 'MediaError';
      this.code = code;
      this.detail = detail;
    }
  }

  const params = new URLSearchParams(location.search);
  const tabId = Number(params.get('tab'));
  const mediaListElement = $('media-list');
  const statusElement = $('status');
  const jobPanel = $('job-panel');
  const jobTitle = $('job-title');
  const jobHost = $('job-host');
  const jobNote = $('job-note');
  const progress = $('progress');
  const progressBar = $('progress-bar');
  const statSegments = $('stat-segments');
  const statSize = $('stat-size');
  const statSpeed = $('stat-speed');
  const statEta = $('stat-eta');
  const pauseButton = $('pause');
  const resumeButton = $('resume');
  const retryButton = $('retry');
  const cancelButton = $('cancel');

  let mediaList = [];
  let tab = null;
  let prepared = null;
  let preparedCard = null;
  let job = null;
  let lastJob = null;
  let headerRuleIds = [];
  let lastProgressAt = 0;

  function applyStaticI18n() {
    const language = chrome.i18n?.getUILanguage?.() || navigator.language || 'en';
    document.documentElement.lang = language;
    document.title = text('mediaTitle');
    for (const element of document.querySelectorAll('[data-i18n]')) {
      element.textContent = text(element.dataset.i18n);
    }
    for (const element of document.querySelectorAll('[data-i18n-aria]')) {
      element.setAttribute('aria-label', text(element.dataset.i18nAria));
    }
    $('version').textContent = chrome.runtime.getManifest().version;
  }

  function setStatus(message, tone = '') {
    statusElement.textContent = message;
    if (tone) statusElement.dataset.tone = tone;
    else delete statusElement.dataset.tone;
  }

  function meta(label, value) {
    const wrapper = document.createElement('span');
    const strong = document.createElement('strong');
    strong.textContent = value;
    wrapper.append(`${label} `, strong);
    return wrapper;
  }

  function closePrepare(except = null) {
    for (const card of mediaListElement.querySelectorAll('.card')) {
      if (card === except) continue;
      const panel = card.querySelector('.prepare');
      if (panel) panel.dataset.open = 'false';
      const button = card.querySelector('.card-save');
      if (button) button.disabled = false;
    }
    if (preparedCard && preparedCard !== except) {
      prepared = null;
      preparedCard = null;
    }
  }

  function renderMedia() {
    prepared = null;
    preparedCard = null;
    mediaListElement.replaceChildren();
    if (!mediaList.length) {
      const card = document.createElement('article');
      card.className = 'card';
      const title = document.createElement('h2');
      title.className = 'card-title';
      title.textContent = text('mediaNoMedia');
      const hint = document.createElement('p');
      hint.className = 'note';
      hint.textContent = text('mediaNoMediaHint');
      const reload = document.createElement('button');
      reload.type = 'button';
      reload.className = 'small';
      reload.textContent = text('mediaReload');
      reload.addEventListener('click', () => loadMedia().catch(reportError));
      card.append(title, hint, reload);
      mediaListElement.appendChild(card);
      return;
    }
    for (const media of mediaList) {
      const card = document.createElement('article');
      card.className = 'card';
      const head = document.createElement('div');
      head.className = 'card-head';
      const info = document.createElement('div');
      const title = document.createElement('h2');
      title.className = 'card-title';
      title.textContent = media.title || media.host || media.id;
      const host = document.createElement('p');
      host.className = 'card-host';
      host.textContent = `${media.host} · ${media.playlistUrl.split('?')[0]}`;
      info.append(title, host);
      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'primary card-save';
      save.textContent = text('mediaSave');
      head.append(info, save);
      card.appendChild(head);

      const metaRow = document.createElement('div');
      metaRow.className = 'card-meta';
      if (media.duration > 0) metaRow.append(meta(text('mediaDuration'), core.formatDuration(media.duration)));
      metaRow.append(meta(text('mediaSegments'), 'HLS'));
      card.appendChild(metaRow);

      const panel = document.createElement('div');
      panel.className = 'prepare';
      panel.dataset.open = 'false';
      const grid = document.createElement('div');
      grid.className = 'prepare-grid';
      const qualityField = document.createElement('label');
      qualityField.className = 'field quality-field';
      qualityField.hidden = true;
      qualityField.append(text('mediaQuality'));
      const qualitySelect = document.createElement('select');
      qualitySelect.className = 'quality-select';
      qualityField.appendChild(qualitySelect);
      const formatField = document.createElement('label');
      formatField.className = 'field format-field';
      formatField.append(text('mediaFormat'));
      const formatSelect = document.createElement('select');
      formatSelect.className = 'format-select';
      formatField.appendChild(formatSelect);
      grid.append(qualityField, formatField);
      const note = document.createElement('p');
      note.className = 'note';
      const actions = document.createElement('div');
      actions.className = 'prepare-actions';
      const choose = document.createElement('button');
      choose.type = 'button';
      choose.className = 'primary choose-location';
      choose.textContent = text('mediaSaveLocation');
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'small close-prepare';
      close.textContent = text('mediaCancel');
      actions.append(choose, close);
      panel.append(grid, actions, note);
      card.appendChild(panel);

      save.addEventListener('click', () => {
        if (job) {
          setStatus(text('mediaKeepOpen'), 'error');
          return;
        }
        closePrepare(card);
        prepare(media, card).catch(reportError);
      });
      close.addEventListener('click', () => {
        panel.dataset.open = 'false';
        save.disabled = false;
        if (preparedCard === card) { prepared = null; preparedCard = null; }
      });
      choose.addEventListener('click', () => {
        savePrepared().catch(reportError);
      });
      card._media = media;
      card._qualitySelect = qualitySelect;
      card._formatSelect = formatSelect;
      card._note = note;
      card._choose = choose;
      card._save = save;
      mediaListElement.appendChild(card);
    }
  }

  async function loadMedia() {
    if (!Number.isInteger(tabId) || tabId < 1) throw new MediaError('tab');
    try { tab = await chrome.tabs.get(tabId); }
    catch { throw new MediaError('tab'); }
    try {
      await chrome.runtime.sendMessage({ type: 'YAS_MEDIA_REGISTER', sourceTabId: tabId });
    } catch { /* The background worker may be restarting. */ }
    const response = await chrome.runtime.sendMessage({ type: 'YAS_MEDIA_GET', tabId });
    mediaList = Array.isArray(response?.media) ? response.media : [];
    renderMedia();
    setStatus(mediaList.length ? text('mediaReady') : text('mediaNoMedia'));
  }

  async function fetchText(url, media) {
    // Like segments, ask through the source tab first: that is the request
    // the player itself makes.
    try {
      const response = await chrome.tabs.sendMessage(tabId, {
        type: 'YAS_MEDIA_FETCH_TEXT', id: media.id, url,
      }, { frameId: media.frameId ?? 0 });
      if (response?.ok && typeof response.text === 'string' && /^\s*#EXTM3U/.test(response.text)) {
        return response.text;
      }
    } catch { /* The source tab may have navigated; try directly. */ }
    try {
      const response = await fetch(url, {
        credentials: 'omit',
        cache: 'no-store',
        headers: { Accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,text/plain,*/*' },
      });
      if (response.ok) {
        const body = await response.text();
        if (/^\s*#EXTM3U/.test(body)) return body;
      }
    } catch { /* Reported below. */ }
    throw new MediaError('playlist');
  }

  async function loadPlaylist(url, media) {
    const source = await fetchText(url, media);
    let parsed;
    try { parsed = core.parsePlaylist(source, url); }
    catch { throw new MediaError('playlist'); }
    if (parsed.master && !parsed.variants.length) throw new MediaError('playlist');
    return { ...parsed, url };
  }

  async function prepare(media, card, variantUrl) {
    const panel = card.querySelector('.prepare');
    const save = card.querySelector('.card-save');
    const note = card._note;
    const qualityField = card.querySelector('.quality-field');
    const qualitySelect = card._qualitySelect;
    const formatSelect = card._formatSelect;
    const choose = card._choose;
    panel.dataset.open = 'true';
    save.disabled = true;
    choose.disabled = true;
    note.textContent = text('mediaStatusPreparing');
    setStatus(text('mediaStatusPreparing'));
    try {
      const root = await loadPlaylist(media.playlistUrl, media);
      let variants = [];
      let selected = null;
      let playlist = root;
      if (root.master) {
        variants = [...root.variants].sort((a, b) =>
          (b.bandwidth || b.averageBandwidth || 0) - (a.bandwidth || a.averageBandwidth || 0));
        if (!variants.length) throw new MediaError('playlist');
        selected = variants.find(item => item.url === variantUrl) || variants[0];
        playlist = await loadPlaylist(selected.url, media);
        if (playlist.master) throw new MediaError('playlist');
      }
      if (!playlist.segments.length) throw new MediaError('playlist');
      const first = playlist.segments[0];
      const isFmp4 = playlist.segments.some(segment => segment.map) ||
        /\.(?:m4s|mp4)$/i.test(new URL(first.url).pathname);
      const hasMux = !!globalThis.muxjs?.mp4?.Transmuxer;
      const formats = [];
      if (isFmp4) formats.push({ value: 'mp4', label: text('mediaFormatMp4Original') });
      else if (hasMux) formats.push({ value: 'mp4', label: text('mediaFormatMp4') });
      if (!isFmp4) formats.push({ value: 'ts', label: text('mediaFormatTs') });
      if (!formats.length) throw new MediaError('remux');
      formatSelect.replaceChildren(...formats.map(format => {
        const option = document.createElement('option');
        option.value = format.value;
        option.textContent = format.label;
        return option;
      }));
      formatSelect.value = formats[0].value;

      if (variants.length > 1) {
        qualityField.hidden = false;
        qualitySelect.replaceChildren(...variants.map(variant => {
          const option = document.createElement('option');
          option.value = variant.url;
          const label = variant.resolution || (variant.bandwidth ? `${Math.round(variant.bandwidth / 1000)} kbps` : text('mediaQuality'));
          option.textContent = label;
          return option;
        }));
        qualitySelect.value = selected.url;
        qualitySelect.onchange = () => {
          prepare(media, card, qualitySelect.value).catch(reportError);
        };
      } else {
        qualityField.hidden = true;
        qualitySelect.replaceChildren();
        qualitySelect.onchange = null;
      }

      const duration = playlist.duration || media.duration || 0;
      const audioGroup = selected?.audio || '';
      const groupRenditions = audioGroup
        ? (root.renditions || []).filter(item => item.type === 'AUDIO' && item.groupId === audioGroup)
        : [];
      // Audio is muxed into the video segments unless every rendition of the
      // group points to its own playlist.
      const separateAudio = groupRenditions.length > 0 && groupRenditions.every(item => item.url);
      note.textContent = text('mediaPrepared', [
        playlist.segments.length,
        duration ? core.formatDuration(duration) : text('mediaUnsupported'),
      ]);
      if (separateAudio) note.textContent += ` ${text('mediaSeparateAudio')}`;
      choose.disabled = !window.showSaveFilePicker;
      if (!window.showSaveFilePicker) note.textContent = text('mediaErrorPicker');
      prepared = {
        media,
        card,
        sourceUrl: selected?.url || media.playlistUrl,
        playlist,
        variant: selected,
        variants,
        segments: playlist.segments,
        extraQuery: media.segmentTemplate || first.url,
        isFmp4,
        separateAudio,
        expiresAt: core.parseExpiry(selected?.url || media.playlistUrl) || core.parseExpiry(first.url),
      };
      preparedCard = card;
      setStatus(note.textContent, 'ok');
    } catch (error) {
      panel.dataset.open = 'true';
      note.textContent = errorMessage(error);
      setStatus(note.textContent, 'error');
      throw error;
    } finally {
      save.disabled = false;
    }
  }

  async function savePrepared() {
    if (!prepared || job) return;
    if (!window.showSaveFilePicker) throw new MediaError('picker');
    const preparedNow = prepared;
    const formatSelect = preparedNow.card._formatSelect;
    const format = formatSelect.value === 'ts' ? 'ts' : 'mp4';
    const extension = format === 'ts' ? 'ts' : 'mp4';
    const types = format === 'ts'
      ? [{ description: 'MPEG-TS video', accept: { 'video/mp2t': ['.ts'] } }]
      : [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }];
    let handle;
    try {
      handle = await window.showSaveFilePicker({
        suggestedName: core.filename(preparedNow.media.title, extension),
        types,
      });
    } catch (error) {
      if (error?.name === 'AbortError') return;
      throw new MediaError('picker', error?.message);
    }
    if (job) return;
    preparedNow.card.querySelector('.prepare').dataset.open = 'false';
    if (prepared === preparedNow) { prepared = null; preparedCard = null; }
    await startJob(preparedNow, handle, format);
  }

  function createRemuxer() {
    const muxjs = globalThis.muxjs;
    if (!muxjs?.mp4?.Transmuxer) throw new MediaError('remux');
    const transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true });
    let outputs = [];
    let resolveFeed = null;
    let timer = 0;
    const finish = () => {
      if (!resolveFeed) return;
      clearTimeout(timer);
      const resolve = resolveFeed;
      resolveFeed = null;
      resolve(outputs);
    };
    transmuxer.on('data', segment => outputs.push(segment));
    transmuxer.on('done', finish);
    return {
      feed(bytes) {
        outputs = [];
        return new Promise((resolve, reject) => {
          resolveFeed = resolve;
          // mux.js emits "done" synchronously from flush(); the timer only
          // guards against a stream that never reports completion.
          timer = setTimeout(finish, 5000);
          try {
            transmuxer.push(bytes);
            transmuxer.flush();
          } catch (error) {
            clearTimeout(timer);
            resolveFeed = null;
            reject(new MediaError('remux', error?.message));
          }
        });
      },
    };
  }

  function ivFor(key, sequence) {
    if (key?.iv && /^0x[0-9a-f]{1,32}$/i.test(key.iv)) {
      const hex = key.iv.slice(2).padStart(32, '0');
      return Uint8Array.from(hex.match(/../g).map(byte => Number.parseInt(byte, 16)));
    }
    const iv = new Uint8Array(16);
    let value = BigInt(Number.isSafeInteger(sequence) ? sequence : 0);
    for (let index = 15; index >= 0; index--) {
      iv[index] = Number(value & 0xffn);
      value >>= 8n;
    }
    return iv;
  }

  async function decryptSegment(state, segment, bytes) {
    const keyInfo = segment.key;
    if (!keyInfo || keyInfo.method === 'NONE') return bytes;
    if (keyInfo.method !== 'AES-128' || !keyInfo.url) throw new MediaError('unsupported', keyInfo.method);
    // AES-CBC output is always whole blocks; anything else is an error page.
    if (!bytes.length || bytes.length % 16 !== 0) throw new MediaError('bad-data', 'cipher length');
    let cryptoKey = state.keys.get(keyInfo.url);
    if (!cryptoKey) {
      cryptoKey = (async () => {
        const raw = await fetchWithRetry(state, keyInfo.url, null);
        if (!(raw instanceof Uint8Array) || raw.length !== 16) throw new MediaError('bad-data', 'AES key');
        return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      })();
      state.keys.set(keyInfo.url, cryptoKey);
    }
    let key;
    try {
      key = await cryptoKey;
    } catch (error) {
      // Do not cache a failed key request: a refresh may fix it.
      if (state.keys.get(keyInfo.url) === cryptoKey) state.keys.delete(keyInfo.url);
      throw error instanceof MediaError ? error : new MediaError('unsupported', error?.message);
    }
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(keyInfo, segment.sequence) }, key, bytes);
      return new Uint8Array(plain);
    } catch (error) {
      // A wrong key (rotated with the signed address) and a damaged payload
      // look the same here. Drop the key so the next attempt fetches it again.
      if (state.keys.get(keyInfo.url) === cryptoKey) state.keys.delete(keyInfo.url);
      throw new MediaError('bad-data', error?.message || 'decrypt');
    }
  }

  // Fetches through the source tab, so the request looks like the page's own
  // player (same origin, same cookies policy, same connection). Returns
  // { bytes } or { status } (0 when the tab could not answer).
  async function fetchViaPage(state, url, byteRange) {
    const controller = new AbortController();
    state.controllers.add(controller);
    try {
      const stopped = new Promise(resolve => {
        controller.signal.addEventListener('abort', () => resolve({ ok: false, status: 0, stopped: true }), { once: true });
      });
      const response = await Promise.race([
        chrome.tabs.sendMessage(state.tabId, {
          type: 'YAS_MEDIA_FETCH_BYTES', id: state.media.id, url, range: core.rangeHeader(byteRange),
        }, { frameId: state.media.frameId ?? 0 }),
        stopped,
      ]);
      if (response?.stopped) return { status: 0 };
      if (!response?.ok || typeof response.base64 !== 'string') {
        return { status: Number.isInteger(response?.status) ? response.status : 0 };
      }
      let bytes = base64ToBytes(response.base64);
      if (byteRange) {
        bytes = core.sliceByteRange(bytes, byteRange, response.contentRange);
        if (bytes.length !== byteRange.length) return { status: 0 };
      }
      return { bytes };
    } catch {
      return { status: 0 };
    } finally {
      state.controllers.delete(controller);
    }
  }

  // Rate limiting is shared by every request of a job: one 429 slows all
  // workers down instead of letting each one hammer the server on its own.
  const THROTTLE_MAX = 6;

  function createThrottle() {
    return { limit: THROTTLE_MAX, active: 0, waiters: [], until: 0, streak: 0, hits: 0, lastCut: 0 };
  }

  async function acquireSlot(state) {
    const throttle = state.throttle ||= createThrottle();
    for (;;) {
      if (state.stop) throw new MediaError('canceled');
      const wait = throttle.until - Date.now();
      if (wait > 0) { await sleep(Math.min(wait, 500)); continue; }
      if (state.paused) { await sleep(120); continue; }
      if (throttle.active < throttle.limit) { throttle.active++; return; }
      await new Promise(resolve => {
        throttle.waiters.push(resolve);
        // Re-check periodically so a stop or a changed limit is noticed.
        setTimeout(resolve, 500);
      });
    }
  }

  function releaseSlot(state) {
    const throttle = state.throttle;
    if (!throttle) return;
    throttle.active = Math.max(0, throttle.active - 1);
    const waiters = throttle.waiters;
    throttle.waiters = [];
    for (const resolve of waiters) resolve();
  }

  function retryAfterMs(response) {
    const value = response.headers.get('retry-after');
    if (!value) return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
  }

  function noteThrottled(state, response) {
    const throttle = state.throttle ||= createThrottle();
    const now = Date.now();
    // Parallel requests usually get rejected together; halve only once.
    if (now - throttle.lastCut > 2000) {
      throttle.limit = Math.max(1, Math.floor(throttle.limit / 2));
      throttle.lastCut = now;
      throttle.hits++;
    }
    throttle.streak = 0;
    const hinted = response ? retryAfterMs(response) : null;
    const delay = hinted != null
      ? Math.min(120000, Math.max(1000, hinted))
      : Math.min(30000, 1500 * 2 ** Math.min(5, throttle.hits - 1));
    throttle.until = Math.max(throttle.until, now + delay + Math.random() * 500);
    updateJob(state);
  }

  function noteSuccess(state) {
    const throttle = state.throttle;
    if (!throttle) return;
    throttle.hits = 0;
    // Grow back slowly once the server accepts requests again.
    if (++throttle.streak >= 8 && throttle.limit < THROTTLE_MAX) {
      throttle.limit++;
      throttle.streak = 0;
    }
  }

  // What a refused request means for the download.
  function statusError(status) {
    if ([401, 403, 410].includes(status)) return new MediaError('expired', status);
    if (status === 404) return new MediaError('not-found', 404);
    if (status === 408 || status >= 500) return null; // Worth retrying.
    return new MediaError('http', status);
  }

  async function readBody(response, touch) {
    if (!response.body || typeof response.body.getReader !== 'function') {
      return new Uint8Array(await response.arrayBuffer());
    }
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      touch();
      chunks.push(value);
      length += value.length;
      if (length > 512 * 1024 * 1024) throw new MediaError('bad-data', 'segment too large');
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  }

  // Direct request from this page. Returns { bytes }, { status } for an HTTP
  // refusal (with the response for rate-limit headers), or { error }.
  async function fetchDirect(state, url, byteRange) {
    const controller = new AbortController();
    state.controllers.add(controller);
    // Abort only a stalled transfer, not a slow but progressing one.
    let timeout = setTimeout(() => controller.abort(), 45000);
    const touch = () => { clearTimeout(timeout); timeout = setTimeout(() => controller.abort(), 45000); };
    try {
      const range = core.rangeHeader(byteRange);
      const response = await fetch(url, {
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store',
        headers: range ? { Range: range } : undefined,
      });
      if (!response.ok) {
        // The body of an error is not needed.
        try { controller.abort(); } catch { /* Already finished. */ }
        return { status: response.status, response };
      }
      let bytes = await readBody(response, touch);
      // A truncated transfer must not be written as if it were complete.
      const declared = Number(response.headers.get('content-length'));
      if (!response.headers.get('content-encoding') && Number.isSafeInteger(declared) && declared > 0 && bytes.length < declared) {
        return { error: new MediaError('network', 'short body') };
      }
      if (byteRange) {
        bytes = core.sliceByteRange(bytes, byteRange, response.headers.get('content-range'));
        if (bytes.length !== byteRange.length) return { error: new MediaError('network', 'short range') };
      }
      return { bytes };
    } catch (error) {
      if (error instanceof MediaError && error.code !== 'network') throw error;
      return { error: error instanceof MediaError ? error : new MediaError('network', error?.message) };
    } finally {
      clearTimeout(timeout);
      state.controllers.delete(controller);
    }
  }

  // Requests go through the source tab first, exactly like its player, and
  // fall back to a direct request when the tab cannot answer (closed,
  // navigated, or the host refuses page requests). The job remembers which
  // route works so it does not pay for a failing one on every segment.
  async function fetchWithRetry(state, url, byteRange) {
    const attempts = 5;
    // Rate-limit answers get their own, much larger budget: waiting them out
    // is expected to succeed, failing the whole download is not.
    const throttleBudget = 25;
    let throttled = 0;
    let backoff = false;
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (state.stop) throw new MediaError('canceled');
      if (backoff) await sleep(Math.min(8000, 450 * 2 ** (attempt - 1)) + Math.random() * 300);
      backoff = true;
      await acquireSlot(state);
      try {
        if (state.stop) throw new MediaError('canceled');
        const routes = state.route === 'direct' ? ['direct', 'page'] : ['page', 'direct'];
        let refusal = null;
        let error = null;
        for (const route of routes) {
          const result = route === 'page'
            ? await fetchViaPage(state, url, byteRange)
            : await fetchDirect(state, url, byteRange);
          if (state.stop) throw new MediaError('canceled');
          if (result.bytes) {
            if (state.route !== route) state.route = route;
            state.routeMisses = 0;
            noteSuccess(state);
            return result.bytes;
          }
          if (result.status === 429 || (result.status === 503 && result.response?.headers.has('retry-after'))) {
            // Same address, same limit: asking the other route too would
            // only double the rejected requests.
            refusal = result;
            break;
          }
          // The page's answer is the authoritative one: it is what the
          // player itself gets. Keep the first real HTTP answer.
          if (result.status && !refusal) refusal = result;
          if (result.error) error = result.error;
          if (route === routes[0] && result.status === 0 && route === 'page' && ++state.routeMisses >= 3) {
            // The tab keeps failing to answer: prefer direct requests.
            state.route = 'direct';
          }
        }
        if (refusal && (refusal.status === 429 || (refusal.status === 503 && refusal.response?.headers.has('retry-after')))) {
          noteThrottled(state, refusal.response || null);
          lastError = new MediaError('rate-limit', refusal.status);
          if (++throttled < throttleBudget) { attempt--; backoff = false; }
          continue;
        }
        if (refusal) {
          const fatal = statusError(refusal.status);
          if (fatal) throw fatal;
          lastError = new MediaError('http', refusal.status);
          continue;
        }
        lastError = error || new MediaError('network');
      } finally {
        releaseSlot(state);
      }
    }
    throw lastError || new MediaError('network');
  }

  // Checks that a decrypted payload is media of the expected container and
  // returns the bytes to write (a disguising prefix removed for MPEG-TS).
  function validatePayload(state, bytes) {
    if (state.isFmp4) {
      if (core.isMp4Box(bytes)) return bytes;
      if (core.looksLikeText(bytes)) throw new MediaError('bad-data', 'text');
      // Some fMP4 hosts add a prefix too; accept it when a box follows soon.
      for (let offset = 1; offset < Math.min(bytes.length - 8, 4096); offset++) {
        if (core.isMp4Box(bytes.subarray(offset))) return bytes.subarray(offset);
      }
      throw new MediaError('bad-data', 'not mp4');
    }
    const ts = core.normalizeTs(bytes);
    if (ts) return ts;
    if (core.isMp4Box(bytes)) throw new MediaError('not-ts');
    throw new MediaError('bad-data', core.looksLikeText(bytes) ? 'text' : 'not ts');
  }

  function mapKey(map) {
    if (!map?.url) return '';
    const range = map.byteRange ? core.rangeHeader(map.byteRange) : '';
    return `${map.url.split('?')[0]}#${range}`;
  }

  async function fetchMap(state, map) {
    const key = mapKey(map);
    let pending = state.maps.get(key);
    if (!pending) {
      pending = (async () => {
        const url = core.mergeExtraQuery(map.url, state.extraQuery);
        const bytes = await fetchWithRetry(state, url, map.byteRange);
        if (!core.isMp4Box(bytes)) throw new MediaError('bad-data', 'init segment');
        return bytes;
      })();
      state.maps.set(key, pending);
      if (state.maps.size > 16) state.maps.delete(state.maps.keys().next().value);
    }
    try {
      return await pending;
    } catch (error) {
      if (state.maps.get(key) === pending) state.maps.delete(key);
      throw error;
    }
  }

  async function fetchSegment(state, index) {
    if (!state.segments[index]) throw new MediaError('missing-segment');
    // Refresh ahead of expiry in the background: the current addresses stay
    // valid until then, so workers keep downloading instead of waiting.
    if (shouldRefresh(state)) refresh(state);
    let lastError = null;
    // Each round may follow a refresh of the signed playlist. A worker whose
    // request failed with an address that another worker already refreshed
    // only needs to retry with the new address.
    for (let round = 0; round < 3; round++) {
      if (state.stop) throw new MediaError('canceled');
      const current = state.segments[index];
      if (!current) throw new MediaError('missing-segment');
      const generation = state.refreshCount;
      try {
        const url = core.mergeExtraQuery(current.url, state.extraQuery);
        let bytes = await fetchWithRetry(state, url, current.byteRange);
        if (current.key) bytes = await decryptSegment(state, current, bytes);
        bytes = validatePayload(state, bytes);
        let map = null;
        if (state.isFmp4 && current.map?.url) map = { key: mapKey(current.map), bytes: await fetchMap(state, current.map) };
        return { bytes, map };
      } catch (error) {
        lastError = error;
        if (state.stop || !(error instanceof MediaError)) throw error;
        if (!['expired', 'not-found', 'bad-data'].includes(error.code)) throw error;
        if (state.refreshCount !== generation) continue;
        if (await refresh(state)) continue;
        if (state.refreshCount !== generation) continue;
        throw error;
      }
    }
    throw lastError || new MediaError('network');
  }

  function shouldRefresh(state) {
    if (!state.expiresAt) return false;
    // The page had nothing newer last time: asking again before the address
    // actually expires only costs requests (and may count as another play).
    if (state.expiresAt <= state.unextendedExpiry) return false;
    if (Date.now() - state.lastRefresh < 5000) return false;
    return Date.now() / 1000 >= state.expiresAt - 20;
  }

  async function refresh(state) {
    if (state.refreshing) return state.refreshing;
    const now = Date.now();
    if (now - state.lastRefresh < 4000) return false;
    if (state.authFailed && now - state.lastRefresh < 15000) return false;
    state.lastRefresh = now;
    state.refreshing = (async () => {
      try {
        const response = await chrome.tabs.sendMessage(state.tabId, {
          type: 'YAS_MEDIA_REFRESH', id: state.media.id, knownUrl: state.media.playlistUrl,
        }, { frameId: state.media.frameId ?? 0 });
        if (!response?.ok || typeof response.playlistUrl !== 'string') {
          state.authFailed = true;
          return false;
        }
        let parsed = await loadPlaylist(response.playlistUrl, state.media);
        let sourceUrl = response.playlistUrl;
        if (parsed.master) {
          const variant = core.matchVariant(parsed.variants, state.variant);
          if (!variant) { state.authFailed = true; return false; }
          sourceUrl = variant.url;
          parsed = await loadPlaylist(sourceUrl, state.media);
          if (parsed.master) { state.authFailed = true; return false; }
        }
        const start = Math.min(state.nextWrite, state.segments.length);
        const tail = core.alignSegments(state.segments, start, parsed.segments);
        if (!tail) { state.authFailed = true; return false; }
        state.segments.splice(start, state.segments.length - start, ...tail);
        state.total = state.segments.length;
        if (response.segmentTemplate) state.extraQuery = response.segmentTemplate;
        state.media.playlistUrl = response.playlistUrl;
        state.sourceUrl = sourceUrl;
        const previousExpiry = state.expiresAt;
        state.expiresAt = core.parseExpiry(sourceUrl) || core.parseExpiry(state.segments[start]?.url) || 0;
        if (previousExpiry && state.expiresAt && state.expiresAt <= previousExpiry) state.unextendedExpiry = state.expiresAt;
        state.authFailed = false;
        state.refreshCount++;
        // A refreshed address may point to another CDN host.
        await installHeaderRules(state);
        return true;
      } catch {
        state.authFailed = true;
        return false;
      } finally {
        state.refreshing = null;
      }
    })();
    return state.refreshing;
  }

  async function writeBytes(state, bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length) return;
    await state.writable.write(bytes);
    state.bytesWritten += bytes.length;
  }

  async function writeSegment(state, item) {
    if (state.isFmp4) {
      // Write the initialization segment once, and again only when the
      // playlist switches to a different one (for example after a
      // discontinuity).
      if (item.map && item.map.key !== state.lastMapKey) {
        await writeBytes(state, item.map.bytes);
        state.lastMapKey = item.map.key;
        state.wroteInit = true;
      }
      await writeBytes(state, item.bytes);
      return;
    }
    if (state.format === 'ts') {
      await writeBytes(state, item.bytes);
      return;
    }
    const outputs = await state.remuxer.feed(item.bytes);
    for (const output of outputs) {
      if (output.initSegment?.length && !state.wroteInit) {
        await writeBytes(state, output.initSegment);
        state.wroteInit = true;
      }
      // Media data before an init segment cannot be played; it only happens
      // when the first segments carry no decodable frames.
      if (output.data?.length && state.wroteInit) await writeBytes(state, output.data);
    }
    if (!state.wroteInit && state.nextWrite >= 2) throw new MediaError('remux');
  }

  function waitFor(state, kind) {
    return new Promise(resolve => state.waiters[kind].push(resolve));
  }

  function wake(state, kind) {
    const list = state.waiters[kind];
    state.waiters[kind] = [];
    for (const resolve of list) resolve();
  }

  function failState(state, error) {
    state.error ||= error;
    state.stop = true;
    for (const controller of state.controllers) controller.abort();
    wake(state, 'space');
    wake(state, 'chunk');
  }

  async function worker(state) {
    while (!state.stop) {
      if (state.paused) { await sleep(120); continue; }
      if (state.nextFetch >= state.segments.length) return;
      if (state.buffer.size >= state.maxBuffer) { await waitFor(state, 'space'); continue; }
      const index = state.nextFetch++;
      let item;
      try {
        item = await fetchSegment(state, index);
      } catch (error) {
        if (state.stop) return;
        failState(state, error);
        return;
      }
      if (state.stop) return;
      if (index >= state.nextWrite && index < state.segments.length) state.buffer.set(index, item);
      wake(state, 'chunk');
      updateJob(state);
    }
  }

  async function writerLoop(state) {
    while (state.nextWrite < state.segments.length) {
      if (state.stop) break;
      if (state.paused) { await sleep(120); continue; }
      const item = state.buffer.get(state.nextWrite);
      if (!item) {
        if (state.stop) break;
        await waitFor(state, 'chunk');
        continue;
      }
      state.buffer.delete(state.nextWrite);
      wake(state, 'space');
      try {
        await writeSegment(state, item);
      } catch (error) {
        failState(state, error);
        break;
      }
      state.nextWrite++;
      // Only whole segments count as kept data; a retry continues from here.
      state.committedBytes = state.bytesWritten;
      state.segmentsWritten = state.nextWrite;
      updateJob(state);
    }
    // Wake workers that wait for space so they can observe the stop.
    wake(state, 'space');
  }

  async function runWorkers(state) {
    const count = Math.max(1, Math.min(6, state.segments.length));
    const workers = Array.from({ length: count }, () => worker(state));
    await Promise.all([...workers, writerLoop(state)]);
    if (state.error) throw state.error;
    if (!state.canceled && state.nextWrite < state.segments.length) {
      throw new MediaError('network');
    }
    if (!state.canceled && !state.isFmp4 && state.format === 'mp4' && !state.wroteInit && state.segments.length) {
      throw new MediaError('remux');
    }
  }

  let trailingUpdate = 0;
  function updateJob(state, force = false) {
    const now = performance.now();
    if (!force && now - lastProgressAt < 180) {
      // Throttled: still show the latest numbers once the burst is over.
      if (!trailingUpdate) {
        trailingUpdate = setTimeout(() => { trailingUpdate = 0; updateJob(state, true); }, 200);
      }
      return;
    }
    clearTimeout(trailingUpdate);
    trailingUpdate = 0;
    lastProgressAt = now;
    const total = state.segments.length;
    const written = state.nextWrite;
    const percent = total ? Math.round(written / total * 100) : 0;
    progress.setAttribute('aria-valuenow', String(percent));
    progressBar.style.width = `${percent}%`;
    statSegments.textContent = `${written.toLocaleString()} / ${total.toLocaleString()}`;
    statSize.textContent = core.formatBytes(state.bytesWritten);
    const elapsed = Math.max(0.001, (Date.now() - state.startedAt) / 1000);
    const speed = Math.max(0, state.bytesWritten - (state.runStartBytes || 0)) / elapsed;
    statSpeed.textContent = speed > 0 ? `${core.formatBytes(speed)}/s` : '—';
    const average = written > 0 ? state.bytesWritten / written : 0;
    const remaining = Math.max(0, total - written) * average;
    statEta.textContent = speed > 0 && remaining > 0 ? core.formatDuration(remaining / speed) : '—';
    showThrottle(state);
  }

  // While rate limited, say so instead of looking stuck; restore the normal
  // status once requests flow again.
  function showThrottle(state) {
    if (state !== job || state.paused || state.stop) return;
    const wait = (state.throttle?.until || 0) - Date.now();
    if (wait > 0) {
      setStatus(text('mediaThrottled', [Math.ceil(wait / 1000)]));
      state.throttleShown = true;
      clearTimeout(state.throttleTimer);
      state.throttleTimer = setTimeout(() => showThrottle(state), Math.min(1000, wait + 50));
    } else if (state.throttleShown) {
      state.throttleShown = false;
      setStatus(text('mediaStatusDownloading'));
    }
  }

  function renderJob(state) {
    jobPanel.hidden = false;
    jobTitle.textContent = state.media.title || state.media.host || state.media.id;
    jobHost.textContent = state.media.host || '';
    jobNote.textContent = state.separateAudio
      ? `${text('mediaStatusDownloading')} ${text('mediaSeparateAudio')}`
      : text('mediaStatusDownloading');
    pauseButton.hidden = false;
    pauseButton.disabled = false;
    resumeButton.hidden = true;
    retryButton.hidden = true;
    cancelButton.hidden = false;
    cancelButton.disabled = false;
    updateJob(state, true);
  }

  function errorMessage(error) {
    if (error?.code === 'expired') return text('mediaErrorExpired');
    if (error?.code === 'http') return text('mediaErrorHttp', [error.detail ?? '']);
    if (error?.code === 'rate-limit') return text('mediaErrorRateLimit');
    if (error?.code === 'not-found') return text('mediaErrorHttp', ['404']);
    if (error?.code === 'network' || error?.code === 'missing-segment') return text('mediaErrorNetwork');
    if (error?.code === 'playlist') return text('mediaErrorPlaylist');
    if (error?.code === 'not-ts') return text('mediaErrorNotTs');
    if (error?.code === 'bad-data') return text('mediaErrorBadData');
    if (error?.code === 'remux') return text('mediaErrorRemux');
    if (error?.code === 'unsupported') return text('mediaErrorUnsupported');
    if (error?.code === 'picker') return text('mediaErrorPicker');
    if (error?.code === 'tab') return text('mediaErrorTab');
    if (error?.code === 'write') return text('mediaErrorGeneric', [error.detail || 'write']);
    return text('mediaErrorGeneric', [error?.message || error || '']);
  }

  function finishJob(state) {
    const total = state.segments.length;
    const written = state.nextWrite;
    pauseButton.hidden = true;
    resumeButton.hidden = true;
    cancelButton.hidden = true;
    retryButton.hidden = true;
    if (state.done) {
      progressBar.style.width = '100%';
      progress.setAttribute('aria-valuenow', '100');
      jobNote.textContent = state.separateAudio
        ? `${text('mediaCompleteNote')} ${text('mediaSeparateAudio')}`
        : text('mediaCompleteNote');
      setStatus(text('mediaStatusComplete', [written, core.formatBytes(state.bytesWritten)]), 'ok');
    } else if (state.canceled) {
      jobNote.textContent = text('mediaPartialNote');
      setStatus(text('mediaStatusCanceled'), 'error');
      retryButton.hidden = written === 0 || !state.closed;
    } else {
      const message = errorMessage(state.error);
      jobNote.textContent = `${message} ${written ? text('mediaPartialNote') : ''}`.trim();
      setStatus(written ? text('mediaStatusPartial', [written, total]) : message, 'error');
      // A network failure before the first segment is still retryable: the
      // signed playlist may have been refreshed or the connection restored.
      // Without a committed file there is nothing safe to continue.
      retryButton.hidden = !state.closed;
    }
    updateJob(state, true);
  }

  async function installHeaderRules(state) {
    if (!chrome.declarativeNetRequest?.updateSessionRules) return;
    let current = null;
    try { current = await chrome.tabs.getCurrent(); }
    catch { /* Fall back to the active tab below. */ }
    if (!current) {
      try { [current] = await chrome.tabs.query({ active: true, currentWindow: true }); }
      catch { /* No tab id means header rules are skipped. */ }
    }
    if (!current?.id) return;
    let page;
    try { page = new URL(state.pageUrl); }
    catch { return; }
    if (page.protocol !== 'http:' && page.protocol !== 'https:') return;
    const hosts = new Set();
    const sample = [...state.segments.slice(state.nextWrite, state.nextWrite + 12), ...state.segments.slice(0, 4)];
    for (const value of [state.sourceUrl, state.media.playlistUrl, ...sample.map(segment => segment.url),
      ...sample.map(segment => segment.map?.url).filter(Boolean),
      ...sample.map(segment => segment.key?.url).filter(Boolean)]) {
      try { hosts.add(new URL(value).hostname); } catch { /* Skip malformed URLs. */ }
    }
    if (!hosts.size) return;
    const base = 910000 + ((current.id % 4000) * 2);
    const rule = {
      id: base,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'origin', operation: 'set', value: page.origin },
          { header: 'referer', operation: 'set', value: page.href },
        ],
      },
      condition: { tabIds: [current.id], requestDomains: [...hosts].slice(0, 20) },
    };
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [base], addRules: [rule] });
      headerRuleIds = [base];
    } catch {
      try {
        rule.action.requestHeaders = [{ header: 'referer', operation: 'set', value: page.href }];
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [base], addRules: [rule] });
        headerRuleIds = [base];
      } catch { headerRuleIds = []; }
    }
  }

  async function removeHeaderRules() {
    if (!headerRuleIds.length || !chrome.declarativeNetRequest?.updateSessionRules) return;
    const ids = headerRuleIds;
    headerRuleIds = [];
    try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids }); }
    catch { /* Session rules disappear when the browser restarts. */ }
  }

  async function closeWritable(state) {
    if (!state.writable || state.closed) return;
    const writable = state.writable;
    try {
      // Drop bytes of a segment that was only partly written, so the file
      // ends on a segment boundary and a retry can continue cleanly.
      if (state.bytesWritten > state.committedBytes) {
        await writable.truncate(state.committedBytes);
        state.bytesWritten = state.committedBytes;
      }
    } catch { /* Keep what was written; close still commits it. */ }
    try {
      await writable.close();
      state.closed = true;
    } catch (error) {
      state.closed = false;
      try { await writable.abort(); } catch { /* Already released. */ }
      throw new MediaError('write', error?.message);
    } finally {
      state.writable = null;
    }
  }

  async function runState(state, resume = false) {
    job = state;
    state.startedAt = Date.now();
    state.waiters = { space: [], chunk: [] };
    state.controllers = new Set();
    state.buffer.clear();
    state.stop = false;
    state.error = null;
    state.canceled = false;
    state.done = false;
    state.paused = false;
    state.authFailed = false;
    state.nextFetch = state.nextWrite;
    state.total = state.segments.length;
    try {
      if (resume) {
        state.writable = await state.handle.createWritable({ keepExistingData: true });
        state.closed = false;
        // Continue after the last whole segment that reached the file.
        await state.writable.truncate(state.committedBytes);
        await state.writable.seek(state.committedBytes);
        state.bytesWritten = state.committedBytes;
        if (state.format === 'mp4' && !state.isFmp4) {
          state.remuxer = createRemuxer();
          state.wroteInit = state.committedBytes > 0;
        }
      }
      state.runStartBytes = state.bytesWritten;
      renderJob(state);
      await installHeaderRules(state);
      await runWorkers(state);
      state.done = !state.canceled && state.nextWrite >= state.segments.length;
    } catch (error) {
      if (!(error instanceof MediaError && error.code === 'canceled') || !state.canceled) state.error ||= error;
    }
    try {
      // Always close: a FileSystemWritableFileStream only keeps its data
      // after close(), including for a stopped or failed download.
      await closeWritable(state);
    } catch (error) {
      state.done = false;
      state.error ||= error;
    }
    try {
      finishJob(state);
    } finally {
      await removeHeaderRules();
      job = null;
      lastJob = state;
    }
  }

  async function startJob(preparedNow, handle, format) {
    if (job) return;
    let writable;
    try { writable = await handle.createWritable({ keepExistingData: false }); }
    catch (error) { throw new MediaError('write', error?.message); }
    const state = {
      media: { ...preparedNow.media },
      handle,
      writable,
      closed: false,
      format,
      isFmp4: preparedNow.isFmp4,
      segments: preparedNow.segments.map(segment => ({ ...segment })),
      variant: preparedNow.variant || null,
      separateAudio: !!preparedNow.separateAudio,
      extraQuery: preparedNow.extraQuery,
      expiresAt: preparedNow.expiresAt,
      sourceUrl: preparedNow.sourceUrl,
      pageUrl: preparedNow.media.frameUrl || preparedNow.media.pageUrl,
      tabId,
      nextFetch: 0,
      nextWrite: 0,
      segmentsWritten: 0,
      bytesWritten: 0,
      committedBytes: 0,
      total: preparedNow.segments.length,
      // Room for workers to run ahead of one slow segment; the writer still
      // writes strictly in order.
      maxBuffer: 24,
      unextendedExpiry: 0,
      route: 'page',
      routeMisses: 0,
      buffer: new Map(),
      waiters: { space: [], chunk: [] },
      controllers: new Set(),
      keys: new Map(),
      maps: new Map(),
      lastMapKey: '',
      remuxer: format === 'mp4' && !preparedNow.isFmp4 ? createRemuxer() : null,
      wroteInit: false,
      paused: false,
      stop: false,
      canceled: false,
      done: false,
      error: null,
      authFailed: false,
      lastRefresh: 0,
      refreshing: null,
      refreshCount: 0,
    };
    await runState(state, false);
  }

  async function resumeJob() {
    const state = lastJob;
    if (!state || job) return;
    try {
      await runState(state, true);
    } catch (error) {
      reportError(error);
    }
  }

  function reportError(error) {
    const message = errorMessage(error);
    setStatus(message, 'error');
  }

  pauseButton.addEventListener('click', () => {
    if (!job) return;
    job.paused = true;
    pauseButton.hidden = true;
    resumeButton.hidden = false;
    setStatus(text('mediaPause'));
  });
  resumeButton.addEventListener('click', () => {
    if (!job) return;
    job.paused = false;
    pauseButton.hidden = false;
    resumeButton.hidden = true;
    wake(job, 'space');
    wake(job, 'chunk');
    setStatus(text('mediaStatusDownloading'));
  });
  cancelButton.addEventListener('click', () => {
    if (!job) return;
    if (!confirm(text('mediaCancelConfirm'))) return;
    job.canceled = true;
    job.stop = true;
    for (const controller of job.controllers) controller.abort();
    wake(job, 'space');
    wake(job, 'chunk');
    cancelButton.disabled = true;
    setStatus(text('mediaStatusCanceled'), 'error');
  });
  retryButton.addEventListener('click', () => { resumeJob().catch(reportError); });
  window.addEventListener('beforeunload', event => {
    if (!job) return;
    event.preventDefault();
    event.returnValue = '';
  });

  applyStaticI18n();
  loadMedia().catch(reportError);
})();
