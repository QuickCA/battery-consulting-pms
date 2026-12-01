/* ============================================================
   MQTT Sync — one shared dataset for every computer, no account
   ------------------------------------------------------------
   Uses a public MQTT broker with a RETAINED message as the shared
   "cloud" snapshot. Every browser:
     - connects, subscribes, and immediately receives the retained
       snapshot (so a fresh computer sees existing data),
     - merges local + remote records (no silent overwrite),
     - publishes the merged snapshot (retained) after each local save,
     - receives other computers' updates in real time.
   localStorage stays as an offline cache. No server, no signup.
   ============================================================ */
(function () {
  'use strict';

  /* Public MQTT brokers: domestic node first (reachable from CN networks),
     overseas node as a fallback. No account, no server of our own. */
  var BROKERS = [
    'wss://broker-cn.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt'
  ];
  var brokerIndex = 0;
  var everConnected = false;
  var switchTimer = null;
  var TOPIC = 'battery-pms/shared/v1';   /* all teams on the same link share this topic */
  var PUSH_DEBOUNCE_MS = 600;
  var client = null;
  var connected = false;
  var applying = false;
  var pushTimer = null;
  var lastSync = '';
  var lastError = '';
  var currentMode = 'local';
  var pendingPush = false;
  var instanceId = 'pms-' + Math.random().toString(36).slice(2, 10);
  var lastToastAt = 0;
  var lastPublished = '';
  var receivedRemote = false;
  var legacyMigrated = false;
  var pendingRender = false;   /* remote data arrived while typing — render later */

  function api() { return window.__PMS_API__; }
  function en() { try { return !!(window.I18N && window.I18N.lang === 'en'); } catch (e) { return false; } }
  function mqttLib() { return window.mqtt; }

  /* Stable fingerprint with sorted keys: lets us detect "nothing actually
     changed" and stop the echo loop between two browsers. */
  function canon(o) {
    if (Array.isArray(o)) return '[' + o.map(canon).join(',') + ']';
    if (o && typeof o === 'object') {
      return '{' + Object.keys(o).sort().map(function (k) {
        return JSON.stringify(k) + ':' + canon(o[k]);
      }).join(',') + '}';
    }
    return JSON.stringify(o) === undefined ? 'null' : JSON.stringify(o);
  }

  /* Re-render on remote updates, but never destroy an input the user is
     actively typing into. Defer the render until the field is cleared or
     loses focus — via the flush listener below — so no update is lost. */
  function safeRoute() {
    var el = document.activeElement;
    var tag = el && el.tagName;
    var typing = (tag === 'INPUT' || tag === 'TEXTAREA' || (el && el.isContentEditable)) &&
        String(el.value || '').trim().length > 0;
    if (typing) { pendingRender = true; return false; }
    pendingRender = false;
    try { api().route(); } catch (e) {}
    return true;
  }

  /* Flush deferred renders: when focus leaves an input (or the user clears
     it), immediately show any remote updates that arrived meanwhile. */
  function installFlush() {
    document.addEventListener('focusout', function () {
      if (!pendingRender) return;
      pendingRender = false;
      try { if (api()) api().route(); } catch (e) {}
    });
    document.addEventListener('input', function (e) {
      if (!pendingRender) return;
      var el = e.target;
      if (el && (el.value == null || String(el.value).trim() === '')) {
        pendingRender = false;
        try { if (api()) api().route(); } catch (e) {}
      }
    });
  }

  function notifyUpdate() {
    var now = Date.now();
    if (now - lastToastAt < 4000) return;      /* throttle repeated toasts */
    lastToastAt = now;
    if (typeof toast === 'function') toast(en() ? 'Updated from another computer' : '已同步其他电脑的更新');
  }

  function diagTail() {
    var a = api();
    var local = a ? a.getDB().issues.length : 0;
    return (en() ? '\nNode: ' : '\n节点：') + BROKERS[brokerIndex] +
      (en() ? '\nLocal issues: ' : '\n本机问题数：') + local +
      (en() ? '\nBuild: ' : '\n版本：') + (window.APP_VERSION || '?') +
      (lastError ? (en() ? '\nError: ' : '\n错误：') + lastError : '');
  }

  function setStatus(mode, msg) {
    if (msg) lastError = String(msg);
    currentMode = mode;
    var el = document.getElementById('syncBadge');
    if (!el) return;
    var label, cls, title;
    if (mode === 'ok') {
      label = en() ? 'Auto-synced' : '自动同步';
      cls = 'sync-ok';
      title = (en() ? 'All computers share the same data. Last sync: ' : '各电脑数据一致。最近同步：') + (lastSync || '-');
    } else if (mode === 'busy') {
      label = en() ? 'Connecting…' : '连接中…';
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
        ? 'Sharing is temporarily unavailable. Local edits are kept and will sync when the connection returns.'
        : '共享暂时不可用；本机录入会保留，恢复后自动同步');
    }
    el.textContent = label;
    el.className = 'sync-badge ' + cls;
    el.title = title + diagTail();
  }

  function hasContent(d) {
    if (!d || typeof d !== 'object') return false;
    return !!((d.issues || []).length || (d.actions || []).length ||
      (d.decisions || []).length || (d.reports || []).length);
  }

  function publish() {
    if (!client || !connected) { pendingPush = true; return; }
    var a = api();
    if (!a) return;
    var payload = JSON.stringify({ v: 1, by: instanceId, t: Date.now(), data: a.getDB() });
    lastPublished = canon(a.getDB());
    client.publish(TOPIC, payload, { qos: 1, retain: true }, function (err) {
      if (err) { setStatus('error', (err && err.message) || 'PUBLISH_FAILED'); return; }
      lastSync = new Date().toLocaleString();
      lastError = '';
      setStatus('ok');
    });
  }

  function onLocalSave() {
    if (applying || !connected) { pendingPush = true; return; }
    clearTimeout(pushTimer);
    pushTimer = setTimeout(publish, PUSH_DEBOUNCE_MS);
  }

  function handleMessage(payload) {
    var msg;
    try { msg = JSON.parse(payload); } catch (e) { return; }
    if (!payload || !payload.length) return;                   /* cleared retained message */
    if (!msg || msg.by === instanceId || !msg.data || typeof msg.data !== 'object') return;
    var d = msg.data;
    if (!Array.isArray(d.issues) || !Array.isArray(d.actions) ||
        !Array.isArray(d.decisions) || !Array.isArray(d.reports)) return;  /* validate shape */
    receivedRemote = true;
    var a = api();
    if (!a) return;
    var local = a.getDB();
    var merged = a.mergeSync(local, d);

    /* If merging brings nothing new, do nothing at all — no re-render, no
       toast, no re-publish. This is what breaks the two-browser echo loop. */
    if (canon(merged) === canon(local)) {
      lastSync = new Date().toLocaleString();
      setStatus('ok');
      return;
    }

    applying = true;
    try {
      a.setDB(merged);
      a.saveLocal();
      safeRoute();
      lastSync = new Date().toLocaleString();
      lastError = '';
      setStatus('ok');
      notifyUpdate();
    } catch (e) {
      setStatus('error', (e && e.message) || 'MERGE_FAILED');
    } finally {
      applying = false;
    }
    /* Re-publish once so the merged result reaches the other browser and
       late joiners. The fingerprint guard above stops it bouncing back. */
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      if (api() && canon(api().getDB()) === canon(merged)) publish();
    }, PUSH_DEBOUNCE_MS);
  }

  /* One-time migration: computers still running the old build published to
     the legacy broker. Pull that snapshot in once so their records are not
     stranded when the fleet moves to the domestic node. */
  function migrateLegacy() {
    var MQTT = mqttLib();
    if (!MQTT || typeof MQTT.connect !== 'function') return;
    var legacy = BROKERS[BROKERS.length - 1];
    var mc;
    try {
      mc = MQTT.connect(legacy, {
        clientId: 'legacy-' + instanceId,
        clean: true, reconnectPeriod: 0, connectTimeout: 8000
      });
    } catch (e) { return; }
    var done = false;
    var finish = function () {
      if (done) return;
      done = true;
      try { mc.end(true); } catch (e) {}
    };
    mc.on('message', function (t, payload) {
      var s = payload.toString();
      if (!s) { finish(); return; }
      try {
        var j = JSON.parse(s), d = j && j.data;
        if (!d || !Array.isArray(d.issues)) { finish(); return; }
        var a = api();
        if (!a) { finish(); return; }
        var merged = a.mergeSync(a.getDB(), d);
        if (canon(merged) !== canon(a.getDB())) {
          applying = true;
          try { a.setDB(merged); a.saveLocal(); safeRoute(); }
          catch (e) {}
          finally { applying = false; }
          clearTimeout(pushTimer);
          pushTimer = setTimeout(publish, PUSH_DEBOUNCE_MS);
        }
      } catch (e) {}
      finish();
    });
    mc.on('connect', function () { mc.subscribe(TOPIC, { qos: 1 }); });
    mc.on('error', finish);
    setTimeout(finish, 9000);
  }

  function connectBroker() {
    setStatus('busy');
    var MQTT = mqttLib();
    if (!MQTT || typeof MQTT.connect !== 'function') {
      connected = false;
      setStatus('local', 'MQTT_LIB_NOT_LOADED');
      return;
    }
    try {
      client = MQTT.connect(BROKERS[brokerIndex], {
        clientId: instanceId,
        clean: true,
        keepalive: 30,
        reconnectPeriod: 3000,
        connectTimeout: 20000
      });
    } catch (e) {
      connected = false;
      setStatus('local', (e && e.message) || 'MQTT_CONNECT_FAILED');
      return;
    }

    client.on('connect', function () {
      connected = true;
      everConnected = true;
      if (switchTimer) { clearTimeout(switchTimer); switchTimer = null; }
      /* Pull old-broker records once, then merge into the domestic node. */
      if (!legacyMigrated) { legacyMigrated = true; setTimeout(migrateLegacy, 1200); }
      client.subscribe(TOPIC, { qos: 1 }, function (err) {
        if (err) { setStatus('error', (err && err.message) || 'SUBSCRIBE_FAILED'); return; }
        /* Seed the shared snapshot from local data. This must NOT depend on
           receivedRemote: if the other computer's snapshot is a subset of
           ours, merging changes nothing, so it returns early and never
           re-publishes — leaving the shared store stuck at the smaller set.
           Always publish our own (superset) snapshot; the canon fingerprint
           guard in handleMessage stops any echo loop. */
        clearTimeout(pushTimer);
        pushTimer = setTimeout(function () {
          var a = api();
          if (a && hasContent(a.getDB())) publish();
          else setStatus('ok');
        }, PUSH_DEBOUNCE_MS + 600);
      });
    });

    client.on('message', function (topic, payload) {
      if (topic !== TOPIC) return;
      handleMessage(payload.toString());
    });

    /* A background tab may be throttled by the browser. When it becomes
       visible again, re-subscribe to force the broker to resend the retained
       snapshot, then render — so all missed updates appear immediately. */
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (client && connected) {
        try { client.subscribe(TOPIC, { qos: 1 }); } catch (e) {}
      }
      pendingRender = false;
      try { if (api()) api().route(); } catch (e) {}
    });
    window.addEventListener('focus', function () {
      if (!client || !connected) return;
      try { client.subscribe(TOPIC, { qos: 1 }); } catch (e) {}
    });

    client.on('reconnect', function () { setStatus('busy'); });
    client.on('close', function () {
      connected = false;
      if (currentMode !== 'local') setStatus('local', 'LINK_CLOSED');
      tryNextBroker();
    });
    client.on('offline', function () { connected = false; setStatus('local', 'OFFLINE'); });
    client.on('error', function (e) {
      connected = false;
      setStatus('local', (e && e.message) || 'MQTT_ERROR');
      tryNextBroker();
    });
  }

  /* If the first broker is unreachable (DNS blocked on some networks),
     quietly fall back to the next one. Only during initial connection —
     once connected, mqtt.js handles reconnects itself. */
  function tryNextBroker() {
    if (everConnected || switchTimer) return;
    switchTimer = setTimeout(function () {
      switchTimer = null;
      brokerIndex = (brokerIndex + 1) % BROKERS.length;
      if (client) { try { client.end(true); } catch (e) {} }
      connectBroker();
    }, 2500);
  }

  function init() {
    installFlush();
    brokerIndex = 0;
    everConnected = false;
    connectBroker();
  }

  window.MqttSync = {
    init: init,
    onLocalSave: onLocalSave,
    push: function () { publish(); },
    status: function () {
      return {
        enabled: connected, seenRev: 0, lastSync: lastSync,
        lastError: lastError, mode: currentMode
      };
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
