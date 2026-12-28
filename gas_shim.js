/* 縦郎 GitHub版：GAS のかわりに、ブラウザの中で Code.gs を動かすしくみ（G4）
 * - DriveApp などを、端末の中の保存（IndexedDB）で置きかえる。
 * - Google でログインしたときは、同じ中身を Google ドライブの「縦郎」フォルダにも写す（権限は drive.file だけ）。
 *   開くときにドライブから新しいものを読み、書いたものは数秒あとにドライブへ送る。新しい方を残す。
 * - 履歴・フォント・定型文などはファイルなので、文書と同じように写す。大きいファイル（4MB より上）は分けて送る。
 * - 設定は、人ごとのもの（見た目の色、校正、音読の速さなど）だけを「設定.json」で端末の間にそろえる。
 *   画面の倍率やパネルの出し入れのように端末で変えたいものは、その端末の中だけに残す。
 * - Google ドキュメントへの書き出しは、Word の形を作ってドライブに送り、Google ドキュメントに変えてもらう（つないでいるときだけ）。
 * - google.script.run は、同じページの中の関数を順に呼ぶ。
 */
(function () {
  'use strict';
  var CLIENT_ID = '154578381506-ovcts1pjtocigi0jfkiggel7r0c4cbgi.apps.googleusercontent.com';
  var SCOPE = 'https://www.googleapis.com/auth/drive.file';
  var API = 'https://www.googleapis.com/drive/v3';
  var UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  var GIS_URL = 'https://accounts.google.com/gsi/client';
  var ROOT_NAME = '縦郎';
  var LS_MODE = 'tatero_mode';       // 'drive' か 'local'
  var LS_HINT = 'tatero_login_hint'; // 前にログインしたアカウント（この端末の中だけ）
  var DB_GUEST = 'tatero_store';
  var DB_VER = 1;
  var enc = new TextEncoder();
  var dec = new TextDecoder('utf-8');
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* なし */ } }

  // ---------- 保存（IndexedDB） ----------
  var db = null;
  function openDb(name) {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) return resolve(null);
      var rq = indexedDB.open(name, DB_VER);
      rq.onupgradeneeded = function () {
        var d = rq.result;
        if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('props')) d.createObjectStore('props', { keyPath: 'k' });
      };
      rq.onsuccess = function () { resolve(rq.result); };
      rq.onerror = function () { reject(rq.error); };
    });
  }
  function readAll(d, storeName) {
    return new Promise(function (resolve, reject) {
      if (!d) return resolve([]);
      var out = [];
      var rq = d.transaction(storeName, 'readonly').objectStore(storeName).openCursor();
      rq.onsuccess = function () { var c = rq.result; if (c) { out.push(c.value); c.continue(); } else resolve(out); };
      rq.onerror = function () { reject(rq.error); };
    });
  }
  var dirty = new Set();
  var dirtyProps = new Set();
  var flushing = Promise.resolve();
  function flush() {
    if (!dirty.size && !dirtyProps.size) return flushing;
    var ids = Array.from(dirty); dirty.clear();
    var pk = Array.from(dirtyProps); dirtyProps.clear();
    if (drive.on) { ids.forEach(function (id) { drive.pending.add(id); }); schedulePush(); }
    if (!db) return flushing;
    flushing = flushing.then(function () {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(['items', 'props'], 'readwrite');
        var items = tx.objectStore('items'), ps = tx.objectStore('props');
        ids.forEach(function (id) { var o = all.get(id); if (o) items.put(o.toRecord()); else items.delete(id); });
        pk.forEach(function (k) { if (props.has(k)) ps.put({ k: k, v: props.get(k) }); else ps.delete(k); });
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error || new Error('保存できませんでした（端末の空きが足りないかもしれません）')); };
      });
    });
    return flushing;
  }

  // ---------- 小さな道具 ----------
  function iter(arr) { var i = 0; return { hasNext: function () { return i < arr.length; }, next: function () { return arr[i++]; } }; }
  function newId(p) {
    var a = new Uint8Array(16); crypto.getRandomValues(a);
    return p + Array.from(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function toBytes(data) {
    if (data instanceof Uint8Array) return new Uint8Array(data);
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (Array.isArray(data)) return Uint8Array.from(data, function (b) { return b & 255; });
    return enc.encode(String(data == null ? '' : data));
  }
  function signed(bytes) { var out = new Array(bytes.length); for (var i = 0; i < bytes.length; i++) out[i] = bytes[i] > 127 ? bytes[i] - 256 : bytes[i]; return out; }
  function b64(bytes) { var u = toBytes(bytes), s = ''; for (var i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }
  function notHere(what) { return new Error(what + 'は、この版ではまだ使えません'); }
  var lastStamp = 0;
  function stamp() { var t = Date.now(); if (t <= lastStamp) t = lastStamp + 1; lastStamp = t; return t; }

  // ---------- Blob ----------
  function GBlob(data, type, name) { this.bytes = toBytes(data); this.type = type || ''; this.name = name || ''; }
  GBlob.prototype.getBytes = function () { return signed(this.bytes); };
  GBlob.prototype.getDataAsString = function () { return dec.decode(this.bytes); };
  GBlob.prototype.getContentType = function () { return this.type; };
  GBlob.prototype.getName = function () { return this.name; };
  GBlob.prototype.setName = function (n) { this.name = n; return this; };

  // ---------- フォルダとファイル ----------
  var all = new Map();
  function children(folder, kind) {
    var out = [];
    all.forEach(function (o) { if (o.kind === kind && o.parentId === folder.id) out.push(o); });
    return out;
  }
  function Folder(rec) {
    this.kind = 'folder'; this.id = rec.id; this.name = rec.name; this.parentId = rec.parentId || null;
    this.trashed = !!rec.trashed; this.desc = rec.desc || '';
    this.created = rec.created || 0; this.updated = rec.updated || 0;
    all.set(this.id, this);
  }
  Folder.prototype.toRecord = function () { return { id: this.id, kind: 'folder', name: this.name, parentId: this.parentId, trashed: this.trashed, desc: this.desc, created: this.created, updated: this.updated }; };
  Folder.prototype.touch = function () { this.updated = stamp(); dirty.add(this.id); return this; };
  Folder.prototype.getId = function () { return this.id; };
  Folder.prototype.getName = function () { return this.name; };
  Folder.prototype.getUrl = function () { var m = drive.map.get(this.id); return m ? 'https://drive.google.com/drive/folders/' + m.id : ''; };
  Folder.prototype.isTrashed = function () { return this.trashed; };
  Folder.prototype.setTrashed = function (b) { this.trashed = !!b; return this.touch(); };
  Folder.prototype.getDescription = function () { return this.desc; };
  Folder.prototype.setDescription = function (d) { this.desc = String(d || ''); return this.touch(); };
  Folder.prototype.createFolder = function (name) { return new Folder({ id: newId('fold'), name: name, parentId: this.id, created: Date.now() }).touch(); };
  Folder.prototype.getFolders = function () { return iter(children(this, 'folder')); };
  Folder.prototype.getFoldersByName = function (name) { return iter(children(this, 'folder').filter(function (f) { return f.name === name; })); };
  Folder.prototype.getFiles = function () { return iter(children(this, 'file')); };
  Folder.prototype.getFilesByName = function (name) { return iter(children(this, 'file').filter(function (f) { return f.name === name; })); };
  Folder.prototype.createFile = function (blob, content, mime) {
    var b = blob instanceof GBlob ? blob : new GBlob(content, mime, blob);
    var now = stamp();
    return new File({ id: newId('file'), name: b.name, mime: b.type, bytes: b.bytes, parentId: this.id, created: now, updated: now }).touch();
  };

  function File(rec) {
    this.kind = 'file'; this.id = rec.id; this.name = rec.name; this.mime = rec.mime || '';
    this.bytes = rec.bytes instanceof Uint8Array ? rec.bytes : toBytes(rec.bytes || '');
    this.parentId = rec.parentId; this.trashed = !!rec.trashed; this.desc = rec.desc || '';
    this.created = rec.created || Date.now(); this.updated = rec.updated || this.created;
    all.set(this.id, this);
  }
  File.prototype.toRecord = function () { return { id: this.id, kind: 'file', name: this.name, mime: this.mime, bytes: this.bytes, parentId: this.parentId, trashed: this.trashed, desc: this.desc, created: this.created, updated: this.updated }; };
  File.prototype.touch = function () { dirty.add(this.id); return this; };
  File.prototype.getId = function () { return this.id; };
  File.prototype.getName = function () { return this.name; };
  File.prototype.setName = function (n) { this.name = n; this.updated = stamp(); return this.touch(); };
  File.prototype.getUrl = function () { var m = drive.map.get(this.id); return m ? 'https://drive.google.com/file/d/' + m.id + '/view' : ''; };
  File.prototype.getMimeType = function () { return this.mime; };
  File.prototype.getBlob = function () { return new GBlob(this.bytes, this.mime, this.name); };
  File.prototype.setContent = function (c) { this.bytes = enc.encode(String(c)); this.updated = stamp(); return this.touch(); };
  File.prototype.getDescription = function () { return this.desc; };
  File.prototype.setDescription = function (d) { this.desc = String(d || ''); this.updated = stamp(); return this.touch(); };
  File.prototype.getParents = function () { var p = all.get(this.parentId); return iter(p ? [p] : []); };
  File.prototype.isTrashed = function () { return this.trashed; };
  File.prototype.setTrashed = function (b) { this.trashed = !!b; this.updated = stamp(); return this.touch(); };
  File.prototype.getLastUpdated = function () { return new Date(this.updated); };
  File.prototype.getDateCreated = function () { return new Date(this.created); };
  File.prototype.getSize = function () { return this.bytes.length; };
  File.prototype.moveTo = function (folder) { this.parentId = folder.id; this.updated = stamp(); return this.touch(); };

  var ROOT_ID = 'root';
  function root() { return all.get(ROOT_ID) || new Folder({ id: ROOT_ID, name: ROOT_NAME, created: Date.now() }).touch(); }

  // ---------- GAS のサービスの代わり ----------
  var props = new Map();
  window.__tateroGas = {
    DriveApp: {
      getRootFolder: root,
      getFolderById: function (id) { var f = all.get(id); if (!f || f.kind !== 'folder') throw new Error('No item with the given ID could be found'); return f; },
      getFileById: function (id) { var f = all.get(id); if (!f || f.kind !== 'file') throw new Error('No item with the given ID could be found'); return f; }
    },
    Utilities: {
      newBlob: function (data, type, name) { return new GBlob(data, type, name); },
      base64Encode: function (bytes) { return b64(bytes); },
      base64Decode: function (s) { var b = atob(String(s)), u = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return signed(u); },
      formatDate: function (d, tz, pat) {
        var p = function (n) { return ('0' + n).slice(-2); };
        return String(pat).replace('yyyy', d.getFullYear()).replace('MM', p(d.getMonth() + 1)).replace('dd', p(d.getDate()))
          .replace('HH', p(d.getHours())).replace('mm', p(d.getMinutes())).replace('ss', p(d.getSeconds()))
          .replace(/\bM\b/, d.getMonth() + 1).replace(/\bd\b/, d.getDate());
      },
      getUuid: function () { return crypto.randomUUID ? crypto.randomUUID() : newId(''); },
      sleep: function () {}
    },
    LockService: { getUserLock: function () { return { tryLock: function () { return true; }, waitLock: function () {}, releaseLock: function () {} }; } },
    PropertiesService: {
      getUserProperties: function () {
        return {
          getProperty: function (k) { return props.has(k) ? props.get(k) : null; },
          setProperty: function (k, v) { var old = props.get(k); props.set(k, String(v)); dirtyProps.add(k); if (k === PROP_SETTINGS) noteSettings(old, String(v)); },
          deleteProperty: function (k) { props.delete(k); dirtyProps.add(k); }
        };
      }
    },
    DocumentApp: {
      ParagraphHeading: {}, HorizontalAlignment: {}, GlyphType: {}, ElementType: {},
      create: function () { throw notHere('Google ドキュメントへの書き出し'); }
    },
    UrlFetchApp: { fetch: function () { throw notHere('インターネットの画像の取り込み'); } },
    HtmlService: { XFrameOptionsMode: {}, createTemplateFromFile: function () { throw notHere('この働き'); }, createHtmlOutputFromFile: function () { return { getContent: function () { return ''; } }; } },
    ScriptApp: { getService: function () { return { getUrl: function () { return location.origin + location.pathname; } }; } },
    Logger: { log: function () {} }
  };

  // =================================================================
  // Google ドライブとつなぐ（drive.file：縦郎が作ったファイルだけを読み書きする）
  // =================================================================
  var drive = { on: false, user: null, rootDriveId: null, map: new Map(), pending: new Set(), timer: null, pushing: null, lost: false, failures: 0 };
  var token = null, tokenExp = 0, tokenClient = null, tokenWait = null;

  function loadGis() {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = GIS_URL; s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('Google のログインの部品を読めませんでした（通信を確かめてください）')); };
      document.head.appendChild(s);
    });
  }
  /** トークンをもらう。interactive は、ボタンを押したときだけ true にする（窓が開く） */
  function getToken(interactive) {
    if (token && Date.now() < tokenExp - 60000) return Promise.resolve(token);
    if (tokenWait) return tokenWait;
    tokenWait = loadGis().then(function () {
      return new Promise(function (resolve, reject) {
        var cb = function (res) {
          if (res && res.access_token) {
            token = res.access_token; tokenExp = Date.now() + (Number(res.expires_in) || 3600) * 1000;
            resolve(token);
          } else reject(new Error(res && res.error === 'access_denied' ? 'ドライブを使うことが許可されませんでした' : 'ログインできませんでした'));
        };
        if (!tokenClient) {
          tokenClient = google.accounts.oauth2.initTokenClient({
            client_id: CLIENT_ID, scope: SCOPE, callback: cb,
            error_callback: function (e) { reject(new Error(e && e.type === 'popup_closed' ? 'ログインの窓が閉じられました' : 'ログインの窓を開けませんでした（ポップアップを許可してください）')); }
          });
        } else tokenClient.callback = cb;
        var hint = lsGet(LS_HINT);
        tokenClient.requestAccessToken(interactive ? { prompt: hint ? '' : 'select_account', login_hint: hint || undefined } : { prompt: '', login_hint: hint || undefined });
      });
    });
    var p = tokenWait;
    p.then(function () { tokenWait = null; }, function () { tokenWait = null; });
    return p;
  }
  function AuthLost(msg) { var e = new Error(msg || 'ドライブとのつながりが切れました'); e.authLost = true; return e; }
  function api(method, url, body, headers) {
    if (!token || Date.now() >= tokenExp - 30000) return Promise.reject(AuthLost());
    var h = Object.assign({ Authorization: 'Bearer ' + token }, headers || {});
    return fetch(url, { method: method, headers: h, body: body }).then(function (r) {
      if (r.status === 401) { token = null; throw AuthLost(); }
      if (!r.ok) return r.text().then(function (t) { var e = new Error('ドライブが答えませんでした（' + r.status + '）'); e.detail = t.slice(0, 300); e.status = r.status; throw e; });
      return r;
    });
  }
  function apiJson(method, url, obj) {
    return api(method, url, obj ? JSON.stringify(obj) : undefined, obj ? { 'Content-Type': 'application/json; charset=UTF-8' } : null).then(function (r) { return r.json(); });
  }
  function q(s) { return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }
  var FIELDS = 'id,name,mimeType,parents,appProperties,description,trashed';

  function metaFor(o) {
    var m = {
      name: o.kind === 'folder' && o.id === ROOT_ID ? ROOT_NAME : (o.name || '名前なし'),
      appProperties: { tatero: '1', tid: o.id, k: o.kind, p: o.parentId || '', u: String(o.updated || 0), c: String(o.created || 0) },
      description: (o.desc || '').slice(0, 8000),
      trashed: !!o.trashed
    };
    if (o.kind === 'folder') m.mimeType = 'application/vnd.google-apps.folder';
    else { m.appProperties.m = (o.mime || '').slice(0, 90); m.mimeType = o.mime && /^[\w.+-]+\/[\w.+-]+$/.test(o.mime) ? o.mime : 'application/octet-stream'; }
    return m;
  }
  function multipart(meta, bytes, type) {
    var bd = 'tatero' + newId('');
    var body = '--' + bd + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) +
      '\r\n--' + bd + '\r\nContent-Type: ' + (type || 'application/octet-stream') + '\r\nContent-Transfer-Encoding: base64\r\n\r\n' + b64(bytes) +
      '\r\n--' + bd + '--';
    return { body: body, type: 'multipart/related; boundary=' + bd };
  }
  var BIG = 4 * 1024 * 1024;
  /** 大きいファイルは、場所をもらってから中身を送る（resumable）。うまくいかないときは multipart で送る */
  function sendBig(method, url, meta, bytes, type) {
    var sep = url.indexOf('?') >= 0 ? '&' : '?';
    return api(method, url + sep + 'uploadType=resumable', JSON.stringify(meta), {
      'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(bytes.length)
    }).then(function (r) {
      var loc = r.headers.get('Location') || r.headers.get('location');
      if (!loc || !/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files/.test(loc)) throw new Error('no location');
      return api('PUT', loc, bytes, { 'Content-Type': type });
    }).catch(function (e) {
      if (e && (e.authLost || e.status)) throw e;
      var mp = multipart(meta, bytes, type);
      return api(method, url + sep + 'uploadType=multipart', mp.body, { 'Content-Type': mp.type });
    }).then(function (r) { return r.json(); });
  }
  /** 1つを送る。親を先に送ってあること */
  function pushOne(id) {
    var o = all.get(id);
    if (!o) return Promise.resolve();
    var known = drive.map.get(id);
    var meta = metaFor(o);
    var parentDrive = o.id === ROOT_ID ? null : (drive.map.get(o.parentId) || {}).id;
    if (o.id !== ROOT_ID && !parentDrive) return Promise.reject(new Error('親のフォルダがまだドライブにありません'));
    if (!known) {
      if (parentDrive) meta.parents = [parentDrive];
      var p;
      if (o.kind === 'folder') p = apiJson('POST', API + '/files?fields=' + FIELDS, meta);
      else if (o.bytes.length > BIG) p = sendBig('POST', UPLOAD + '/files?fields=' + FIELDS, meta, o.bytes, meta.mimeType);
      else { var mp = multipart(meta, o.bytes, meta.mimeType); p = api('POST', UPLOAD + '/files?uploadType=multipart&fields=' + FIELDS, mp.body, { 'Content-Type': mp.type }).then(function (r) { return r.json(); }); }
      return p.then(function (f) { drive.map.set(id, { id: f.id, u: o.updated, parent: parentDrive }); if (id === ROOT_ID) drive.rootDriveId = f.id; });
    }
    var qs = '?fields=' + FIELDS;
    if (parentDrive && known.parent && known.parent !== parentDrive) qs += '&addParents=' + parentDrive + '&removeParents=' + known.parent;
    var done = function () { drive.map.set(id, { id: known.id, u: o.updated, parent: parentDrive || known.parent }); };
    if (o.kind === 'folder') return apiJson('PATCH', API + '/files/' + known.id + qs, meta).then(done);
    var mt = meta.mimeType; delete meta.mimeType;
    if (o.bytes.length > BIG) return sendBig('PATCH', UPLOAD + '/files/' + known.id + qs, meta, o.bytes, mt).then(done);
    var mp2 = multipart(meta, o.bytes, mt);
    return api('PATCH', UPLOAD + '/files/' + known.id + qs + '&uploadType=multipart', mp2.body, { 'Content-Type': mp2.type }).then(done);
  }
  /** フォントの分割アップロードなどの一時フォルダの中は、ドライブに送らない */
  function isTemp(o) { var p = o, d = 0; while (p && d < 50) { if (p.kind === 'folder' && /^_(upload|save)_/.test(p.name || '')) return true; p = all.get(p.parentId); d++; } return false; }
  function depth(o) { var d = 0, p = o; while (p && p.parentId && d < 50) { p = all.get(p.parentId); d++; } return d; }
  function schedulePush() {
    if (drive.timer) clearTimeout(drive.timer);
    drive.timer = setTimeout(pushPending, 1500);
    status();
  }
  function pushPending() {
    drive.timer = null;
    if (drive.pushing) return drive.pushing.then(function () { if (drive.pending.size || drive.settingsDirty) schedulePush(); });
    if (!drive.on || (!drive.pending.size && !drive.settingsDirty)) { status(); return Promise.resolve(); }
    Array.from(drive.pending).forEach(function (id) { var o = all.get(id); if (!o || isTemp(o)) drive.pending.delete(id); });
    var ids = Array.from(drive.pending);
    ids.sort(function (a, b) { var A = all.get(a), B = all.get(b); return (A.kind === 'folder' ? 0 : 1) - (B.kind === 'folder' ? 0 : 1) || depth(A) - depth(B); });
    drive.pushing = ids.reduce(function (chain, id) {
      return chain.then(function () { return pushOne(id).then(function () { drive.pending.delete(id); }); });
    }, Promise.resolve()).then(function () { return pushSettings(); }).then(function () {
      drive.failures = 0; drive.lost = false;
    }, function (e) {
      if (e && e.authLost) drive.lost = true;
      else { drive.failures++; if (window.console) console.warn('[縦郎] ドライブに送れませんでした', e && e.message, e && e.detail); if (drive.failures < 6) setTimeout(schedulePush, 4000 * drive.failures); }
    }).then(function () { drive.pushing = null; status(); });
    status();
    return drive.pushing;
  }
  /** ドライブから全部の一覧を読み、新しい方を手元に入れる。手元の方が新しいものは送る */
  function pullAll(progress) {
    var list = [];
    var page = function (tok) {
      var url = API + '/files?pageSize=1000&spaces=drive&fields=nextPageToken,files(' + FIELDS + ')&q=' +
        encodeURIComponent("appProperties has { key='tatero' and value='1' }") + (tok ? '&pageToken=' + encodeURIComponent(tok) : '');
      return apiJson('GET', url).then(function (r) { list = list.concat(r.files || []); return r.nextPageToken ? page(r.nextPageToken) : list; });
    };
    return page(null).then(function (files) {
      var need = [];
      files.forEach(function (f) {
        var a = f.appProperties || {};
        if (a.sync === 'settings') { if (!f.trashed && (!drive.settingsId || Number(a.u) > (drive.settingsU || 0))) { drive.settingsId = f.id; drive.settingsU = Number(a.u) || 0; } return; }
        if (!a.tid) return;
        var u = Number(a.u) || 0;
        drive.map.set(a.tid, { id: f.id, u: u, parent: (f.parents || [])[0] });
        if (a.tid === ROOT_ID) drive.rootDriveId = f.id;
        var local = all.get(a.tid);
        // ゴミ箱に入った履歴やフォントは、この端末になければ読まない（文書はゴミ箱の一覧に出すので読む）
        if (!local && f.trashed && a.k !== 'folder' && !/\.tatedoc\.json$/.test(f.name || '')) return;
        if (!local || (local.updated || 0) < u) need.push(f);
      });
      var done = 0;
      var getOne = function (f) {
        var a = f.appProperties;
        var rec = { id: a.tid, name: a.tid === ROOT_ID ? ROOT_NAME : f.name, parentId: a.p || null, trashed: !!f.trashed, desc: f.description || '', created: Number(a.c) || 0, updated: Number(a.u) || 0 };
        if (a.k === 'folder') { new Folder(rec); dirty.add(rec.id); done++; if (progress) progress(done, need.length); return Promise.resolve(); }
        return api('GET', API + '/files/' + f.id + '?alt=media').then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
          rec.mime = a.m || f.mimeType; rec.bytes = new Uint8Array(buf);
          new File(rec); dirty.add(rec.id); done++; if (progress) progress(done, need.length);
        });
      };
      // 4つずつ読む
      var queue2 = need.slice();
      var worker = function () { var f = queue2.shift(); return f ? getOne(f).then(worker) : Promise.resolve(); };
      return Promise.all([worker(), worker(), worker(), worker()]).then(function () {
        // 手元の方が新しいもの・ドライブにないものは送る
        all.forEach(function (o, id) { var m = drive.map.get(id); if ((!m || (o.updated || 0) > m.u) && !isTemp(o)) drive.pending.add(id); });
        var ids = Array.from(dirty); dirty.clear();
        return writeLocal(ids).then(function () {
          return readRemoteSettings().then(function (r) { if (r) applyRemoteSettings(r); return r; }, function (e) { if (e && e.authLost) throw e; return null; });
        }).then(function (r) {
          // この端末の方が新しい設定があれば送る
          var rk = r && r.keys && typeof r.keys === 'object' ? r.keys : {}, l = localSettings();
          if (Object.keys(l).some(function (k) { return !rk[k] || l[k].u > (Number(rk[k].u) || 0); })) drive.settingsDirty = true;
          return flush();
        }).then(function () { return files.length; });
      });
    });
  }
  function writeLocal(ids) {
    if (!db || !ids.length) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var tx = db.transaction('items', 'readwrite'), st = tx.objectStore('items');
      ids.forEach(function (id) { var o = all.get(id); if (o) st.put(o.toRecord()); });
      tx.oncomplete = function () { resolve(); }; tx.onerror = function () { reject(tx.error); };
    });
  }

  // ---------- 画面（はじめの選択と、つながりの表示） ----------
  var STYLE = '.tt-gate{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;background:rgba(246,243,236,.97);font-family:"Noto Sans JP",system-ui,sans-serif;color:#2b2b2b}' +
    '.tt-card{width:min(420px,calc(100vw - 32px));background:#fff;border-radius:18px;box-shadow:0 12px 40px rgba(0,0,0,.12);padding:28px 26px 22px;text-align:center}' +
    '.tt-mark{display:inline-flex;width:56px;height:56px;border-radius:14px;align-items:center;justify-content:center;background:linear-gradient(160deg,#2f5d8a,#1d3d5e);color:#fff;font:700 30px "Noto Serif JP",serif;margin-bottom:10px}' +
    '.tt-card h1{font:700 24px "Noto Serif JP",serif;margin:2px 0 4px}.tt-card p{font-size:14px;line-height:1.7;margin:8px 0;color:#555}' +
    '.tt-btn{display:block;width:100%;margin:10px 0 0;padding:13px 14px;border-radius:12px;border:1px solid #d6d2c8;background:#fff;font:600 15px inherit;font-family:inherit;cursor:pointer;color:#2b2b2b}' +
    '.tt-btn.primary{background:#2f5d8a;border-color:#2f5d8a;color:#fff}.tt-btn:disabled{opacity:.6;cursor:default}.tt-msg{min-height:1.4em;font-size:13px;color:#a33;margin-top:10px}' +
    '.tt-bar{position:fixed;left:50%;bottom:64px;transform:translateX(-50%);z-index:99999;background:#33302a;color:#fff;border-radius:12px;padding:10px 12px 10px 16px;font:14px system-ui,sans-serif;display:flex;gap:10px;align-items:center;box-shadow:0 6px 20px rgba(0,0,0,.25);max-width:calc(100vw - 24px)}' +
    '.tt-bar button{border:0;border-radius:9px;padding:7px 12px;background:#f4d58d;color:#33302a;font:600 13px system-ui,sans-serif;cursor:pointer;white-space:nowrap}' +
    '.web-note button{margin-left:8px;border:1px solid currentColor;background:transparent;color:inherit;border-radius:8px;padding:2px 8px;font:inherit;cursor:pointer}';
  function el(tag, attrs, text) { var e = document.createElement(tag); Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, attrs[k]); }); if (text != null) e.textContent = text; return e; }
  function addStyle() { if (document.getElementById('ttStyle')) return; var s = el('style', { id: 'ttStyle' }); s.textContent = STYLE; document.head.appendChild(s); }

  /** はじめの選択。結果は 'drive' か 'local' */
  function gate(again) {
    return new Promise(function (resolve) {
      addStyle();
      var g = el('div', { class: 'tt-gate', id: 'ttGate', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ttGateTitle' });
      var c = el('div', { class: 'tt-card' });
      c.appendChild(el('div', { class: 'tt-mark', 'aria-hidden': 'true' }, '縦'));
      c.appendChild(el('h1', { id: 'ttGateTitle' }, '縦郎'));
      c.appendChild(el('p', {}, again ? 'Google ドライブとつなぎ直します。' : '書いた文書を Google ドライブの「縦郎」フォルダに保存すると、パソコンとスマホのどちらでも開けます。'));
      var bGo = el('button', { class: 'tt-btn primary', id: 'ttLogin', type: 'button' }, 'Google でログインしてつなぐ');
      var bLocal = el('button', { class: 'tt-btn', id: 'ttLocal', type: 'button' }, 'つながずに使う（この端末だけに保存）');
      var msg = el('div', { class: 'tt-msg', id: 'ttMsg', role: 'status' });
      c.appendChild(bGo); c.appendChild(bLocal); c.appendChild(msg);
      var note = el('p', { style: 'font-size:12px;color:#888;margin-top:14px' }, '縦郎が読み書きするのは、縦郎が作ったファイルだけです。');
      var pv = el('a', { href: 'privacy.html', target: '_blank', rel: 'noopener', id: 'ttPrivacy', style: 'color:#2f5d8a;margin-left:6px' }, 'プライバシーポリシー');
      note.appendChild(pv); c.appendChild(note);
      g.appendChild(c); document.body.appendChild(g);
      bGo.focus();
      bGo.onclick = function () {
        bGo.disabled = bLocal.disabled = true; msg.style.color = '#555'; msg.textContent = 'ログインの窓を開いています…';
        connect(true, function (t) { msg.textContent = t; }).then(function () { resolve('drive'); }, function (e) {
          bGo.disabled = bLocal.disabled = false; msg.style.color = '#a33'; msg.textContent = e.message;
        });
      };
      bLocal.onclick = function () { lsSet(LS_MODE, 'local'); resolve('local'); };
    });
  }
  function hideGate() { var g = document.getElementById('ttGate'); if (g) g.remove(); }

  // ---------- 設定を端末の間でそろえる ----------
  var PROP_SETTINGS = 'TATEDOCS_SETTINGS';
  var PROP_SYNC = 'TATERO_SYNC_STAMPS'; // どの設定をいつ変えたか（この端末の中だけ）
  var SYNC_SETTING_KEYS = ['theme', 'privacyFilter', 'displayName', 'autosaveDelayMs', 'showMarks', 'pageGuides', 'autoTcy', 'autoPunct',
    'proofStyle', 'speechRate', 'speechPitch', 'wheelHorizontal', 'wheelSpeed'];
  var SYNC_LS_KEYS = ['tatero_proof_rules', 'tatero_epub_author'];
  var SETTINGS_NAME = '設定.json';
  var MAX_LS_VALUE = 200000;
  var lsSetRaw = Storage.prototype.setItem, lsRemoveRaw = Storage.prototype.removeItem;
  function stamps() { try { return JSON.parse(props.get(PROP_SYNC) || '{}') || {}; } catch (e) { return {}; } }
  function saveStamps(st) { props.set(PROP_SYNC, JSON.stringify(st)); dirtyProps.add(PROP_SYNC); }
  function parseObj(raw) { try { var o = JSON.parse(raw || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; } }
  function settingsChanged() { drive.settingsDirty = true; if (drive.on) schedulePush(); }
  /** Code.gs が設定を書いたとき、人ごとの設定で変わったものに時刻をつける */
  function noteSettings(oldRaw, newRaw) {
    var a = parseObj(oldRaw), b = parseObj(newRaw), st = stamps(), changed = false;
    SYNC_SETTING_KEYS.forEach(function (k) { if (b.hasOwnProperty(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k])) { st['s:' + k] = stamp(); changed = true; } });
    if (changed) { saveStamps(st); settingsChanged(); }
  }
  // 校正の自分ルールと、EPUB の作者名は、画面が localStorage に書く。書いたときに時刻をつける
  function noteLs(k) {
    var st = stamps(); st['l:' + k] = stamp(); saveStamps(st); settingsChanged();
    flush();
  }
  Storage.prototype.setItem = function (k, v) { lsSetRaw.call(this, k, v); if (this === window.localStorage && SYNC_LS_KEYS.indexOf(k) >= 0) noteLs(k); };
  Storage.prototype.removeItem = function (k) { lsRemoveRaw.call(this, k); if (this === window.localStorage && SYNC_LS_KEYS.indexOf(k) >= 0) noteLs(k); };
  /** この端末の、人ごとの設定（変えたことのあるものだけ） */
  function localSettings() {
    var st = stamps(), cur = parseObj(props.get(PROP_SETTINGS)), out = {};
    SYNC_SETTING_KEYS.forEach(function (k) { var u = st['s:' + k]; if (u && cur.hasOwnProperty(k)) out['s:' + k] = { v: cur[k], u: u }; });
    SYNC_LS_KEYS.forEach(function (k) { var u = st['l:' + k]; if (u) { var v = null; try { v = localStorage.getItem(k); } catch (e) { /* なし */ } out['l:' + k] = { v: v, u: u }; } });
    return out;
  }
  function okValue(key, v) {
    if (key.indexOf('l:') === 0) return v === null || (typeof v === 'string' && v.length <= MAX_LS_VALUE);
    return v === null || ['string', 'number', 'boolean'].indexOf(typeof v) >= 0 && String(v).length <= 200;
  }
  /** ドライブの設定のうち、この端末より新しいものを入れる。入れたら true */
  function applyRemoteSettings(remote) {
    var keys = remote && remote.keys && typeof remote.keys === 'object' ? remote.keys : {};
    var st = stamps(), cur = parseObj(props.get(PROP_SETTINGS)), changedProps = false, any = false;
    Object.keys(keys).forEach(function (key) {
      var e = keys[key]; if (!e || typeof e !== 'object') return;
      var u = Number(e.u) || 0;
      if (u <= (st[key] || 0) || !okValue(key, e.v)) return;
      var name = key.slice(2);
      if (key.indexOf('s:') === 0 && SYNC_SETTING_KEYS.indexOf(name) >= 0) { cur[name] = e.v; changedProps = true; }
      else if (key.indexOf('l:') === 0 && SYNC_LS_KEYS.indexOf(name) >= 0) {
        try { if (e.v === null) lsRemoveRaw.call(localStorage, name); else lsSetRaw.call(localStorage, name, e.v); } catch (x) { return; }
      } else return;
      st[key] = u; any = true;
    });
    if (changedProps) { props.set(PROP_SETTINGS, JSON.stringify(cur)); dirtyProps.add(PROP_SETTINGS); }
    if (any) saveStamps(st);
    return any;
  }
  function mergedSettings(remote) {
    var out = {}, l = localSettings(), r = remote && remote.keys && typeof remote.keys === 'object' ? remote.keys : {};
    Object.keys(r).forEach(function (k) { if (r[k] && okValue(k, r[k].v)) out[k] = { v: r[k].v, u: Number(r[k].u) || 0 }; });
    Object.keys(l).forEach(function (k) { if (!out[k] || l[k].u >= out[k].u) out[k] = l[k]; });
    return { format: 'tatero-settings', version: 1, keys: out };
  }
  function readRemoteSettings() {
    if (!drive.settingsId) return Promise.resolve(null);
    return api('GET', API + '/files/' + drive.settingsId + '?alt=media').then(function (r) { return r.text(); }).then(function (t) { return parseObj(t); });
  }
  /** 設定をドライブに送る（送る前にドライブの方を読んで、新しいものは残す） */
  function pushSettings() {
    if (!drive.settingsDirty) return Promise.resolve();
    drive.settingsDirty = false;
    return readRemoteSettings().then(function (remote) {
      if (remote) applyRemoteSettings(remote);
      var body = enc.encode(JSON.stringify(mergedSettings(remote)));
      var meta = { name: SETTINGS_NAME, appProperties: { tatero: '1', sync: 'settings', u: String(Date.now()) } };
      if (drive.settingsId) {
        var mp = multipart(meta, body, 'application/json');
        return api('PATCH', UPLOAD + '/files/' + drive.settingsId + '?uploadType=multipart&fields=id', mp.body, { 'Content-Type': mp.type });
      }
      if (!drive.rootDriveId) return Promise.reject(new Error('「縦郎」フォルダがまだドライブにありません'));
      meta.parents = [drive.rootDriveId]; meta.mimeType = 'application/json';
      var mp2 = multipart(meta, body, 'application/json');
      return api('POST', UPLOAD + '/files?uploadType=multipart&fields=id', mp2.body, { 'Content-Type': mp2.type }).then(function (r) { return r.json(); }).then(function (f) { drive.settingsId = f.id; });
    }).then(function () { return flush(); }, function (e) { drive.settingsDirty = true; throw e; });
  }

  /** ログインして、アカウントの保存場所を開き、ドライブと合わせる */
  function connect(interactive, say) {
    return getToken(interactive).then(function () {
      return apiJson('GET', API + '/about?fields=user(permissionId,emailAddress,displayName)');
    }).then(function (about) {
      drive.user = about.user || {};
      lsSet(LS_HINT, drive.user.emailAddress || '');
      lsSet(LS_MODE, 'drive');
      var acc = 'tatero_store_' + String(drive.user.permissionId || 'u').replace(/[^\w-]/g, '');
      return openDb(acc).then(function (d) { db = d; return Promise.all([readAll(db, 'items'), readAll(db, 'props')]); });
    }).then(function (res) {
      res[0].forEach(function (r) { if (r.kind === 'folder') new Folder(r); else new File(r); });
      res[1].forEach(function (r) { props.set(r.k, r.v); });
      var accountWasEmpty = !res[0].length;
      drive.on = true;
      if (say) say('ドライブから読み込んでいます…');
      return pullAll(function (n, m) { if (say) say('ドライブから読み込んでいます（' + n + '／' + m + '）'); }).then(function (count) {
        if (count === 0 && accountWasEmpty) return mergeGuest();
      });
    }).then(function () { return pushPending(); });
  }
  /** 初めてつないだとき、つながずに書いた文書（この端末の中）をドライブに入れる */
  function mergeGuest() {
    return openDb(DB_GUEST).then(function (g) { return Promise.all([readAll(g, 'items'), readAll(g, 'props'), g]); }).then(function (res) {
      if (!res[0].length) return;
      res[0].forEach(function (r) { if (r.kind === 'folder') new Folder(r); else new File(r); dirty.add(r.id); drive.pending.add(r.id); });
      res[1].forEach(function (r) { props.set(r.k, r.v); dirtyProps.add(r.k); });
      if (Object.keys(stamps()).length) drive.settingsDirty = true;
      if (res[2]) res[2].close();
      return flush();
    });
  }
  function status() {
    var n = document.getElementById('webNote');
    if (n) {
      n.textContent = '';
      if (drive.on) {
        n.appendChild(document.createTextNode('Google ドライブの「縦郎」フォルダに保存しています' + (drive.user && drive.user.emailAddress ? '（' + drive.user.emailAddress + '）' : '') + '。' + (drive.pending.size ? 'ドライブに送るのを待っているものが ' + drive.pending.size + ' 件あります。' : '')));
        var b1 = el('button', { type: 'button', id: 'ttLocalSwitch' }, 'この端末だけにする');
        b1.onclick = function () { lsSet(LS_MODE, 'local'); location.reload(); };
        n.appendChild(b1);
      } else {
        n.appendChild(document.createTextNode('この端末のこのブラウザの中だけに保存しています。'));
        var b2 = el('button', { type: 'button', id: 'ttDriveSwitch' }, 'Google ドライブとつなぐ');
        b2.onclick = function () { lsSet(LS_MODE, 'ask'); location.reload(); };
        n.appendChild(b2);
      }
      n.appendChild(el('a', { href: 'privacy.html', target: '_blank', rel: 'noopener', id: 'ttPrivacyNote', style: 'margin-left:10px;color:inherit;font-size:12px' }, 'プライバシーポリシー'));
    }
    var bar = document.getElementById('ttBar');
    if (drive.on && drive.lost) {
      if (!bar) {
        addStyle();
        bar = el('div', { class: 'tt-bar', id: 'ttBar', role: 'status' });
        bar.appendChild(el('span', {}, 'ドライブとのつながりが切れました。書いたものはこの端末に残っています。'));
        var b = el('button', { type: 'button', id: 'ttReconnect' }, 'つなぎ直す');
        b.onclick = function () {
          b.disabled = true;
          getToken(true).then(function () { drive.lost = false; bar.remove(); return pushPending(); }, function (e) { b.disabled = false; if (window.TD && TD.toast) TD.toast(e.message); });
        };
        bar.appendChild(b); document.body.appendChild(bar);
      }
    } else if (bar) bar.remove();
  }
  window.addEventListener('beforeunload', function (e) {
    if (drive.on && (drive.pending.size || drive.settingsDirty || drive.pushing)) { pushPending(); e.preventDefault(); e.returnValue = ''; }
  });
  // トークンが切れる少し前に、だまってもらい直す（窓が出ないときだけうまくいく）
  setInterval(function () {
    if (drive.on && token && Date.now() > tokenExp - 5 * 60000 && !tokenWait) getToken(false).then(function () { if (drive.pending.size || drive.settingsDirty) schedulePush(); }, function () { drive.lost = true; status(); });
  }, 60000);
  window.__tateroDrive = { state: drive, push: pushPending, pull: function () { return pullAll(); }, all: all };

  // ---------- はじまり ----------
  function startLocal() {
    return openDb(DB_GUEST).then(function (d) { db = d; return Promise.all([readAll(db, 'items'), readAll(db, 'props')]); }).then(function (res) {
      res[0].forEach(function (r) { if (r.kind === 'folder') new Folder(r); else new File(r); });
      res[1].forEach(function (r) { props.set(r.k, r.v); });
    });
  }
  var mode = lsGet(LS_MODE);
  var ready = (mode === 'local' ? Promise.resolve('local') : gate(mode === 'drive')).then(function (m) {
    return m === 'drive' ? null : startLocal();
  }).catch(function (e) {
    db = null;
    if (window.console) console.warn('[縦郎] 保存の準備ができませんでした', e);
  }).then(function () {
    hideGate();
    var tick = setInterval(function () { if (document.getElementById('webNote')) { status(); clearInterval(tick); } }, 300);
  });

  // ---------- 呼び出し ----------
  var queue = Promise.resolve();
  // ---------- Google ドキュメントへの書き出し ----------
  var DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  var EXPORT_NAME = '書き出し';
  function appFail(code, message) { return { ok: false, error: { code: code, message: message, detail: null } }; }
  /** 手元の「縦郎」→「書き出し」フォルダを用意し、ドライブでの場所を返す */
  function exportFolderDriveId() {
    var r = root();
    var f = children(r, 'folder').filter(function (x) { return x.name === EXPORT_NAME && !x.trashed; })[0];
    if (!f) f = r.createFolder(EXPORT_NAME);
    var m = drive.map.get(f.id);
    if (m && m.id) return Promise.resolve(m.id);
    drive.pending.add(r.id); drive.pending.add(f.id);
    return flush().then(function () { return pushPending(); }).then(function () {
      var m2 = drive.map.get(f.id);
      if (!m2 || !m2.id) throw new Error('「書き出し」フォルダをドライブに作れませんでした');
      return m2.id;
    });
  }
  function exportGdoc(payload) {
    if (!drive.on) return Promise.resolve(appFail('NEED_DRIVE', 'Google ドキュメントへの書き出しは、Google ドライブとつないでいるときに使えます。はじめの画面の「Google ドライブとつなぐ」からつないでください。'));
    if (drive.lost || !token) return Promise.resolve(appFail('NEED_DRIVE', 'ドライブとのつながりが切れています。「つなぎ直す」を押してから、もう一度書き出してください。'));
    var TD = window.TD;
    if (!TD || !TD.makeDocxBlob || !TD.exportScopeHtml || !TD.state || !TD.state.doc) return Promise.resolve(appFail('INVALID', '書き出す文書を開いてください。'));
    var all = TD.exportScopeAll ? TD.exportScopeAll() : false;
    var title = String((payload && payload.title) || TD.state.doc.title || '無題').slice(0, 100);
    return TD.makeDocxBlob(TD.exportScopeHtml(all), TD.state.doc.page, title).then(function (r) {
      return r.blob.arrayBuffer().then(function (buf) {
        return exportFolderDriveId().then(function (folderId) {
          var meta = { name: title, mimeType: 'application/vnd.google-apps.document', parents: [folderId], description: '縦郎から書き出し' };
          var bytes = new Uint8Array(buf);
          if (bytes.length > BIG) return sendBig('POST', UPLOAD + '/files?fields=id,webViewLink', meta, bytes, DOCX_MIME);
          var mp = multipart(meta, bytes, DOCX_MIME);
          return api('POST', UPLOAD + '/files?uploadType=multipart&fields=id,webViewLink', mp.body, { 'Content-Type': mp.type }).then(function (x) { return x.json(); });
        });
      }).then(function (f) {
        var notes = ['Google ドキュメントは縦書きにできないため、横書きで入ります'];
        if (r.genko) notes.push('。原稿用紙のマス目の線は入りません');
        return { ok: true, url: f.webViewLink || 'https://docs.google.com/document/d/' + f.id + '/edit', id: f.id, notes: notes };
      });
    }).catch(function (e) {
      if (e && e.authLost) { drive.lost = true; status(); return appFail('NEED_DRIVE', 'ドライブとのつながりが切れました。「つなぎ直す」を押してから、もう一度書き出してください。'); }
      return appFail('DRIVE_ERROR', 'Google ドキュメントを作れませんでした。少し待ってからもう一度試してください。');
    });
  }
  var WEB_FUNCS = { exportToGoogleDoc: exportGdoc };

  function call(name, args, ok, ng) {
    queue = queue.then(function () { return ready; }).then(function () {
      if (WEB_FUNCS[name]) return WEB_FUNCS[name].apply(null, args).then(function (v) { return flush().then(function () { return v; }); });
      var fn = window.__tateroServer && window.__tateroServer[name];
      if (typeof fn !== 'function' || /_$/.test(name)) throw new Error('no such function ' + name);
      var value = fn.apply(null, JSON.parse(JSON.stringify(args)));
      value = value === undefined ? null : JSON.parse(JSON.stringify(value));
      return flush().then(function () { return value; });
    }).then(function (v) { if (ok) setTimeout(function () { ok(v); }, 0); }, function (e) {
      dirty.clear(); dirtyProps.clear();
      if (ng) setTimeout(function () { ng(e instanceof Error ? e : new Error(String(e))); }, 0);
      else if (window.console) console.error(e);
    });
  }
  function runner(ok, ng) {
    return new Proxy({}, {
      get: function (t, name) {
        if (name === 'withSuccessHandler') return function (f) { return runner(f, ng); };
        if (name === 'withFailureHandler') return function (f) { return runner(ok, f); };
        if (name === 'withUserObject') return function () { return runner(ok, ng); };
        return function () { call(String(name), Array.prototype.slice.call(arguments), ok, ng); };
      }
    });
  }
  function setDocParam(params) {
    try {
      var u = new URL(location.href);
      if (params && params.doc) u.searchParams.set('doc', params.doc); else u.searchParams.delete('doc');
      history.replaceState(null, '', u.toString());
    } catch (e) { /* なし */ }
  }
  var g = window.google = window.google || {};
  g.script = {
    run: runner(null, null),
    history: { replace: function (s, p) { setDocParam(p); }, push: function (s, p) { setDocParam(p); }, setChangeHandler: function () {} },
    url: { getLocation: function (cb) { var qq = {}; new URL(location.href).searchParams.forEach(function (v, k) { qq[k] = v; }); cb({ parameter: qq, hash: location.hash.slice(1) }); } },
    host: { close: function () {}, setHeight: function () {}, setWidth: function () {}, editor: { focus: function () {} } }
  };
})();
