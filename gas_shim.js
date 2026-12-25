/* 縦郎 GitHub版：GAS のかわりに、ブラウザの中で Code.gs を動かすしくみ（G1）
 * - DriveApp などを、端末の中の保存（IndexedDB）で置きかえる。
 * - google.script.run は、同じページの中の関数を順に呼ぶ。
 * - 文書はこの端末のこのブラウザの中だけに残る（G2 で Google ドライブにつなぐ）。
 */
(function () {
  'use strict';
  var DB_NAME = 'tatero_store';
  var DB_VER = 1;
  var enc = new TextEncoder();
  var dec = new TextDecoder('utf-8');

  // ---------- 保存（IndexedDB） ----------
  var db = null;
  function openDb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) return resolve(null);
      var rq = indexedDB.open(DB_NAME, DB_VER);
      rq.onupgradeneeded = function () {
        var d = rq.result;
        if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('props')) d.createObjectStore('props', { keyPath: 'k' });
      };
      rq.onsuccess = function () { resolve(rq.result); };
      rq.onerror = function () { reject(rq.error); };
    });
  }
  function readAll(storeName) {
    return new Promise(function (resolve, reject) {
      if (!db) return resolve([]);
      var out = [];
      var rq = db.transaction(storeName, 'readonly').objectStore(storeName).openCursor();
      rq.onsuccess = function () { var c = rq.result; if (c) { out.push(c.value); c.continue(); } else resolve(out); };
      rq.onerror = function () { reject(rq.error); };
    });
  }
  var dirty = new Set();
  var dirtyProps = new Set();
  var flushing = Promise.resolve();
  function flush() {
    if (!db || (!dirty.size && !dirtyProps.size)) return flushing;
    var ids = Array.from(dirty); dirty.clear();
    var pk = Array.from(dirtyProps); dirtyProps.clear();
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
    if (Array.isArray(data)) return Uint8Array.from(data, function (b) { return b & 255; });
    return enc.encode(String(data == null ? '' : data));
  }
  function signed(bytes) { var out = new Array(bytes.length); for (var i = 0; i < bytes.length; i++) out[i] = bytes[i] > 127 ? bytes[i] - 256 : bytes[i]; return out; }
  function notHere(what) { return new Error(what + 'は、この版（端末の中だけに保存する試しの版）ではまだ使えません'); }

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
    all.set(this.id, this);
  }
  Folder.prototype.toRecord = function () { return { id: this.id, kind: 'folder', name: this.name, parentId: this.parentId, trashed: this.trashed, desc: this.desc }; };
  Folder.prototype.touch = function () { dirty.add(this.id); return this; };
  Folder.prototype.getId = function () { return this.id; };
  Folder.prototype.getName = function () { return this.name; };
  Folder.prototype.getUrl = function () { return ''; };
  Folder.prototype.isTrashed = function () { return this.trashed; };
  Folder.prototype.setTrashed = function (b) { this.trashed = !!b; return this.touch(); };
  Folder.prototype.getDescription = function () { return this.desc; };
  Folder.prototype.setDescription = function (d) { this.desc = String(d || ''); return this.touch(); };
  Folder.prototype.createFolder = function (name) { return new Folder({ id: newId('fold'), name: name, parentId: this.id }).touch(); };
  Folder.prototype.getFolders = function () { return iter(children(this, 'folder')); };
  Folder.prototype.getFoldersByName = function (name) { return iter(children(this, 'folder').filter(function (f) { return f.name === name; })); };
  Folder.prototype.getFiles = function () { return iter(children(this, 'file')); };
  Folder.prototype.getFilesByName = function (name) { return iter(children(this, 'file').filter(function (f) { return f.name === name; })); };
  Folder.prototype.createFile = function (blob, content, mime) {
    var b = blob instanceof GBlob ? blob : new GBlob(content, mime, blob);
    var now = Date.now();
    return new File({ id: newId('file'), name: b.name, mime: b.type, bytes: b.bytes, parentId: this.id, created: now, updated: now }).touch();
  };

  function File(rec) {
    this.kind = 'file'; this.id = rec.id; this.name = rec.name; this.mime = rec.mime || '';
    this.bytes = rec.bytes instanceof Uint8Array ? rec.bytes : toBytes(rec.bytes || '');
    this.parentId = rec.parentId; this.trashed = !!rec.trashed; this.desc = rec.desc || '';
    this.created = rec.created || Date.now(); this.updated = rec.updated || this.created;
    all.set(this.id, this);
  }
  var lastStamp = 0;
  function stamp() { var t = Date.now(); if (t <= lastStamp) t = lastStamp + 1; lastStamp = t; return t; }
  File.prototype.toRecord = function () { return { id: this.id, kind: 'file', name: this.name, mime: this.mime, bytes: this.bytes, parentId: this.parentId, trashed: this.trashed, desc: this.desc, created: this.created, updated: this.updated }; };
  File.prototype.touch = function () { dirty.add(this.id); return this; };
  File.prototype.getId = function () { return this.id; };
  File.prototype.getName = function () { return this.name; };
  File.prototype.setName = function (n) { this.name = n; this.updated = stamp(); return this.touch(); };
  File.prototype.getUrl = function () { return ''; };
  File.prototype.getMimeType = function () { return this.mime; };
  File.prototype.getBlob = function () { return new GBlob(this.bytes, this.mime, this.name); };
  File.prototype.setContent = function (c) { this.bytes = enc.encode(String(c)); this.updated = stamp(); return this.touch(); };
  File.prototype.getDescription = function () { return this.desc; };
  File.prototype.setDescription = function (d) { this.desc = String(d || ''); return this.touch(); };
  File.prototype.getParents = function () { var p = all.get(this.parentId); return iter(p ? [p] : []); };
  File.prototype.isTrashed = function () { return this.trashed; };
  File.prototype.setTrashed = function (b) { this.trashed = !!b; this.updated = stamp(); return this.touch(); };
  File.prototype.getLastUpdated = function () { return new Date(this.updated); };
  File.prototype.getDateCreated = function () { return new Date(this.created); };
  File.prototype.getSize = function () { return this.bytes.length; };
  File.prototype.moveTo = function (folder) { this.parentId = folder.id; return this.touch(); };

  var ROOT_ID = 'root';
  function root() { return all.get(ROOT_ID) || new Folder({ id: ROOT_ID, name: '端末の中' }).touch(); }

  // ---------- GAS のサービスの代わり ----------
  var props = new Map();
  var G = window.__tateroGas = {
    DriveApp: {
      getRootFolder: root,
      getFolderById: function (id) { var f = all.get(id); if (!f || f.kind !== 'folder') throw new Error('No item with the given ID could be found'); return f; },
      getFileById: function (id) { var f = all.get(id); if (!f || f.kind !== 'file') throw new Error('No item with the given ID could be found'); return f; }
    },
    Utilities: {
      newBlob: function (data, type, name) { return new GBlob(data, type, name); },
      base64Encode: function (bytes) { var u = toBytes(bytes), s = ''; for (var i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); },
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
          setProperty: function (k, v) { props.set(k, String(v)); dirtyProps.add(k); },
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

  // ---------- 呼び出し ----------
  var ready = openDb().then(function (d) {
    db = d;
    return Promise.all([readAll('items'), readAll('props')]);
  }).then(function (res) {
    res[0].forEach(function (r) { if (r.kind === 'folder') new Folder(r); else new File(r); });
    res[1].forEach(function (r) { props.set(r.k, r.v); });
  }).catch(function (e) {
    db = null;
    if (window.console) console.warn('[縦郎] 端末の保存が使えません', e);
  });

  var queue = Promise.resolve();
  function call(name, args, ok, ng) {
    queue = queue.then(function () { return ready; }).then(function () {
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
  window.google = {
    script: {
      run: runner(null, null),
      history: { replace: function (s, p) { setDocParam(p); }, push: function (s, p) { setDocParam(p); }, setChangeHandler: function () {} },
      url: { getLocation: function (cb) { var q = {}; new URL(location.href).searchParams.forEach(function (v, k) { q[k] = v; }); cb({ parameter: q, hash: location.hash.slice(1) }); } },
      host: { close: function () {}, setHeight: function () {}, setWidth: function () {}, editor: { focus: function () {} } }
    }
  };
})();
