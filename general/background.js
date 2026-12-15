'use strict';
importScripts('general/rule-data.js', 'general/policy.js');
const generalPolicy = globalThis.__YAS_GENERAL_POLICY_V3__;
const popupAdHosts = new Set(globalThis.__YAS_GENERAL_DATA_V3__.popupHosts);
const popupMatch = generalPolicy.popupMatcher(globalThis.__YAS_GENERAL_POPUP_RULES_V3__ || [], popupAdHosts);
const createdPopupTabs = new Map();
let generalSettings = { globalEnabled: false, disabledSites: [] }, generalSync = Promise.resolve();

function syncGeneralRules() {
  generalSync = generalSync.catch(() => {}).then(async () => {
    generalSettings = await chrome.storage.local.get({ globalEnabled: true, disabledSites: [], siteFeatures: {} });
    const old = await chrome.declarativeNetRequest.getDynamicRules();
    const exceptions = generalPolicy.networkExceptions(generalSettings);
    if (exceptions.length > 500) throw Error('Too many site exceptions');
    const addRules = generalSettings.globalEnabled ? exceptions.map(({domain, excluded}, i) => ({
      id: 1000000 + i, priority: 100000,
      action: { type: 'allowAllRequests' },
      condition: { requestDomains: [domain], ...(excluded.length ? { excludedRequestDomains: excluded } : {}), resourceTypes: ['main_frame', 'sub_frame'] },
    })) : [];
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old.filter(r => r.id >= 1000000 && r.id < 1001000).map(r => r.id), addRules });
    await chrome.declarativeNetRequest.updateEnabledRulesets({
      enableRulesetIds: generalSettings.globalEnabled ? ['general_ads'] : [],
      disableRulesetIds: generalSettings.globalEnabled ? [] : ['general_ads'],
    });
    await chrome.storage.local.remove('generalError');
  }).catch(async error => {
    await chrome.storage.local.set({ generalError: String(error.message || error) });
  });
  return generalSync;
}
chrome.runtime.onInstalled.addListener(syncGeneralRules);
chrome.runtime.onStartup.addListener(syncGeneralRules);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.globalEnabled || changes.disabledSites || changes.siteFeatures)) syncGeneralRules();
});
syncGeneralRules();

function tabHost(tab) {
  try { return new URL(tab.url).hostname; } catch { return ''; }
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (typeof message?.type === 'string' && message.type.startsWith('YAS_MEDIA_')) {
    return handleMediaMessage(message, sender, reply);
  }
  if (!Number.isInteger(sender.tab?.id) ||
      !/^https?:\/\//.test(sender.url || '')) return false;
  if (message?.type === 'YAS_FRAME_CONTEXT') {
    reply({ host: tabHost(sender.tab) }); return false;
  }
  if (message?.type === 'YAS_AD_CANDIDATES' && Array.isArray(message.urls) && message.urls.length <= 300 && message.urls.every(u => typeof u === 'string' && u.length <= 4096)) {
    generalSync.then(() => reply({ matches: generalPolicy.features(tabHost(sender.tab), generalSettings).banners ? message.urls.filter(url => popupMatch(url, sender.url)) : [] })).catch(() => reply({ matches: [] }));
    return true;
  }
  if (message?.type !== 'YAS_GENERAL_CSS' || typeof message.css !== 'string' ||
      message.css.length > 2000000 || typeof message.remove !== 'boolean') return false;
  const details = { target: { tabId: sender.tab.id, frameIds: [sender.frameId] }, css: message.css, origin: 'USER' };
  const operation = message.remove ? chrome.scripting.removeCSS(details) : chrome.scripting.insertCSS(details);
  operation.then(() => reply({ ok: true }), e => reply({ ok: false, error: String(e.message || e) }));
  return true;
});

async function closeAdPopup(tabId, url) {
  const popup = createdPopupTabs.get(tabId);
  if (!popup || Date.now() - popup.created > 10000) { createdPopupTabs.delete(tabId); return; }
  await popup.ready;
  await generalSync;
  if (createdPopupTabs.get(tabId) !== popup) return;
  if (!generalPolicy.features(popup.sourceHost, generalSettings).popups || !popupMatch(url, popup.sourceURL)) return;
  createdPopupTabs.delete(tabId);
  try { await chrome.tabs.remove(tabId); } catch { /* Already closed by the user. */ }
}
chrome.webNavigation.onCreatedNavigationTarget.addListener(async details => {
  const popup = { created: Date.now(), sourceHost: '', sourceURL: '', ready: null };
  createdPopupTabs.set(details.tabId, popup);
  if (createdPopupTabs.size > 256) createdPopupTabs.delete(createdPopupTabs.keys().next().value);
  popup.ready = (async () => {
    await generalSync;
    const source = await chrome.tabs.get(details.sourceTabId);
    popup.sourceHost = tabHost(source); popup.sourceURL = source.url;
  })();
  try {
    await popup.ready;
    await closeAdPopup(details.tabId, details.url);
    setTimeout(() => { if (createdPopupTabs.get(details.tabId) === popup) createdPopupTabs.delete(details.tabId); }, 10000);
  } catch { if (createdPopupTabs.get(details.tabId) === popup) createdPopupTabs.delete(details.tabId); }
});
chrome.webNavigation.onBeforeNavigate.addListener(details => {
  if (details.frameId === 0 && createdPopupTabs.has(details.tabId)) closeAdPopup(details.tabId, details.url).catch(() => createdPopupTabs.delete(details.tabId));
});
chrome.webNavigation.onCommitted.addListener(details => {
  // Once a legitimate destination is loaded, never close that tab later.
  const popup = createdPopupTabs.get(details.tabId);
  if (details.frameId === 0 && popup) popup.ready.then(() => {
    if (createdPopupTabs.get(details.tabId) === popup && !popupMatch(details.url, popup.sourceURL)) createdPopupTabs.delete(details.tabId);
  }).catch(() => createdPopupTabs.delete(details.tabId));
});
chrome.tabs.onRemoved.addListener(tabId => {
  createdPopupTabs.delete(tabId);
  cleanupTabMedia(tabId).catch(() => {});
});

// Media capture: content scripts report HLS data; the download page reads it by
// source tab. Signed URLs stay in session storage and never leave the browser.
const MEDIA_LIMIT = 8;
const mediaPageUrl = () => chrome.runtime.getURL('general/download.html');
const mediaStoreKey = tabId => `media:${tabId}`;
const mediaPageKey = tabId => `mediapage:${tabId}`;

function mediaText(value, max) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}
function mediaUrl(value) {
  return typeof value === 'string' && value.length <= 8192 && /^https?:\/\//.test(value) ? value : '';
}
function normalizeMedia(raw, frameId) {  if (!raw || typeof raw !== 'object') return null;
  const playlistUrl = mediaUrl(raw.playlistUrl);
  if (!playlistUrl) return null;
  const duration = Number(raw.duration);
  return {
    id: mediaText(raw.id, 400) || playlistUrl.slice(0, 400),
    playlistUrl,
    segmentTemplate: mediaUrl(raw.segmentTemplate) || '',
    apiUrl: mediaUrl(raw.apiUrl) || '',
    title: mediaText(raw.title, 200),
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    pageUrl: mediaUrl(raw.pageUrl) || '',
    frameUrl: mediaUrl(raw.frameUrl) || '',
    host: mediaText(raw.host, 255),
    detectedAt: Number(raw.detectedAt) || Date.now(),
    updatedAt: Date.now(),
    frameId: Number.isInteger(frameId) && frameId >= 0 ? frameId : 0,
  };
}
async function readTabMedia(tabId) {
  try {
    const key = mediaStoreKey(tabId);
    const stored = await chrome.storage.session.get(key);
    return Array.isArray(stored[key]) ? stored[key].filter(item => item && mediaUrl(item.playlistUrl)) : [];
  } catch {
    return [];
  }
}
// Reports from several frames arrive together; serialize the read-modify-write
// of a tab's list so one report cannot overwrite another.
const mediaLocks = new Map();
function withTabMedia(tabId, task) {
  const previous = mediaLocks.get(tabId) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  const tail = next.catch(() => {});
  mediaLocks.set(tabId, tail);
  tail.then(() => { if (mediaLocks.get(tabId) === tail) mediaLocks.delete(tabId); });
  return next;
}
async function writeTabMedia(tabId, list) {
  await chrome.storage.session.set({ [mediaStoreKey(tabId)]: list.slice(0, MEDIA_LIMIT) });
}
async function cleanupTabMedia(tabId) {
  // A closed download page may leave its Referer/Origin session rule behind.
  if (chrome.declarativeNetRequest?.updateSessionRules) {
    const ruleId = 910000 + ((tabId % 4000) * 2);
    chrome.declarativeNetRequest.getSessionRules().then(rules => {
      const stale = rules.filter(rule => rule.id === ruleId && rule.condition?.tabIds?.includes(tabId)).map(rule => rule.id);
      if (stale.length) return chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
    }).catch(() => {});
  }
  const all = await chrome.storage.session.get(null);
  const keys = [`media:${tabId}`, `mediapage:${tabId}`];
  for (const [key, value] of Object.entries(all || {})) {
    if (key.startsWith('mediapage:') && value === tabId) keys.push(key);
  }
  await chrome.storage.session.remove(keys);
}
function broadcastTabMedia(tabId, list) {
  chrome.tabs.sendMessage(tabId, { type: 'YAS_MEDIA_STATE', media: list }).catch(() => {});
}
async function reportTabMedia(tabId, raw, frameId) {
  const media = normalizeMedia(raw, frameId);
  if (!media) return null;
  return withTabMedia(tabId, async () => {
  const list = await readTabMedia(tabId);
  const index = list.findIndex(item => item.id === media.id);
  if (index >= 0) list[index] = { ...list[index], ...media };
  else list.unshift(media);
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  await writeTabMedia(tabId, list);
  broadcastTabMedia(tabId, list.slice(0, MEDIA_LIMIT));
  return media;
  });
}
async function snapshotTabMedia(tabId) {
  let frames = [];
  try { frames = await chrome.webNavigation.getAllFrames({ tabId }) || []; }
  catch { frames = []; }
  const ids = frames.length ? [...new Set(frames.map(frame => frame.frameId))] : [0];
  const found = [];
  for (const frameId of ids.slice(0, 30)) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, { type: 'YAS_MEDIA_SNAPSHOT' }, { frameId });
      if (Array.isArray(response?.media)) {
        for (const item of response.media) {
          const media = normalizeMedia(item, frameId);
          if (media) found.push(media);
        }
      }
    } catch { /* That frame has no media content script. */ }
  }
  if (!found.length) return [];
  return withTabMedia(tabId, async () => {
  const list = await readTabMedia(tabId);
  for (const media of found) {
    const index = list.findIndex(item => item.id === media.id);
    if (index >= 0) list[index] = { ...list[index], ...media };
    else list.unshift(media);
  }
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  await writeTabMedia(tabId, list);
  return list.slice(0, MEDIA_LIMIT);
  });
}
async function openMediaPage(sourceTabId) {
  let source;
  try { source = await chrome.tabs.get(sourceTabId); }
  catch { return { ok: false, reason: 'tab' }; }
  const pageKey = mediaPageKey(sourceTabId);
  try {
    const stored = await chrome.storage.session.get(pageKey);
    const existing = stored[pageKey];
    if (Number.isInteger(existing) && existing > 0) {
      const tab = await chrome.tabs.update(existing, { active: true });
      if (Number.isInteger(tab?.windowId)) {
        try { await chrome.windows.update(tab.windowId, { focused: true }); } catch { /* Window may be gone. */ }
      }
      return { ok: true, tabId: existing };
    }
  } catch {
    await chrome.storage.session.remove(pageKey).catch(() => {});
  }
  try {
    const created = await chrome.tabs.create({
      url: `${mediaPageUrl()}?tab=${sourceTabId}`,
      index: Number.isInteger(source.index) ? source.index + 1 : undefined,
      openerTabId: sourceTabId,
      // Without the source window, the tab follows the last focused window and
      // Chrome rejects openerTabId when the two differ.
      ...(Number.isInteger(source.windowId) ? { windowId: source.windowId } : {}),
    });
    return { ok: true, tabId: created.id };
  } catch (error) {
    // A closed window or a moved tab can still fail; open the page anyway.
    try {
      const created = await chrome.tabs.create({ url: `${mediaPageUrl()}?tab=${sourceTabId}` });
      return { ok: true, tabId: created.id };
    } catch {
      return { ok: false, reason: String(error?.message || error) };
    }
  }
}
function isMediaDownloadPage(sender) {
  return typeof sender.url === 'string' && sender.url.startsWith(mediaPageUrl());
}
function handleMediaMessage(message, sender, reply) {
  if (sender.id !== chrome.runtime.id || typeof message?.type !== 'string' ||
      !message.type.startsWith('YAS_MEDIA_')) return false;
  const tabId = Number(sender.tab?.id);
  if (message.type === 'YAS_MEDIA_REPORT') {
    if (!Number.isInteger(tabId) || tabId < 1) { reply({ ok: false }); return false; }
    reportTabMedia(tabId, message.media, sender.frameId)
      .then(media => reply({ ok: !!media }), () => reply({ ok: false }));
    return true;
  }
  if (message.type === 'YAS_MEDIA_STATE_REQUEST') {
    if (!Number.isInteger(tabId) || tabId < 1) { reply({ media: [] }); return false; }
    readTabMedia(tabId).then(media => reply({ media }), () => reply({ media: [] }));
    return true;
  }
  if (message.type === 'YAS_MEDIA_OPEN') {
    if (!Number.isInteger(tabId) || tabId < 1) { reply({ ok: false, reason: 'tab' }); return false; }
    openMediaPage(tabId).then(reply, error => reply({ ok: false, reason: String(error?.message || error) }));
    return true;
  }
  if (message.type === 'YAS_MEDIA_GET') {
    if (!isMediaDownloadPage(sender) || !Number.isInteger(message.tabId) || message.tabId < 1) {
      reply({ media: [] });
      return false;
    }
    (async () => {
      let media = await readTabMedia(message.tabId);
      if (!media.length) media = await snapshotTabMedia(message.tabId);
      reply({ media });
    })().catch(() => reply({ media: [] }));
    return true;
  }
  if (message.type === 'YAS_MEDIA_REGISTER') {
    if (!isMediaDownloadPage(sender) || !Number.isInteger(tabId) ||
        !Number.isInteger(message.sourceTabId) || message.sourceTabId < 1) {
      reply({ ok: false });
      return false;
    }
    chrome.storage.session.set({ [mediaPageKey(message.sourceTabId)]: tabId })
      .then(() => reply({ ok: true }), () => reply({ ok: false }));
    return true;
  }
  return false;
}
