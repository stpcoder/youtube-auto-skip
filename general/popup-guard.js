(() => {
  'use strict';
  const key = Symbol.for('yas.general.popup');
  if (window[key]) return;
  const policy = globalThis.__YAS_GENERAL_POLICY_V3__;
  const hosts = new Set(globalThis.__YAS_GENERAL_DATA_V3__.popupHosts);
  const sitePopupRules = globalThis.__YAS_GENERAL_SITE_RULES_V3__ || [];
  const blockScriptedPopups = sitePopupRules.some(rule => rule.blockScriptedPopups && policy.domainRule(location.hostname || new URL(location.href).hostname, rule.domains));
  const popupMatch = policy.popupMatcher(globalThis.__YAS_GENERAL_POPUP_RULES_V3__ || [], hosts);
  const nativeOpen = window.open;
  // Wait for the isolated script's preferences; a paused site must stay paused during startup.
  const stats = { version: '3.0.4', blockedOpen: 0, blockedLinks: 0, strippedPlayerAds: 0, enabled: false };
  let received = false;
  window[key] = stats;
  const publish = () => { if (document.documentElement) document.documentElement.dataset.yasPopupStatus = JSON.stringify(stats); };

  // Player ad settings are read while the page is parsed, usually before the
  // isolated script reports the site preference. Remember a paused site so the
  // first parse can respect it; everything else is assumed enabled until told.
  const PAUSED_KEY = '__yas_general_paused';
  const pausedEarlier = (() => { try { return localStorage.getItem(PAUSED_KEY) === '1'; } catch { return false; } })();
  const shouldStripPlayerAds = () => received ? stats.enabled : !pausedEarlier;

  // Kernel Video Sharing (KVS) players take their ad configuration from the
  // `flashvars` object passed to kt_player(): VAST pre/post-rolls and click
  // layers that swallow the first clicks on the video. Only `adv_*` keys are
  // advertising; the video, poster and player settings are left untouched.
  const pendingPlayerVars = new Set();
  const isKvsVars = value => value && typeof value === 'object' &&
    ('license_code' in value || 'video_url' in value || 'video_id' in value) &&
    Object.keys(value).some(name => name.startsWith('adv_'));
  function stripPlayerAds(value) {
    if (!isKvsVars(value)) return value;
    if (!shouldStripPlayerAds()) { pendingPlayerVars.add(value); return value; }
    for (const name of Object.keys(value)) {
      if (name.startsWith('adv_')) { try { delete value[name]; } catch { /* Frozen object. */ } }
    }
    stats.strippedPlayerAds++; publish();
    return value;
  }
  function installPlayerHooks() {
    let flashvars;
    let player;
    const define = (name, get, set) => {
      const existing = Object.getOwnPropertyDescriptor(window, name);
      if (existing && !existing.configurable) return;
      try { Object.defineProperty(window, name, { configurable: true, enumerable: true, get, set }); } catch { /* Keep the page working. */ }
    };
    if (!Object.prototype.hasOwnProperty.call(window, 'flashvars')) {
      define('flashvars', () => flashvars, value => { flashvars = stripPlayerAds(value); });
    }
    if (!Object.prototype.hasOwnProperty.call(window, 'kt_player')) {
      define('kt_player', () => player, value => {
        if (typeof value !== 'function') { player = value; return; }
        const original = value;
        player = function(...args) {
          for (const argument of args) stripPlayerAds(argument);
          return Reflect.apply(original, this, args);
        };
        try { Object.defineProperty(player, 'name', { value: original.name }); } catch { /* Cosmetic only. */ }
      });
    }
  }
  installPlayerHooks();

  window.addEventListener('message', e => {
    if (e.source === window && e.data?.type === 'YAS_GENERAL_STATE' && typeof e.data.enabled === 'boolean') {
      stats.enabled = e.data.enabled;
      received = true;
      try {
        if (stats.enabled) localStorage.removeItem(PAUSED_KEY);
        else localStorage.setItem(PAUSED_KEY, '1');
      } catch { /* Storage can be unavailable in sandboxed frames. */ }
      if (stats.enabled) for (const value of pendingPlayerVars) stripPlayerAds(value);
      pendingPlayerVars.clear();
      publish();
    }
  });
  // The recu.me player response can contain a delayed sign-in redirect.
  // Leave every other timer (and the native timer handle) untouched.
  if (location.hostname === 'recu.me') {
    const nativeSetTimeout = window.setTimeout;
    window.setTimeout = function(callback, delay, ...args) {
      if (stats.enabled && typeof callback === 'function' &&
          /^\s*function\s*\(\s*\)\s*\{\s*window\.location\s*=\s*(['"])\/account\/signin\?url=[A-Za-z0-9_%=+\/-]+\1\s*;?\s*\}\s*$/.test(Function.prototype.toString.call(callback))) {
        return Reflect.apply(nativeSetTimeout, this, [() => {}, delay, ...args]);
      }
      return Reflect.apply(nativeSetTimeout, this, [callback, delay, ...args]);
    };
  }

  function blockOpen(url) {
    return stats.enabled && (blockScriptedPopups || popupMatch(url, location.href));
  }
  function guardedOpen(original) {
    return function(...args) {
      if (blockOpen(args[0])) { stats.blockedOpen++; publish(); return null; }
      // Do not coerce object arguments twice or alter target/features/return value.
      return Reflect.apply(original, this, args);
    };
  }
  window.open = guardedOpen(nativeOpen);

  // A link that opens a new browsing context when activated.
  const opensNewContext = (anchor, event) => {
    const target = String(anchor.target || '').toLowerCase();
    return (target && !['_self', '_top', '_parent'].includes(target)) ||
      !!(event && (event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1));
  };
  const isLink = node => !!node && typeof node === 'object' && typeof node.href === 'string' && node.href &&
    /^(?:A|AREA)$/i.test(node.tagName || '');
  // Popunder scripts create an <a target="_blank"> that is never attached to
  // the document and call click() on it, so no document listener sees it.
  // Programmatic activation is never a user's own click on that link.
  function blockScriptedLink(anchor) {
    if (!stats.enabled || !isLink(anchor) || !opensNewContext(anchor, null)) return false;
    return popupMatch(anchor.href, location.href) || blockScriptedPopups;
  }
  function guardRealm(realm) {
    const elementPrototype = realm?.HTMLElement?.prototype;
    if (elementPrototype && !elementPrototype.click[key]) {
      const nativeClick = elementPrototype.click;
      const click = function() {
        if (blockScriptedLink(this)) { stats.blockedLinks++; publish(); return undefined; }
        return Reflect.apply(nativeClick, this, arguments);
      };
      click[key] = true;
      try { Object.defineProperty(elementPrototype, 'click', { ...Object.getOwnPropertyDescriptor(elementPrototype, 'click'), value: click }); } catch { /* Leave native. */ }
    }
    const targetPrototype = realm?.EventTarget?.prototype;
    if (targetPrototype && !targetPrototype.dispatchEvent[key]) {
      const nativeDispatch = targetPrototype.dispatchEvent;
      const dispatchEvent = function(event) {
        if (event && event.type === 'click' && blockScriptedLink(this)) { stats.blockedLinks++; publish(); return false; }
        return Reflect.apply(nativeDispatch, this, arguments);
      };
      dispatchEvent[key] = true;
      try { Object.defineProperty(targetPrototype, 'dispatchEvent', { ...Object.getOwnPropertyDescriptor(targetPrototype, 'dispatchEvent'), value: dispatchEvent }); } catch { /* Leave native. */ }
    }
  }
  guardRealm(window);

  // A fresh same-origin frame has untouched window.open/click. Ad scripts take
  // them from an about:blank iframe to escape the page's guard, so guard every
  // same-origin child window as soon as the page can reach it.
  const guardedWindows = new WeakSet([window]);
  function guardWindow(child) {
    if (!child || guardedWindows.has(child)) return;
    try {
      // Throws for cross-origin frames, which have their own content script.
      if (typeof child.open !== 'function') return;
      guardedWindows.add(child);
      if (!child.open[key]) {
        const open = guardedOpen(child.open);
        open[key] = true;
        child.open = open;
      }
      guardRealm(child);
    } catch { /* Cross-origin or already gone. */ }
  }
  for (const name of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
    const prototype = window[name]?.prototype;
    if (!prototype) continue;
    for (const property of ['contentWindow', 'contentDocument']) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
      if (!descriptor?.get || !descriptor.configurable) continue;
      const nativeGet = descriptor.get;
      try {
        Object.defineProperty(prototype, property, {
          ...descriptor,
          get() {
            const value = Reflect.apply(nativeGet, this, []);
            guardWindow(property === 'contentWindow' ? value : value?.defaultView);
            return value;
          },
        });
      } catch { /* Leave native. */ }
    }
  }

  document.addEventListener('click', event => {
    if (!stats.enabled || event.defaultPrevented) return;
    const anchor = event.target?.closest?.('a[href]');
    if (anchor && opensNewContext(anchor, event) &&
        (popupMatch(anchor.href, location.href) || (blockScriptedPopups && event.isTrusted === false))) {
      event.preventDefault(); event.stopImmediatePropagation(); stats.blockedLinks++; publish();
    }
  }, true);
  publish();
})();
