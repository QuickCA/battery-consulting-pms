/* ============================================================
   Auto Sync — one shared dataset for every computer
   ------------------------------------------------------------
   No host, no connection code, no account. The app talks to the
   app's own WorkBuddy Cloud database through the official SDK.
   Every browser:
     - loads the shared snapshot on open,
     - merges local + cloud records (no silent overwrite),
     - pushes a merged snapshot after each local save,
     - polls for updates made on other computers.
   localStorage remains an offline cache only.
   ============================================================ */
(function () {
  'use strict';

  var TABLE = 'pms_state';
  var ROW_KEY = 'main';
  var POLL_MS = 5000;
  var PUSH_DEBOUNCE_MS = 500;
  var MAX_RETRY = 4;

  var cloud = null;
  var enabled = false;
  var applying = false;
  var pushing = false;
  var seenRev = 0;
  var lastSync = '';
  var lastError = '';
  var currentMode = 'local';
  var pushTimer = null;
  var pollTimer = null;

  function api() { return window.__PMS_API__; }
  function en() { try { return !!(window.I18N && window.I18N.lang === 'en'); } catch (e) { return false; } }

  function publicConfig() {
    var cfg = window.WORKBUDDY_CLOUD_CONFIG || {};
    if (!cfg.endpoint || !cfg.publishableKey) throw new Error('CLOUD_CONFIG_MISSING');
    return cfg;
  }

  function getCloud() {
    if (cloud) return cloud;
    var SDK = window.WorkBuddyCloud;
    if (!SDK || typeof SDK.createWorkBuddyCloud !== 'function') throw new Error('SDK_NOT_LOADED');
    var cfg = publicConfig();
    cloud = SDK.createWorkBuddyCloud({
      endpoint: cfg.endpoint,
      oauthRelayBaseUrl: cfg.oauthRelayBaseUrl,
      publishableKey: cfg.publishableKey
    });
    return cloud;
  }

  function db() { return getCloud().database.from(TABLE); }

  async function fetchRemote() {
    var r = await db().select('key, data, rev, updated_at, updated_by').eq('key', ROW_KEY).maybeSingle();
    if (r.error) throw r.error;
    return r.data || null;
  }

  async function updateRemote(payload, baseRev, nextRev, isInsert) {
    var row = {
      data: payload,
      rev: nextRev,
      updated_at: new Date().toISOString(),
      updated_by: 'pms-browser'
    };
    if (isInsert) {
      row.key = ROW_KEY;
      var ins = await db().insert(row).select();
      if (ins.error) throw ins.error;
      return ins.data || [];
    }
    var res = await db().update(row).eq('key', ROW_KEY).eq('rev', baseRev).select();
    if (res.error) throw res.error;
    return res.data || [];
  }

  /* ---------------- status badge ---------------- */
  function sdkLoaded() {
    return !!(window.WorkBuddyCloud && typeof window.WorkBuddyCloud.createWorkBuddyCloud === 'function');
  }

  function diagnoseText() {
    var e = lastError || '-';
    if (!sdkLoaded()) e = 'SDK_NOT_LOADED (同步组件未加载)';
    return (en()
      ? 'Sync diagnostics\nComponent: ' + (sdkLoaded() ? 'loaded' : 'MISSING') +
        '\nCloud enabled: ' + enabled + '\nMode: ' + currentMode +
        '\nLast sync: ' + (lastSync || '-') + '\nError: ' + e
      : '同步诊断\n同步组件：' + (sdkLoaded() ? '已加载' : '未加载') +
        '\n云端连接：' + enabled + '\n当前状态：' + currentMode +
        '\n最近同步：' + (lastSync || '-') + '\n错误：' + e);
  }

  function setStatus(mode, msg) {
    if (msg) lastError = String(msg);
    currentMode = mode;
    var el = document.getElementById('syncBadge');
    if (!el) return;
    if (!el.__diagBound) {
      el.__diagBound = true;
      el.style.cursor = 'pointer';
      el.addEventListener('click', function () { alert(diagnoseText()); });
    }
    var label, cls, title;
    if (mode === 'ok') {
      label = en() ? 'Auto-synced' : '自动同步';
      cls = 'sync-ok';
      title = (en() ? 'All computers see the same data. Last sync: ' : '各电脑数据一致。最近同步：') + (lastSync || '-');
    } else if (mode === 'busy') {
      label = en() ? 'Syncing…' : '同步中…';
      cls = 'sync-busy';
      title = label;
    } else if (mode === 'error') {
      label = en() ? 'Sync paused' : '同步暂停';
      cls = 'sync-error';
      title = lastError || label;
    } else {
      label = en() ? 'Local cache' : '本地缓存';
      cls = 'sync-local';
      title = lastError || (en()
        ? 'Cloud sync is temporarily unavailable. Local edits are kept and will sync when the connection returns.'
        : '云端暂时不可用；本机录入会保留，恢复后自动同步');
    }
    el.textContent = label;
    el.className = 'sync-badge ' + cls;
    el.title = title;
  }

  function hasContent(dbData) {
    if (!dbData || typeof dbData !== 'object') return false;
    return !!((dbData.issues || []).length || (dbData.actions || []).length ||
      (dbData.decisions || []).length || (dbData.reports || []).length);
  }

  function applyRemote(remote) {
    applying = true;
    try {
      var a = api();
      if (!a) return;
      var local = a.getDB();
      var incoming = remote && remote.data && typeof remote.data === 'object' ? remote.data : null;
      if (incoming && hasContent(incoming)) {
        var merged = a.merge(local, incoming);
        a.setDB(merged);
        a.saveLocal();
        a.route();
      }
      if (remote) seenRev = remote.rev || 0;
    } finally { applying = false; }
  }

  async function push(retryCount) {
    if (pushing || !enabled) return;
    pushing = true;
    setStatus('busy');
    try {
      var attempt = 0;
      var maxAttempts = Math.max(1, (retryCount || 0) + MAX_RETRY);
      while (attempt < maxAttempts) {
        attempt++;
        var remote = await fetchRemote();
        if (remote && (remote.rev || 0) > seenRev) applyRemote(remote);

        var a = api();
        if (!a) throw new Error('NO_API');
        var payload = a.getDB();
        var baseRev = remote ? (remote.rev || 0) : 0;
        var nextRev = baseRev + 1;
        var res = await updateRemote(payload, baseRev, nextRev, !remote);
        if (res && res.length) {
          seenRev = nextRev;
          lastSync = new Date().toLocaleString();
          lastError = '';
          setStatus('ok');
          return;
        }
        // Another browser won the race: re-read, merge, retry.
      }
      throw new Error('SYNC_CONFLICT_RETRY_EXCEEDED');
    } catch (e) {
      setStatus('error', (e && (e.message || e.code)) || 'UNKNOWN');
    } finally {
      pushing = false;
    }
  }

  function onLocalSave() {
    if (!enabled || applying || pushing) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () { push(0); }, PUSH_DEBOUNCE_MS);
  }

  async function poll() {
    if (!enabled || pushing || applying || document.hidden) return;
    try {
      var remote = await fetchRemote();
      if (remote && (remote.rev || 0) > seenRev) {
        applyRemote(remote);
        lastSync = new Date().toLocaleString();
        setStatus('ok');
        if (typeof toast === 'function') toast(en() ? 'Updated from another computer' : '已同步其他电脑的更新');
      }
    } catch (e) {
      setStatus('error', (e && (e.message || e.code)) || 'UNKNOWN');
    }
  }

  async function init() {
    setStatus('busy');
    try {
      if (!api()) throw new Error('NO_API');
      getCloud();
      var remote = await fetchRemote();
      if (remote && hasContent(remote.data)) {
        applyRemote(remote);              // fresh browser adopts cloud data
      } else if (remote && !hasContent(remote.data) && hasContent(api().getDB())) {
        seenRev = remote.rev || 0;        // seed cloud from this browser
      }
      enabled = true;
      await push(0);
      pollTimer = setInterval(poll, POLL_MS);
      window.addEventListener('focus', poll);
      window.addEventListener('i18n:change', function () { setStatus(currentMode); });
    } catch (e) {
      enabled = false;
      setStatus('local', (e && (e.message || e.code)) || 'CLOUD_NOT_AVAILABLE');
    }
  }

  window.CloudSync = {
    init: init,
    onLocalSave: onLocalSave,
    push: push,
    pull: fetchRemote,
    diagnose: diagnoseText,
    status: function () {
      return {
        enabled: enabled, seenRev: seenRev, lastSync: lastSync,
        lastError: lastError, sdkLoaded: sdkLoaded(), mode: currentMode
      };
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
