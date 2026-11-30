/* ============================================================
   Cloud Sync — shared project dataset across computers
   ------------------------------------------------------------
   One shared snapshot row (`pms_state`, key='main') holds the whole
   project dataset. Every browser:
     - pulls the latest snapshot on load,
     - pushes a merged snapshot after each local save (debounced),
     - polls for changes made on other computers,
     - keeps localStorage as an offline cache / fallback.

   Two interchangeable backends:
     1) Supabase REST (PostgREST) — works on ANY origin incl. GitHub Pages.
        Enable by setting window.SUPABASE_URL + window.SUPABASE_ANON_KEY
        in config.js and running supabase/setup.sql once.
     2) WorkBuddy Cloud SDK — only on the WorkBuddy-hosted domain.
        Used automatically when Supabase is not configured.

   Conflicts are resolved with mergeDB() (fingerprint de-dup, no record
   loss) plus a monotonically increasing `rev` used as an optimistic lock.
   ============================================================ */
(function () {
  'use strict';

  var WB_CONFIG = {
    endpoint: 'https://battery-consulting-pms.app.workbuddy.host',
    oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
    publishableKey: 'wbpk_2Mao2qvzeFC8nrTzOpeMoa_jMmVGyvUOn6sKutp7vbOLns7bRjlpQxC'
  };
  var TABLE = 'pms_state';
  var ROW_KEY = 'main';
  var POLL_MS = 6000;
  var PUSH_DEBOUNCE_MS = 600;
  var MAX_RETRY = 4;

  var backend = null;           // {name, fetchRemote, updateRemote}
  var cloud = null;             // WorkBuddy SDK instance
  var enabled = false;          // cloud reachable on this origin
  var applying = false;         // applying remote snapshot (suppress push loop)
  var pushing = false;
  var seenRev = 0;
  var lastSync = '';
  var lastError = '';
  var currentMode = 'local';
  var pushTimer = null;
  var pollTimer = null;

  function api() { return window.__PMS_API__; }
  function en() { try { return !!(window.I18N && window.I18N.lang === 'en'); } catch (e) { return false; } }
  function sdk() { return window.WorkBuddyCloud || null; }

  /* ---------------- backend: Supabase REST ---------------- */
  function makeSupabaseBackend(cfg) {
    var base = String(cfg.url).replace(/\/+$/, '') + '/rest/v1/' + TABLE;
    var headers = {
      'apikey': cfg.key,
      'Authorization': 'Bearer ' + cfg.key,
      'Content-Type': 'application/json'
    };

    async function http(url, opts) {
      var res;
      try {
        res = await fetch(url, opts);
      } catch (e) {
        throw new Error((e && e.message) || 'NETWORK');
      }
      if (!res.ok) {
        var body = '';
        try { body = (await res.text()).slice(0, 160); } catch (e2) {}
        throw new Error('HTTP_' + res.status + (body ? ' ' + body : ''));
      }
      return res;
    }

    async function fetchRemote() {
      var qs = '?key=eq.' + encodeURIComponent(ROW_KEY) +
        '&select=key,data,rev,updated_at,updated_by';
      var res = await http(base + qs, { method: 'GET', headers: headers, cache: 'no-store' });
      var arr = await res.json();
      return (Array.isArray(arr) && arr.length) ? arr[0] : null;
    }

    /* updateRemote: conditional PATCH on rev (optimistic lock). If the row
       does not exist yet, fall back to a single INSERT on the first push. */
    async function updateRemote(payload, baseRev, nextRev, isInsert) {
      var row = {
        data: payload,
        rev: nextRev,
        updated_at: new Date().toISOString(),
        updated_by: 'pms-browser'
      };
      var opts;
      if (isInsert) {
        row.key = ROW_KEY;
        opts = {
          method: 'POST',
          headers: Object.assign({ 'Prefer': 'return=representation' }, headers),
          body: JSON.stringify(row)
        };
        var res = await http(base, opts);
        return await res.json();
      }
      opts = {
        method: 'PATCH',
        headers: Object.assign({ 'Prefer': 'return=representation' }, headers),
        body: JSON.stringify(row)
      };
      var url = base + '?key=eq.' + encodeURIComponent(ROW_KEY) + '&rev=eq.' + encodeURIComponent(String(baseRev));
      var res2 = await http(url, opts);
      return await res2.json();
    }

    return { name: 'supabase', fetchRemote: fetchRemote, updateRemote: updateRemote };
  }

  /* ---------------- backend: WorkBuddy Cloud SDK ---------------- */
  function getCloud() {
    if (cloud) return cloud;
    var SDK = sdk();
    if (!SDK || typeof SDK.createWorkBuddyCloud !== 'function') throw new Error('SDK_NOT_LOADED');
    cloud = SDK.createWorkBuddyCloud({
      endpoint: WB_CONFIG.endpoint,
      oauthRelayBaseUrl: WB_CONFIG.oauthRelayBaseUrl,
      publishableKey: WB_CONFIG.publishableKey
    });
    return cloud;
  }

  function makeWorkBuddyBackend() {
    async function fetchRemote() {
      var r = await getCloud().database.from(TABLE)
        .select('key, data, rev, updated_at, updated_by')
        .eq('key', ROW_KEY)
        .maybeSingle();
      if (r.error) throw r.error;
      return r.data || null;
    }
    async function updateRemote(payload, baseRev, nextRev, isInsert) {
      if (isInsert) throw new Error('ROW_MISSING_ON_WORKBUDDY');
      var row = {
        data: payload,
        rev: nextRev,
        updated_at: new Date().toISOString(),
        updated_by: 'pms-browser'
      };
      var res = await getCloud().database.from(TABLE).update(row)
        .eq('key', ROW_KEY).eq('rev', baseRev).select();
      if (res.error) throw res.error;
      return res.data || [];
    }
    return { name: 'workbuddy', fetchRemote: fetchRemote, updateRemote: updateRemote };
  }

  function resolveBackend() {
    var url = (window.SUPABASE_URL || '').trim();
    var key = (window.SUPABASE_ANON_KEY || '').trim();
    if (url && key) return makeSupabaseBackend({ url: url, key: key });
    return makeWorkBuddyBackend();
  }

  function fetchRemote() { return backend.fetchRemote(); }

  /* ---------------- status badge ---------------- */
  function setStatus(mode, msg) {
    if (msg) lastError = String(msg);
    currentMode = mode;
    var el = document.getElementById('syncBadge');
    if (!el) return;
    var label, cls, title;
    if (mode === 'ok') {
      label = en() ? 'Cloud synced' : '云端已同步';
      cls = 'sync-ok';
      title = (en() ? 'Last sync: ' : '最近同步：') + (lastSync || '-') +
        ' · ' + (backend ? backend.name : '');
    } else if (mode === 'busy') {
      label = en() ? 'Syncing…' : '同步中…';
      cls = 'sync-busy';
      title = label;
    } else if (mode === 'error') {
      label = en() ? 'Sync error' : '同步异常';
      cls = 'sync-error';
      title = lastError || label;
    } else {
      label = en() ? 'Local only' : '仅本机';
      cls = 'sync-local';
      title = lastError || (en()
        ? 'Cloud sync is not configured on this domain.'
        : '当前域名未配置云端同步（需在 config.js 填 Supabase 配置，或使用 WorkBuddy 托管链接）');
    }
    el.textContent = label;
    el.className = 'sync-badge ' + cls;
    el.title = title;
  }

  function hasContent(db) {
    if (!db || typeof db !== 'object') return false;
    return !!((db.issues || []).length || (db.actions || []).length ||
      (db.decisions || []).length || (db.reports || []).length);
  }

  /* Merge a remote snapshot into the local dataset using the same de-dup
     logic as JSON import, then re-render. Never overwrites local records
     silently — conflicting IDs get renumbered by mergeDB(). */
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

  /* Optimistic-lock push: read current rev, merge any newer remote state,
     then conditional-update WHERE rev = observed. Retry on lost race. */
  async function push(retryCount) {
    if (pushing || !enabled || !backend) return;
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
        var res = await backend.updateRemote(payload, baseRev, nextRev, !remote);
        if (res && res.length) {
          seenRev = nextRev;
          lastSync = new Date().toLocaleString();
          lastError = '';
          setStatus('ok');
          return;
        }
        // Another browser won the race: loop re-reads, merges, and retries.
      }
      throw new Error('SYNC_CONFLICT_RETRY_EXCEEDED');
    } catch (e) {
      setStatus('error', (e && (e.message || e.code)) || 'UNKNOWN');
    } finally {
      pushing = false;
    }
  }

  /* Called from app.js saveDB(). Debounced so a burst of local edits
     produces a single cloud write. */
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
        if (typeof toast === 'function') toast(en() ? 'Synced updates from another computer' : '已同步其他电脑的更新');
      }
    } catch (e) {
      setStatus('error', (e && (e.message || e.code)) || 'UNKNOWN');
    }
  }

  async function init() {
    if ((window.SYNC_MODE || 'supabase') === 'p2p') return;  // P2P owns the sync badge
    setStatus('busy');
    try {
      if (!api()) throw new Error('NO_API');
      backend = resolveBackend();
      var remote = await fetchRemote();   // connectivity / origin probe
      if (remote && hasContent(remote.data) && !(api() && hasContent(api().getDB()))) {
        applyRemote(remote);              // fresh browser: adopt cloud data
      } else if (remote && hasContent(remote.data) && hasContent(api().getDB())) {
        applyRemote(remote);              // both sides have data: merge
      } else if (remote && !hasContent(remote.data) && hasContent(api().getDB())) {
        // cloud empty but local has records: seed the cloud
        seenRev = remote.rev || 0;
      }
      enabled = true;
      await push(0);                      // publish merged snapshot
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
    status: function () {
      return {
        enabled: enabled, backend: backend ? backend.name : '',
        seenRev: seenRev, lastSync: lastSync, lastError: lastError
      };
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
