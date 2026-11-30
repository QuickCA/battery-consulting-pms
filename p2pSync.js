/* ============================================================
   P2P Sync — realtime cross-computer sync WITHOUT any server/account
   ------------------------------------------------------------
   Uses PeerJS public signaling + WebRTC data channels. One browser
   acts as HOST (keeps the window open) and shows a join code. Other
   browsers enter that code to become CLIENTS. All data is exchanged
   directly between browsers — nothing is stored on any server.

     - On connect: client sends hello with its local DB; host merges,
       applies, then replies with the merged full snapshot.
     - On any local save: host broadcasts to all clients; clients send
       to host (host re-broadcasts to the others).
     - Receivers merge with mergeDB (fingerprint de-dup, no data loss)
       and apply via saveLocal()/route() — never re-enter saveDB(), so
       no echo loop.
     - If the host is offline, clients fall back to local-only and
       auto-reconnect every 5s; pending local data is re-sent on connect.
   ============================================================ */
(function () {
  'use strict';

  var RECONNECT_MS = 5000;
  var TICK_MS = 1500;
  var K = { role: 'pms.p2p.role', host: 'pms.p2p.hostId', target: 'pms.p2p.target' };

  function lsGet(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function en() { try { return !!(window.I18N && window.I18N.lang === 'en'); } catch (e) { return false; } }
  function api() { return window.__PMS_API__; }
  function errText(e) { return (e && (e.type || e.message)) || 'ERROR'; }

  var role = lsGet(K.role);            // '' | 'host' | 'client'
  var hostId = lsGet(K.host);
  var target = lsGet(K.target);
  var peer = null;
  var conns = [];                      // host: connected client connections
  var hostConn = null;                 // client: connection to the host
  var enabled = false;                 // data channel usable
  var applying = false;                // applying remote data (suppress re-broadcast)
  var lastError = '';
  var reconnectTimer = null;
  var started = false;

  function genId() { return 'pms-' + Math.random().toString(36).slice(2, 8).toUpperCase(); }
  function openConns() { return conns.filter(function (c) { return c && c.open; }); }

  function send(conn, type, data) {
    if (!conn || !conn.open) return;
    try { conn.send({ type: type, from: role, senderId: peer && peer.id, stamp: Date.now(), data: data }); }
    catch (e) {}
  }

  /* Merge remote DB into local using the same de-dup logic as JSON import.
     Returns true only when records actually changed. */
  function applyIncoming(data) {
    if (!data || applying) return false;
    var a = api();
    if (!a) return false;
    var before = '', after = '', merged;
    try { before = JSON.stringify(a.getDB()); } catch (e) {}
    try { merged = a.merge(a.getDB(), data); } catch (e) { return false; }
    try { after = JSON.stringify(merged); } catch (e) { return false; }
    if (before === after) return false;          // idempotent: nothing new
    applying = true;
    try {
      a.setDB(merged);
      a.saveLocal();                              // does NOT trigger saveDB()/echo
      a.route();
    } finally { applying = false; }
    return true;
  }

  function broadcast(data, exclude) {
    openConns().forEach(function (c) { if (c !== exclude) send(c, 'update', data); });
  }

  function handleData(msg, conn) {
    if (!msg || !msg.type) return;
    var a = api();
    if (!a) return;
    if (msg.type === 'hello') {
      // A client just connected: merge its data, then send the merged snapshot.
      var changed = applyIncoming(msg.data);
      if (changed) broadcast(a.getDB(), conn);
      send(conn, 'snapshot', a.getDB());
    } else if (msg.type === 'snapshot' || msg.type === 'update') {
      var ch = applyIncoming(msg.data);
      if (role === 'host' && ch) broadcast(a.getDB(), conn);
      // client does NOT echo back to host — host already has the latest.
    }
  }

  function hostOnConnection(conn) {
    conns.push(conn);
    conn.on('open', function () { send(conn, 'snapshot', api().getDB()); refresh(); });
    conn.on('data', function (m) { handleData(m, conn); });
    conn.on('close', function () { conns = conns.filter(function (c) { return c !== conn; }); refresh(); });
    conn.on('error', function (e) { lastError = errText(e); refresh(); });
  }

  function startPeer(cb) {
    if (peer) { cb && cb(); return; }
    if (typeof window.Peer !== 'function') { lastError = 'LIB_NOT_LOADED'; refresh(); return; }
    var id = role === 'host' ? hostId : genId();
    try { peer = new Peer(id, { debug: 0 }); }
    catch (e) { lastError = errText(e); refresh(); return; }
    peer.on('open', function () { lastError = ''; cb && cb(); refresh(); });
    peer.on('error', function (e) {
      lastError = errText(e);
      if (role === 'client') scheduleReconnect();
      refresh();
    });
    if (role === 'host') peer.on('connection', hostOnConnection);
  }

  function doConnect() {
    if (!peer || !target) return;
    clearTimeout(reconnectTimer);
    try {
      hostConn = peer.connect(target, { reliable: true });
      hostConn.on('open', function () {
        enabled = true; lastError = '';
        send(hostConn, 'hello', api().getDB());
        refresh();
      });
      hostConn.on('data', function (m) { handleData(m, hostConn); });
      hostConn.on('close', function () { enabled = false; refresh(); scheduleReconnect(); });
      hostConn.on('error', function (e) { enabled = false; lastError = errText(e); refresh(); scheduleReconnect(); });
    } catch (e) { lastError = errText(e); refresh(); scheduleReconnect(); }
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(function () {
      if (role === 'client' && target && !(hostConn && hostConn.open)) doConnect();
    }, RECONNECT_MS);
  }

  /* Hooked from app.js saveDB(): broadcast local changes. */
  function onLocalSave() {
    if (!enabled || applying) return;
    var d = api() && api().getDB();
    if (!d) return;
    if (role === 'host') broadcast(d, null);
    else if (hostConn && hostConn.open) send(hostConn, 'update', d);
  }

  function broadcastNow() {
    var d = api() && api().getDB();
    if (!d) return false;
    if (role === 'host') { broadcast(d, null); return openConns().length > 0; }
    if (role === 'client' && hostConn && hostConn.open) { send(hostConn, 'update', d); return true; }
    return false;
  }

  function setHost() {
    role = 'host'; lsSet(K.role, role);
    if (!hostId) { hostId = genId(); lsSet(K.host, hostId); }
    target = ''; lsSet(K.target, '');
    enabled = false;
    startPeer(function () { enabled = true; });
    refresh();
  }

  function connectTo(id) {
    id = String(id || '').trim();
    if (!id) return false;
    target = id; lsSet(K.target, id);
    role = 'client'; lsSet(K.role, role);
    enabled = false;
    startPeer(function () { doConnect(); });
    refresh();
    return true;
  }

  function disconnect() {
    clearTimeout(reconnectTimer);
    if (hostConn) { try { hostConn.close(); } catch (e) {} hostConn = null; }
    if (peer) { try { peer.destroy(); } catch (e) {} peer = null; }
    conns = []; enabled = false; role = '';
    lsSet(K.role, ''); lsSet(K.target, '');
    refresh();
  }

  function resetHostId() {
    hostId = genId(); lsSet(K.host, hostId);
    if (role === 'host' && peer) {
      try { peer.destroy(); } catch (e) {}
      peer = null; conns = []; enabled = false;
      startPeer(function () { enabled = true; });
    }
    refresh();
  }

  function refresh() {
    var el = document.getElementById('syncBadge');
    var label, cls, title;
    var n = openConns().length;
    if (role === 'host') {
      label = en() ? ('P2P Host (' + n + ')') : ('P2P 主机 (' + n + ')');
      cls = (peer && !lastError) ? 'sync-ok' : 'sync-error';
      title = en() ? ('Code: ' + (hostId || '-') + ' — keep this window open')
                   : ('连接码：' + (hostId || '-') + '，请保持此窗口常开');
    } else if (role === 'client') {
      label = en() ? (enabled ? 'P2P Connected' : 'P2P Connecting…')
                   : (enabled ? 'P2P 已连接' : 'P2P 连接中…');
      cls = enabled ? 'sync-ok' : 'sync-error';
      title = en() ? ('Host: ' + (target || '-') + (lastError ? ' | ' + lastError : ''))
                   : ('主机：' + (target || '-') + (lastError ? ' | ' + lastError : ''));
    } else {
      label = en() ? 'Local only' : '仅本机';
      cls = 'sync-local';
      title = en() ? 'Enable P2P sync in Data Management' : '在数据管理页启用 P2P 同步';
    }
    if (el) { el.textContent = label; el.className = 'sync-badge ' + cls; el.title = title; }
    updateUI();
  }

  function updateUI() {
    function set(id, val) { var e = document.getElementById(id); if (e) e.textContent = val; }
    set('p2pHostId', hostId || '-');
    set('p2pConnCount', String(openConns().length));
    set('p2pState', role === 'host' ? (en() ? 'Hosting' : '主机运行中')
      : (role === 'client' ? (enabled ? (en() ? 'Connected' : '已连接') : (en() ? 'Connecting…' : '连接中…'))
      : (en() ? 'Not enabled' : '未启用')));
    var hc = document.getElementById('p2pHostCard');
    var cc = document.getElementById('p2pClientCard');
    if (hc) hc.style.display = role === 'host' ? '' : 'none';
    if (cc) cc.style.display = role === 'client' ? '' : 'none';
  }

  function onClick(e) {
    var t = e.target.closest('[data-p2p]');
    if (!t) return;
    var act = t.getAttribute('data-p2p');
    if (act === 'host') { setHost(); toast(en() ? 'Host started — share the code' : '主机已启动，请把连接码发给同事'); }
    else if (act === 'client') {
      var inp = document.getElementById('p2pTargetInput');
      var id = inp && inp.value.trim();
      if (!id) { toast(en() ? 'Enter the host code' : '请输入主机的连接码'); return; }
      connectTo(id); toast(en() ? 'Connecting…' : '正在连接…');
    }
    else if (act === 'disconnect') { disconnect(); toast(en() ? 'Disconnected' : '已断开'); }
    else if (act === 'reset') { resetHostId(); toast(en() ? 'Code reset' : '连接码已重置'); }
    else if (act === 'copy') {
      try { navigator.clipboard.writeText(hostId || ''); } catch (e) {}
      toast(en() ? 'Copied' : '已复制连接码');
    }
    else if (act === 'sync') {
      var ok = broadcastNow();
      toast(ok ? (en() ? 'Synced to peers' : '已同步到其他电脑') : (en() ? 'No peer connected' : '没有已连接的电脑'));
    }
  }

  window.P2PSync = {
    init: function () {
      if ((window.SYNC_MODE || 'p2p') !== 'p2p') return;
      if (!started) { started = true; setInterval(refresh, TICK_MS); }
      if (role === 'host' && hostId) startPeer(function () { enabled = true; });
      else if (role === 'client' && target) startPeer(function () { doConnect(); });
      else refresh();
      document.addEventListener('click', onClick, true);
    },
    onLocalSave: onLocalSave,
    broadcast: broadcastNow,
    setHost: setHost,
    connect: connectTo,
    disconnect: disconnect,
    resetHostId: resetHostId,
    status: function () {
      return { active: !!role, role: role, hostId: hostId, target: target,
               connCount: conns.length, enabled: enabled, lastError: lastError };
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { window.P2PSync.init(); });
  else window.P2PSync.init();
})();
