/* ============================================================
   MQTT Sync — shared dataset for every computer, no account
   ------------------------------------------------------------
   Revision 3 sync model:
     - one shared MQTT topic, retained snapshot for late joiners;
     - every record has a Lamport revision {s,w};
     - deletes are tombstones, never plain removals;
     - merge keeps the highest revision per ID, so a stale computer
       cannot resurrect a deleted record;
     - any local change is published immediately and every other
       computer re-renders without a manual refresh.
   localStorage remains an offline cache.
   ============================================================ */
(function () {
  'use strict';

  var BROKERS = [
    'wss://broker-cn.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt'
  ];
  var TOPIC = 'battery-pms/shared/v3';
  var LEGACY_TOPICS = ['battery-pms/shared/v1', 'battery-pms/shared/v2'];
  var PUSH_DEBOUNCE_MS = 350;
  var INITIAL_WAIT_MS = 1600;

  var brokerIndex = 0;
  var everConnected = false;
  var switchTimer = null;
  var initialTimer = null;
  var client = null;
  var connected = false;
  var applying = false;
  var pushTimer = null;
  var lastSync = '';
  var lastError = '';
  var currentMode = 'local';
  var pendingPush = false;
  var lastToastAt = 0;
  var legacyCleared = false;
  var pendingRender = false;
  /* Unique per page instance: prevents a browser from ignoring its own
     echoed MQTT message when several tabs are open on one computer. */
  var instanceId = 'tab-' + Math.random().toString(36).slice(2, 10);

  function api() { return window.__PMS_API__; }
  function en() { try { return !!(window.I18N && window.I18N.lang === 'en'); } catch (e) { return false; } }
  function mqttLib() { return window.mqtt; }

  function canon(o) {
    if (Array.isArray(o)) return '[' + o.map(canon).join(',') + ']';
    if (o && typeof o === 'object') {
      return '{' + Object.keys(o).sort().map(function (k) {
        return JSON.stringify(k) + ':' + canon(o[k]);
      }).join(',') + '}';
    }
    return JSON.stringify(o) === undefined ? 'null' : JSON.stringify(o);
  }

  /* Remote data may arrive while somebody is typing. Update the data and
     badges immediately; re-render the page only after the field is blurred
     or cleared, so the in-progress input is never destroyed. */
  function safeRoute() {
    var a = api();
    if (a && a.refreshBadges) { try { a.refreshBadges(); } catch (e) {} }
    var el = document.activeElement;
    var tag = el && el.tagName;
    var typing = (tag === 'INPUT' || tag === 'TEXTAREA' || (el && el.isContentEditable)) &&
      String(el.value || '').trim().length > 0;
    if (typing) { pendingRender = true; return false; }
    pendingRender = false;
    try { if (a) a.route(); } catch (e) {}
    return true;
  }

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
    if (now - lastToastAt < 4000) return;
    lastToastAt = now;
    if (typeof toast === 'function') toast(en() ? 'Updated from another computer' : '已同步其他电脑的更新');
  }

  function diagTail() {
    var a = api();
    var local = a ? a.getDB().issues.length : 0;
    return (en() ? '\nTopic: ' : '\n主题：') + TOPIC +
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
      label = en() ? 'Live sync' : '实时同步';
      cls = 'sync-ok';
      title = (en() ? 'Changes on any computer appear here automatically. Last sync: ' : '任何电脑的改动都会自动出现在这里。最近同步：') + (lastSync || '-');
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

  function schedulePush(delay) {
    if (!connected) { pendingPush = true; return; }
    clearTimeout(pushTimer);
    pushTimer = setTimeout(publish, delay == null ? PUSH_DEBOUNCE_MS : delay);
  }

  function publish() {
    if (!client || !connected) { pendingPush = true; return; }
    var a = api();
    if (!a) return;
    var data = a.getDB();
    var payload = JSON.stringify({
      v: 3,
      by: instanceId,
      seq: a.seq ? a.seq() : 0,
      t: Date.now(),
      data: data
    });
    client.publish(TOPIC, payload, { qos: 1, retain: true }, function (err) {
      if (err) { setStatus('error', (err && err.message) || 'PUBLISH_FAILED'); return; }
      lastSync = new Date().toLocaleString();
      lastError = '';
      pendingPush = false;
      setStatus('ok');
    });
  }

  function onLocalSave() {
    if (applying) return;
    schedulePush();
  }

  function applySnapshot(a, db, announce) {
    var local = a.getDB();
    if (canon(db) === canon(local)) return false;
    applying = true;
    try {
      a.applyRemote(db);
      safeRoute();
      lastSync = new Date().toLocaleString();
      lastError = '';
      setStatus('ok');
      if (announce) notifyUpdate();
    } catch (e) {
      setStatus('error', (e && e.message) || 'APPLY_FAILED');
      return false;
    } finally {
      applying = false;
    }
    return true;
  }

  function handleMessage(payload) {
    var a = api();
    if (!a) return;

    /* Empty retained payload = shared store was deliberately cleared. */
    if (!payload || !payload.length) {
      if (applySnapshot(a, a.emptyDB(), true)) schedulePush();
      return;
    }

    var msg;
    try { msg = JSON.parse(payload); } catch (e) { return; }
    if (!msg || msg.by === instanceId || !msg.data || typeof msg.data !== 'object') return;
    var d = msg.data;
    if (!Array.isArray(d.issues) || !Array.isArray(d.actions) ||
        !Array.isArray(d.decisions) || !Array.isArray(d.reports)) return;

    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
    var merged = a.mergeSync(a.getDB(), d);
    if (applySnapshot(a, merged, true)) {
      /* Push the converged result once so every computer ends at the same
         state. When nothing changes, no push happens: this breaks echoes. */
      schedulePush();
    }
  }

  /* Remove the old retained snapshots so no browser can load them again. */
  function clearLegacyRetained() {
    if (legacyCleared || !client || !connected) return;
    legacyCleared = true;
    LEGACY_TOPICS.forEach(function (t) {
      try { client.publish(t, '', { qos: 1, retain: true }); } catch (e) {}
    });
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
      clearLegacyRetained();

      client.subscribe(TOPIC, { qos: 1 }, function (err) {
        if (err) { setStatus('error', (err && err.message) || 'SUBSCRIBE_FAILED'); return; }
        /* The broker sends the retained snapshot immediately after subscribe.
           If nothing comes back, this browser is the first one online: seed
           the shared store from the local cache (which starts empty). */
        if (initialTimer) clearTimeout(initialTimer);
        initialTimer = setTimeout(function () {
          initialTimer = null;
          if (pendingPush || onLocalSave) schedulePush(0);
          else setStatus('ok');
        }, INITIAL_WAIT_MS);
      });
      if (pendingPush) schedulePush(0);
    });

    client.on('message', function (topic, payload) {
      if (topic !== TOPIC) return;
      handleMessage(payload.toString());
    });

    /* A throttled background tab may miss messages. Re-subscribing asks the
       broker for the retained snapshot again; the merge is idempotent. */
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (client && connected) { try { client.subscribe(TOPIC, { qos: 1 }); } catch (e) {} }
      pendingRender = false;
      safeRoute();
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
        enabled: connected, lastSync: lastSync,
        lastError: lastError, mode: currentMode
      };
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
