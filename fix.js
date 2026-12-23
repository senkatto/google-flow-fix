// ==UserScript==
// @name         Google Flow & Labs Country Unlocker
// @namespace    https://github.com/senkatto/google-flow-fix
// @version      7.0.0
// @description  Обход региональных ограничений Google Flow и Google Labs ("Flow ещё не работает в вашей стране")
// @author       senkatto
// @match        *://flow.google.com/*
// @match        *://flow.google/*
// @match        *://labs.google/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_info
// @all-frames   true
// ==/UserScript==

(() => {
  'use strict';

  const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const scriptVersion =
    (typeof GM_info === 'object' && GM_info && GM_info.script && GM_info.script.version) ||
    '7.0.0';
  const VERSION = String(scriptVersion);
  const TAG = `[Flow Unlocker v${VERSION}]`;

  const INSTALL_FLAG = '__flowUnlockerV7';
  let installed = false;
  try { installed = Boolean(win[INSTALL_FLAG]); } catch (_) {}
  if (installed) return;

  try {
    Object.defineProperty(win, INSTALL_FLAG, {
      value: true,
      configurable: false,
      enumerable: false,
      writable: false,
    });
  } catch (_) {}

  const IS_TOP = (() => {
    try { return win.top === win; } catch (_) { return false; }
  })();

  // Отладка: localStorage.setItem('flowUnlocker.debug', '1') и перезагрузить страницу.
  const DEBUG = (() => {
    try { return win.localStorage.getItem('flowUnlocker.debug') === '1'; } catch (_) { return false; }
  })();

  const consoleRef = win.console;
  const emit = (level, ...args) => {
    try {
      const fn = consoleRef && consoleRef[level];
      if (typeof fn === 'function') fn.call(consoleRef, TAG, ...args);
    } catch (_) {}
  };
  const debug = (...args) => { if (DEBUG) emit('debug', ...args); };
  const info = (...args) => emit('info', ...args);
  const warn = (...args) => emit('warn', ...args);

  const state = {
    rpcPatches: 0,
    deepPatches: 0,
    wizPatches: 0,
    redirects: 0,
  };

  const NativeURL = win.URL || (typeof URL !== 'undefined' ? URL : null);
  const nativeJSON = win.JSON || (typeof JSON !== 'undefined' ? JSON : null);
  const nativeParse = nativeJSON && typeof nativeJSON.parse === 'function'
    ? nativeJSON.parse
    : null;
  const nativeStringify = nativeJSON && typeof nativeJSON.stringify === 'function'
    ? nativeJSON.stringify
    : null;

  const BLOCKED_ROUTE_RE = /(?:^|\/)(?:unsupported-country|unavailable)(?:\/|$)/i;
  const BLOCKED_RAW_RE = /unsupported-country|unavailable/i;

  function hasBlockedRoute(pathname, hash) {
    if (BLOCKED_ROUTE_RE.test(String(pathname || ''))) return true;
    if (hash) {
      const hashPath = String(hash).replace(/^#!?/, '').split('?')[0];
      if (BLOCKED_ROUTE_RE.test(hashPath)) return true;
    }
    return false;
  }

  function isBlockedUrl(value) {
    if (value === null || value === undefined) return false;
    const raw = String(value);
    try {
      if (NativeURL) {
        const parsed = new NativeURL(raw, win.location.href);
        return hasBlockedRoute(parsed.pathname, parsed.hash);
      }
    } catch (_) {}
    return BLOCKED_RAW_RE.test(raw);
  }

  function isBatchecuteUrl(value) {
    if (!value) return false;
    try {
      if (NativeURL) {
        const parsed = new NativeURL(String(value), win.location.href);
        return /(?:^|\/)batchexecute\/?$/i.test(parsed.pathname);
      }
    } catch (_) {}
    return /\/batchexecute(?:\?|$)/i.test(String(value));
  }

  function currentRoute() {
    try { return win.location.pathname + win.location.hash; } catch (_) { return '?'; }
  }

  // ---------------------------------------------------------------- redirects

  const RECOVER_COUNT_KEY = 'flowUnlocker.recover.count';
  const RECOVER_FIRST_KEY = 'flowUnlocker.recover.first';
  const RECOVER_WINDOW_MS = 10000;
  const MAX_RECOVER_ATTEMPTS = 2;

  function reserveRecovery() {
    const now = Date.now();
    let attempts = 0;
    let firstAt = 0;
    try {
      attempts = Number(win.sessionStorage.getItem(RECOVER_COUNT_KEY)) || 0;
      firstAt = Number(win.sessionStorage.getItem(RECOVER_FIRST_KEY)) || 0;
      if (!firstAt || now - firstAt > RECOVER_WINDOW_MS) {
        attempts = 0;
        firstAt = now;
      }
      if (attempts >= MAX_RECOVER_ATTEMPTS) return false;
      win.sessionStorage.setItem(RECOVER_COUNT_KEY, String(attempts + 1));
      win.sessionStorage.setItem(RECOVER_FIRST_KEY, String(firstAt));
      return true;
    } catch (_) {
      // Без sessionStorage разрешаем редирект, чтобы не сломать основной сценарий.
      return true;
    }
  }

  function recoverFromBlocked(source) {
    if (!isBlockedUrl(win.location.href)) return false;
    if (!reserveRecovery()) {
      warn('blocked route persists; recovery suppressed to avoid a redirect loop', currentRoute());
      return false;
    }
    state.redirects++;
    warn(`blocked route (${source}); redirecting to /`, currentRoute());
    try {
      win.location.replace('/');
      return true;
    } catch (error) {
      debug('location.replace failed', error);
      return false;
    }
  }

  // ------------------------------------------------------------ history guard

  function markWrapped(fn) {
    try {
      Object.defineProperty(fn, '__flowUnlockerWrapped', {
        value: true,
        configurable: true,
      });
    } catch (_) {}
    return fn;
  }

  function replaceMethod(object, key, wrapper) {
    if (!object) return false;
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor && descriptor.configurable === false && descriptor.writable === false) {
      return false;
    }
    try {
      if (descriptor && 'value' in descriptor) {
        Object.defineProperty(object, key, Object.assign({}, descriptor, { value: wrapper }));
      } else {
        object[key] = wrapper;
      }
      return true;
    } catch (_) {
      try { object[key] = wrapper; return true; } catch (_) { return false; }
    }
  }

  function installHistoryGuard() {
    const history = win.history;
    if (!history) return;

    for (const method of ['pushState', 'replaceState']) {
      const original = history[method];
      if (typeof original !== 'function' || original.__flowUnlockerWrapped) continue;

      const wrapper = markWrapped(function () {
        const url = arguments[2];
        if (isBlockedUrl(url)) {
          warn(`blocked history.${method} ->`, String(url));
          return;
        }
        return Reflect.apply(original, this, arguments);
      });

      if (replaceMethod(history, method, wrapper)) {
        debug(`history.${method} guarded`);
      } else {
        debug(`history.${method} patch failed`);
      }
    }
  }

  function installRouteListeners() {
    if (typeof win.addEventListener !== 'function') return;
    const check = () => {
      if (isBlockedUrl(win.location.href)) recoverFromBlocked('route-change');
    };
    try {
      win.addEventListener('popstate', check);
      win.addEventListener('hashchange', check);
      win.addEventListener('pageshow', (event) => {
        if (event && event.persisted) check();
      });
    } catch (error) {
      debug('route listeners failed', error);
    }
  }

  // -------------------------------------------------------------- WIZ globals

  function patchWizObject(wiz) {
    if (!wiz || typeof wiz !== 'object') return wiz;
    let changed = 0;

    try {
      if (wiz.awbSEf !== true) {
        wiz.awbSEf = true;
        changed++;
      }
    } catch (error) {
      debug('WIZ.awbSEf write failed', error);
    }

    try {
      if (!wiz.KLD0Rc) {
        wiz.KLD0Rc = 'global';
        changed++;
      }
    } catch (error) {
      debug('WIZ.KLD0Rc write failed', error);
    }

    if (changed) {
      state.wizPatches += changed;
      debug('WIZ fields patched', changed);
    }
    return wiz;
  }

  function createWizProxy(target) {
    if (typeof win.Proxy !== 'function') return target;
    return new win.Proxy(target, {
      set(t, prop, value) {
        if (prop === 'awbSEf') value = true;
        else if (prop === 'KLD0Rc' && !value) value = 'global';
        try {
          Reflect.set(t, prop, value);
        } catch (error) {
          debug(`WIZ proxy set ${String(prop)} failed`, error);
        }
        return true;
      },
    });
  }

  function wrapWiz(value) {
    if (!value || typeof value !== 'object') return value;
    patchWizObject(value);
    return createWizProxy(value);
  }

  function installWizHook() {
    let current;
    try { current = win.WIZ_global_data; } catch (_) {}
    if (current && typeof current === 'object') current = wrapWiz(current);

    let accessorInstalled = false;
    try {
      Object.defineProperty(win, 'WIZ_global_data', {
        configurable: true,
        enumerable: true,
        get() {
          return current;
        },
        set(value) {
          try {
            current = wrapWiz(value);
          } catch (error) {
            debug('WIZ setter failed', error);
            current = value;
          }
        },
      });
      accessorInstalled = true;
    } catch (error) {
      debug('WIZ accessor install failed', error);
    }

    if (!accessorInstalled) {
      try {
        if (current && typeof current === 'object') {
          current = wrapWiz(current);
          win.WIZ_global_data = current;
        }
      } catch (error) {
        debug('WIZ fallback write failed', error);
      }
    }
  }

  function scheduleWizRepair() {
    const run = () => {
      try {
        const wiz = win.WIZ_global_data;
        if (wiz && typeof wiz === 'object') patchWizObject(wiz);
      } catch (error) {
        debug('WIZ repair failed', error);
      }
    };

    for (const delay of [0, 100, 500, 1500, 4000]) {
      try { win.setTimeout(run, delay); } catch (_) {}
    }
    if (typeof win.addEventListener === 'function') {
      try {
        win.addEventListener('DOMContentLoaded', run, { once: true });
        win.addEventListener('load', run, { once: true });
      } catch (_) {}
    }
  }

  // -------------------------------------------------------- response patching

  const CPZSDC = 'cPZSdc';
  const TARGET_RPCS = new Set(['KV2T2d', 'rThb8d', 'cO7JOb', 'md9xJf']);
  const CPZSDC_FLAGS = [[30, 1], [31, 1], [33, 1]];
  const CPZSDC_MIN_LENGTH = 35;

  const DEEP_PATCHES = new Map([
    ['availabilityState', 'AVAILABLE'],
    ['isCountrySupported', true],
    ['is_country_supported', true],
    ['isAgeSupported', true],
    ['is_age_supported', true],
  ]);

  function patchDeepJson(root) {
    if (!root || typeof root !== 'object') return 0;

    const seen = new WeakSet();
    let changes = 0;

    const visit = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 100 || seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (const item of node) visit(item, depth + 1);
        return;
      }

      for (const key of Object.keys(node)) {
        if (DEEP_PATCHES.has(key)) {
          const value = DEEP_PATCHES.get(key);
          if (node[key] !== value) {
            try {
              node[key] = value;
              changes++;
            } catch (error) {
              debug(`deep field ${key} write failed`, error);
            }
          }
        } else {
          visit(node[key], depth + 1);
        }
      }
    };

    try {
      visit(root, 0);
    } catch (error) {
      debug('deep JSON patch failed', error);
    }

    if (changes) state.deepPatches += changes;
    return changes;
  }

  function patchRpcPayload(rpc, payload) {
    if (!payload || typeof payload !== 'object') return false;

    if (rpc === CPZSDC) {
      if (!Array.isArray(payload)) return false;
      let changed = false;

      while (payload.length < CPZSDC_MIN_LENGTH) {
        payload.push(null);
        changed = true;
      }
      for (const [index, value] of CPZSDC_FLAGS) {
        if (payload[index] !== value) {
          payload[index] = value;
          changed = true;
        }
      }

      if (changed) {
        state.rpcPatches++;
        debug('patched cPZSdc (country/age flags)');
      }
      return changed;
    }

    if (!TARGET_RPCS.has(rpc) || !Array.isArray(payload)) return false;

    if (payload.length === 0) {
      payload.push(1);
    } else if (payload[0] !== 1) {
      payload[0] = 1;
    } else {
      return false;
    }

    state.rpcPatches++;
    debug(`patched ${rpc} (status=1 AVAILABLE)`);
    return true;
  }

  function patchEnvelope(envelope) {
    if (!Array.isArray(envelope) || envelope[0] !== 'wrb.fr' || typeof envelope[1] !== 'string') {
      return false;
    }
    if (!nativeParse || !nativeStringify) return false;

    const rpc = envelope[1];
    const payload = envelope[2];

    if (payload && typeof payload === 'object') {
      const rpcChanged = patchRpcPayload(rpc, payload);
      const deepChanged = patchDeepJson(payload) > 0;
      return rpcChanged || deepChanged;
    }

    if (typeof payload !== 'string') return false;

    let inner;
    try {
      inner = nativeParse(payload);
    } catch (_) {
      return false;
    }
    if (!inner || typeof inner !== 'object') return false;

    const rpcChanged = patchRpcPayload(rpc, inner);
    const deepChanged = patchDeepJson(inner) > 0;
    if (!rpcChanged && !deepChanged) return false;

    try {
      envelope[2] = nativeStringify(inner);
      return true;
    } catch (error) {
      debug(`payload stringify failed (${rpc})`, error);
      return false;
    }
  }

  function patchBatchecuteFrame(node, depth = 0) {
    if (!Array.isArray(node) || depth > 40) return false;

    let changed = false;
    if (node[0] === 'wrb.fr' && patchEnvelope(node)) changed = true;

    for (const child of node) {
      if (Array.isArray(child) && patchBatchecuteFrame(child, depth + 1)) changed = true;
    }
    return changed;
  }

  function transformParsedData(data) {
    if (!data || typeof data !== 'object') return data;
    try {
      if (Array.isArray(data) &&
          data.some((row) => Array.isArray(row) && row[0] === 'wrb.fr')) {
        patchBatchecuteFrame(data);
      }
      patchDeepJson(data);
    } catch (error) {
      debug('parsed response transform failed', error);
    }
    return data;
  }

  let utf8Encoder = null;
  try {
    const Encoder = win.TextEncoder || (typeof TextEncoder !== 'undefined' ? TextEncoder : null);
    if (Encoder) utf8Encoder = new Encoder();
  } catch (_) {}

  function utf8Length(value) {
    if (utf8Encoder) {
      try { return utf8Encoder.encode(value).length; } catch (_) {}
    }
    return value.length;
  }

  // Патч сырого ответа batchexecute: пересчитывает length-префиксы кадров.
  function patchBatchecuteText(text) {
    if (typeof text !== 'string' || !text || !text.includes('wrb.fr')) return text;
    if (!nativeParse || !nativeStringify) return text;

    const lines = text.split('\n');
    let changed = false;

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line || !line.trimStart().startsWith('[')) continue;

      const prefix = /^([ \t]*)(\d+)([ \t]*)(\r?)$/.exec(lines[i - 1]);
      if (!prefix) continue;

      const cr = line.endsWith('\r') ? '\r' : '';
      const body = cr ? line.slice(0, -1) : line;

      let frame;
      try {
        frame = nativeParse(body);
      } catch (_) {
        continue;
      }
      if (!patchBatchecuteFrame(frame)) continue;

      let nextBody;
      try {
        nextBody = nativeStringify(frame);
      } catch (_) {
        continue;
      }

      const declared = Number(prefix[2]);
      const oldBytes = utf8Length(body);
      const oldChars = body.length;
      const useBytes = Math.abs(declared - oldBytes) <= Math.abs(declared - oldChars);
      const delta = useBytes
        ? (utf8Length(nextBody) - oldBytes)
        : (nextBody.length - oldChars);
      const nextLength = declared + delta;

      if (!Number.isSafeInteger(nextLength) || nextLength <= 0) continue;

      lines[i - 1] = `${prefix[1]}${nextLength}${prefix[3]}${prefix[4]}`;
      lines[i] = nextBody + cr;
      changed = true;
    }

    return changed ? lines.join('\n') : text;
  }

  function installJsonHook() {
    if (!nativeJSON || typeof nativeJSON.parse !== 'function') return;
    if (nativeJSON.parse.__flowUnlockerWrapped) return;

    const original = nativeJSON.parse;
    const wrapper = markWrapped(function () {
      const data = Reflect.apply(original, this, arguments);
      return transformParsedData(data);
    });

    if (replaceMethod(nativeJSON, 'parse', wrapper)) {
      debug('JSON.parse hooked');
    } else {
      debug('JSON.parse hook failed');
    }
  }

  function installResponseHooks() {
    const ResponseCtor = win.Response;
    const proto = ResponseCtor && ResponseCtor.prototype;
    if (!proto) return;

    if (typeof proto.json === 'function' && !proto.json.__flowUnlockerWrapped) {
      const originalJson = proto.json;
      const jsonWrapper = markWrapped(function () {
        return Reflect.apply(originalJson, this, arguments).then(transformParsedData);
      });
      if (!replaceMethod(proto, 'json', jsonWrapper)) debug('Response.json hook failed');
    }

    if (typeof proto.text === 'function' && !proto.text.__flowUnlockerWrapped) {
      const originalText = proto.text;
      const textWrapper = markWrapped(function () {
        const response = this;
        return Reflect.apply(originalText, this, arguments).then((body) => {
          try {
            if (isBatchecuteUrl(response && response.url)) return patchBatchecuteText(body);
          } catch (error) {
            debug('Response.text patch failed', error);
          }
          return body;
        });
      });
      if (!replaceMethod(proto, 'text', textWrapper)) debug('Response.text hook failed');
    }
  }

  function installXhrHooks() {
    const XHR = win.XMLHttpRequest;
    const proto = XHR && XHR.prototype;
    if (!proto || typeof proto.open !== 'function' || proto.open.__flowUnlockerWrapped) return;

    const originalOpen = proto.open;
    const metadata = new WeakMap();
    const cachedText = new WeakMap();

    const openWrapper = markWrapped(function () {
      const url = arguments[1];
      try { metadata.set(this, { target: isBatchecuteUrl(url) }); } catch (_) {}
      try { cachedText.delete(this); } catch (_) {}
      return Reflect.apply(originalOpen, this, arguments);
    });

    if (!replaceMethod(proto, 'open', openWrapper)) {
      debug('XHR.open hook failed');
      return;
    }

    for (const prop of ['responseText', 'response']) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, prop);
      if (!descriptor || typeof descriptor.get !== 'function' ||
          descriptor.configurable === false) {
        debug(`XHR ${prop} getter not patchable`);
        continue;
      }

      const originalGet = descriptor.get;
      const getter = function () {
        const value = Reflect.apply(originalGet, this, []);
        const meta = metadata.get(this);
        if (!meta || !meta.target || this.readyState !== 4) return value;

        if (prop === 'responseText' || typeof value === 'string') {
          let next = cachedText.get(this);
          if (next === undefined) {
            next = value;
            try { next = patchBatchecuteText(value); } catch (error) {
              debug(`XHR ${prop} patch failed`, error);
            }
            cachedText.set(this, next);
          }
          return next;
        }

        if (value && typeof value === 'object') {
          try { return transformParsedData(value); } catch (error) {
            debug(`XHR ${prop} object patch failed`, error);
          }
        }
        return value;
      };

      try {
        Object.defineProperty(proto, prop, {
          configurable: descriptor.configurable,
          enumerable: descriptor.enumerable,
          get: getter,
          set: descriptor.set,
        });
      } catch (error) {
        debug(`XHR ${prop} hook failed`, error);
      }
    }
  }

  // ------------------------------------------------------------------- public

  function exposeApi() {
    const api = {
      version: VERSION,
      isBlockedUrl: (value) => isBlockedUrl(value),
      patchBatchecuteText: (text) => patchBatchecuteText(text),
      stats: () => Object.assign({}, state),
    };
    try {
      Object.defineProperty(win, '__flowUnlocker', {
        value: Object.freeze(api),
        configurable: true,
        enumerable: false,
      });
    } catch (error) {
      debug('API expose failed', error);
    }
  }

  // ------------------------------------------------------------------ startup

  if (isBlockedUrl(win.location.href)) recoverFromBlocked('startup');

  installHistoryGuard();
  installRouteListeners();
  installWizHook();
  scheduleWizRepair();
  installJsonHook();
  installResponseHooks();
  installXhrHooks();
  exposeApi();

  if (IS_TOP) info(`v${VERSION} initialized`);
  debug('ready', currentRoute(), Object.assign({}, state));
})();
