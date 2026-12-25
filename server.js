/* 縦郎 GitHub版：Code.gs をブラウザの中で動かす箱（tools/build_web.py が作る） */
(function (DriveApp, Utilities, LockService, PropertiesService, DocumentApp, UrlFetchApp, HtmlService, ScriptApp, Logger) {
/**
 * 縦郎（縦書きワープロ）サーバー側 Code.gs
 * 版: 2026-12-24 v2（新フェーズ1：複数シート・カスタムフォント・ユーザーデータを追加）
 * ※ 保存フォルダ名は命令書どおり TateDocs_Files / TateDocs_Fonts のまま。
 *
 * 役割
 *   - Webアプリの入口（doGet）と HTML の読み込み（include）
 *   - Googleドライブの専用フォルダ「TateDocs_Files」の作成と管理
 *   - 文書（.tatedoc.json）の一覧・新規作成・読込・保存・名前変更・コピー・ゴミ箱
 *   - 変更履歴（自動・手動スナップショット、復元、版からコピー）
 *   - テンプレート（白紙、小説原稿、作文・原稿用紙、挨拶状、レポート、式辞・祝辞）
 *   - 書き出し（Googleドキュメント、テキスト、青空文庫形式、HTML）
 *   - 画面の設定（テーマ、ホイール横スクロールなど）の保存
 *   - 1つの文書に複数のシート（本編・プロット・設定資料など）
 *   - カスタムフォントの保存と配信（TateDocs_Fonts フォルダ、分割アップロード・分割ダウンロード）
 *   - 定型文・Google Fonts の追加リストなど、ユーザーごとのデータ（ドライブのJSON）
 *
 * 画面（クライアント）から呼べる関数は名前の最後に「_」が付いていないものだけ。
 * 「_」で終わる関数は google.script.run から呼べない内部用。
 *
 * 戻り値は必ず { ok: true, ... } か { ok: false, error: { code, message } } の形。
 * 日付は ISO 文字列で返す（google.script.run は Date を受け渡せないため）。
 */

// ===================================================================
// 1. 定数
// ===================================================================

var APP_NAME = '縦郎';
var APP_VERSION = '2026-12-25 v21';
var SCHEMA_VERSION = 2;

var ROOT_FOLDER_NAME = 'TateDocs_Files';
var FONT_FOLDER_NAME = 'TateDocs_Fonts';
var USER_DATA_FILE = '_ユーザーデータ.json';
var HISTORY_FOLDER_NAME = '_履歴';
var EXPORT_FOLDER_NAME = '書き出し';
var DOC_SUFFIX = '.tatedoc.json';
var DOC_MIME = 'application/json';
var DEFAULT_TITLE = '無題のドキュメント';

var PROP_ROOT_FOLDER_ID = 'TATEDOCS_ROOT_FOLDER_ID';
var PROP_SETTINGS = 'TATEDOCS_SETTINGS';
var PROP_FONT_FOLDER_ID = 'TATEDOCS_FONT_FOLDER_ID';

// File.setContent / createFile(文字列) は 10MB が上限のため、少し余裕を持たせる
var MAX_DOC_BYTES = 9.5 * 1024 * 1024;
var MAX_TITLE_LENGTH = 100;
var MAX_COMMENTS = 2000;
var MAX_COMMENT_TEXT = 5000;
var MAX_IMAGE_FETCH_BYTES = 8 * 1024 * 1024;

var AUTO_SNAPSHOT_INTERVAL_MS = 10 * 60 * 1000; // 自動の履歴は10分に1回まで
var MAX_AUTO_SNAPSHOTS = 50;                    // 自動の履歴は新しい50件を残す
var MAX_MANUAL_SNAPSHOTS = 100;                 // 手動の履歴の上限

var LOCK_WAIT_MS = 15000;
var LIST_LIMIT_MAX = 500;
var MAX_SHEETS = 50;
var MAX_SHEET_NAME = 30;
var MAX_DICTIONARY = 2000;

// カスタムフォント
var FONT_EXTS = { ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2' };
var MAX_FONT_BYTES = 20 * 1024 * 1024;        // これを超えるフォントは受け付けない
var RECOMMENDED_FONT_BYTES = 10 * 1024 * 1024; // これより大きいと画面で注意を出す
var FONT_CHUNK_BASE64_MAX = 4 * 1024 * 1024;  // 1回に送るBase64の上限
var FONT_DOWNLOAD_CHUNK = 3 * 1024 * 1024;    // 1回に返すバイト数（Base64前）
var MAX_FONTS = 60;

// 用紙の大きさ（mm、縦置きの幅×高さ）
var PAGE_SIZES = {
  A3: { label: 'A3', width: 297, height: 420 },
  A4: { label: 'A4', width: 210, height: 297 },
  B4: { label: 'B4', width: 257, height: 364 },
  B5: { label: 'B5', width: 182, height: 257 },
  A5: { label: 'A5', width: 148, height: 210 },
  bunko: { label: '文庫', width: 105, height: 148 },
  shinsho: { label: '新書', width: 103, height: 182 },
  hagaki: { label: 'はがき', width: 100, height: 148 },
  custom: { label: '自由サイズ', width: 0, height: 0 },
  scroll: { label: '自由スクロール', width: 0, height: 0 }
};

// 最初から使えるフォント（Google Fonts）。ほかに、ユーザーが追加したフォントの名前も使える（isFontName_ で確かめる）
var FONT_FAMILIES = [
  'Noto Serif JP', 'Noto Sans JP', 'BIZ UDMincho', 'BIZ UDGothic',
  'Shippori Mincho', 'Klee One', 'Yuji Syuku'
];

// 画面の設定の初期値（キーはこの一覧にあるものだけ保存する）
var DEFAULT_SETTINGS = {
  theme: 'light',            // light（標準）| sepia（リラックス）| navy（プロフェッショナル）| board（黒板）
  privacyFilter: false,      // のぞき見防止
  wheelHorizontal: true,     // ホイールの上下を横スクロールに変える
  wheelSpeed: 1,             // 横スクロールの速さ（0.5〜3）
  zoom: 100,                 // 25〜200（%）
  zoomFit: true,             // ページの高さを画面に合わせる
  zoomFitExact: false,       // true のときはページ全体が入るまで小さくする
  displayName: '自分',       // コメントに出す名前
  autosaveDelayMs: 2000,     // 入力が止まってから保存までの時間
  showOutline: true,
  showPalette: true,         // 右のツールパレット
  showRulers: true,
  showFunctionBar: true,     // 下のファンクションキーの帯
  showMarks: false,          // 編集記号（改行・空白）
  pageGuides: true,
  focusMode: false,
  autoTcy: true,             // 2桁の半角数字を自動で縦中横
  autoPunct: true,           // ... → …… など
  viewMode: 'image',         // draft | image | print | spread（原稿用紙は文書の設定）
  phase: 'edit',             // edit | outline | layout | proof | viewer
  proofStyle: 'novel',       // novel | business | paper | custom
  speechRate: 1,
  speechPitch: 1,
  speechVoice: '',
  lastDocId: ''
};

// ===================================================================
// 2. Webアプリの入口
// ===================================================================

/**
 * Webアプリを開いたときに呼ばれる。?doc=ファイルID で文書を直接開ける。
 */
function doGet(e) {
  var template = HtmlService.createTemplateFromFile('index');
  var docParam = (e && e.parameter && e.parameter.doc) ? String(e.parameter.doc) : '';
  template.initialDocId = isValidId_(docParam) ? docParam : '';
  template.appVersion = APP_VERSION;
  return template.evaluate()
    .setTitle(APP_NAME + '｜縦書きワープロ')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

/**
 * index.html から <?!= include('styles'); ?> のように呼んで、別ファイルの中身を埋め込む。
 */
function include(filename) {
  var allowed = ['styles', 'script_core', 'script_typography_fonts', 'script_review_io'];
  if (allowed.indexOf(filename) === -1) {
    throw new Error('読み込めないファイル名です: ' + filename);
  }
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

// ===================================================================
// 3. 画面から呼ぶ関数（API）
// ===================================================================

/**
 * 画面を開いた直後に1回呼ぶ。設定・最近の文書・テンプレート一覧・用紙サイズなどをまとめて返す。
 */
function getBootstrap() {
  return api_(function () {
    var root = getRootFolder_();
    var settings = readSettings_();
    var recent = listDocumentsInternal_(root, { sort: 'modified', order: 'desc', limit: 20, query: '' });
    var appUrl = '';
    try { appUrl = ScriptApp.getService().getUrl() || ''; } catch (err) { appUrl = ''; }
    return {
      appName: APP_NAME,
      appVersion: APP_VERSION,
      schemaVersion: SCHEMA_VERSION,
      appUrl: appUrl,
      rootFolder: { id: root.getId(), url: root.getUrl(), name: ROOT_FOLDER_NAME },
      settings: settings,
      recentDocuments: recent,
      templates: getTemplateList_(),
      pageSizes: PAGE_SIZES,
      fontFamilies: FONT_FAMILIES,
      customFonts: listFontsInternal_(),
      userData: readUserData_(),
      defaultPage: defaultPage_(),
      limits: {
        maxDocBytes: MAX_DOC_BYTES,
        maxTitleLength: MAX_TITLE_LENGTH,
        autoSnapshotIntervalMs: AUTO_SNAPSHOT_INTERVAL_MS,
        maxFontBytes: MAX_FONT_BYTES,
        recommendedFontBytes: RECOMMENDED_FONT_BYTES,
        fontChunkBase64Max: FONT_CHUNK_BASE64_MAX,
        maxSheets: MAX_SHEETS
      },
      serverTime: nowIso_()
    };
  });
}

/**
 * 文書の一覧。options = { query, sort: 'modified'|'name'|'created', order: 'asc'|'desc', limit }
 */
function listDocuments(options) {
  return api_(function () {
    var root = getRootFolder_();
    var opts = normalizeListOptions_(options);
    return { documents: listDocumentsInternal_(root, opts) };
  });
}

/**
 * 新規作成。options = { title, templateId }
 */
function createDocument(options) {
  return api_(function () {
    var opts = options || {};
    var templateId = typeof opts.templateId === 'string' ? opts.templateId : 'blank';
    var tpl = getTemplateById_(templateId) || getTemplateById_('blank');
    var title = sanitizeTitle_(opts.title || tpl.defaultTitle || DEFAULT_TITLE);
    var now = nowIso_();
    var doc = normalizeDoc_({
      format: 'tatedoc',
      title: title,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      sheets: tpl.sheets,
      page: tpl.page,
      comments: [],
      dictionary: [],
      meta: { templateId: tpl.id, lastAutoSnapshotAt: '', appVersion: APP_VERSION }
    });
    return withLock_(function () {
      var root = getRootFolder_();
      var file = writeNewDocFile_(root, doc);
      rememberLastDoc_(file.getId());
      return { document: toClientDoc_(file, doc) };
    });
  });
}

/**
 * 文書を開く。
 */
function openDocument(docId) {
  return api_(function () {
    var file = getDocFile_(docId);
    var doc = readDocJson_(file);
    rememberLastDoc_(file.getId());
    return { document: toClientDoc_(file, doc) };
  });
}

/**
 * 保存。payload = { docId, baseRevision, title, sheets: [{ id, name, html }], activeSheetId, page, comments, dictionary, goal, force }
 * 他のタブなどで先に保存されていたら { ok:false, error:{ code:'CONFLICT' } } を返す。
 * force:true のときは上書きする（上書き前の状態は履歴に残す）。
 */
function saveDocument(payload) {
  return api_(function () {
    if (!payload || typeof payload !== 'object') throw appError_('INVALID', '保存する内容がありません。');
    var file = getDocFile_(payload.docId);
    return withLock_(function () {
      var current = readDocJson_(file);
      var base = toInt_(payload.baseRevision, -1);
      if (base !== current.revision && payload.force !== true) {
        throw appError_('CONFLICT', '別の画面で先に保存されています。最新の内容を読み込むか、上書きするかを選んでください。', {
          serverRevision: current.revision,
          serverUpdatedAt: current.updatedAt
        });
      }
      // 変わっていないシートと、もう保存してある画像は、画面から送られてこない。ドライブの中身で埋める
      if (payload.compact === true) expandCompactPayload_(payload, current, base);
      var snapshotCreated = false;
      if (base !== current.revision && payload.force === true) {
        // 上書きで消える内容を手動の履歴として残す
        createSnapshotInternal_(file, current, 'manual', '上書き前の自動控え');
        snapshotCreated = true;
      }
      var next = mergeDocForSave_(current, payload);
      var nowMs = Date.now();
      var lastSnapMs = parseIsoMs_(current.meta && current.meta.lastAutoSnapshotAt);
      var needAutoSnapshot = !lastSnapMs || (nowMs - lastSnapMs >= AUTO_SNAPSHOT_INTERVAL_MS);
      if (needAutoSnapshot) next.meta.lastAutoSnapshotAt = new Date(nowMs).toISOString();
      writeDocFile_(file, next);
      if (needAutoSnapshot) {
        createSnapshotInternal_(file, next, 'auto', '');
        pruneSnapshots_(file.getId());
        snapshotCreated = true;
      }
      return {
        revision: next.revision,
        title: next.title,
        savedAt: next.updatedAt,
        snapshotCreated: snapshotCreated
      };
    });
  });
}

/**
 * 名前の変更。戻り値の revision を画面側の baseRevision にする。
 */
function renameDocument(docId, newTitle) {
  return api_(function () {
    var file = getDocFile_(docId);
    return withLock_(function () {
      var doc = readDocJson_(file);
      doc.title = sanitizeTitle_(newTitle);
      doc.revision = doc.revision + 1;
      doc.updatedAt = nowIso_();
      writeDocFile_(file, doc);
      return { title: doc.title, revision: doc.revision, savedAt: doc.updatedAt };
    });
  });
}

/**
 * コピーを作成。options = { title, includeComments }
 */
function copyDocument(docId, options) {
  return api_(function () {
    var opts = options || {};
    var file = getDocFile_(docId);
    var src = readDocJson_(file);
    var copy = buildCopy_(src, opts.title || (src.title + ' のコピー'), opts.includeComments === true);
    return withLock_(function () {
      var newFile = writeNewDocFile_(getRootFolder_(), copy);
      rememberLastDoc_(newFile.getId());
      return { document: toClientDoc_(newFile, copy) };
    });
  });
}

/**
 * ゴミ箱へ移動（ドライブのゴミ箱から30日以内なら戻せる）。履歴フォルダも一緒に移す。
 */
function trashDocument(docId) {
  return api_(function () {
    var file = getDocFile_(docId);
    return withLock_(function () {
      var id = file.getId();
      file.setTrashed(true);
      var hist = findHistoryFolder_(id, false);
      if (hist) hist.setTrashed(true);
      var settings = readSettings_();
      if (settings.lastDocId === id) writeSettings_({ lastDocId: '' });
      return { trashed: true, docId: id };
    });
  });
}

/**
 * 変更履歴の一覧（新しい順）。中身は読まず、名前と説明だけで作るので速い。
 */
function listVersions(docId) {
  return api_(function () {
    var file = getDocFile_(docId);
    var folder = findHistoryFolder_(file.getId(), false);
    var versions = folder ? listSnapshotFiles_(folder) : [];
    return {
      versions: versions.map(function (v) {
        return {
          versionId: v.file.getId(),
          kind: v.kind,
          label: v.label,
          createdAt: v.createdAt,
          revision: v.revision,
          sizeBytes: v.file.getSize()
        };
      })
    };
  });
}

/**
 * 履歴の1件を読む（プレビュー用）。
 */
function getVersion(docId, versionId) {
  return api_(function () {
    var file = getDocFile_(docId);
    var snap = readSnapshot_(file.getId(), versionId);
    return {
      version: {
        versionId: versionId,
        kind: snap.kind,
        label: snap.label,
        createdAt: snap.createdAt,
        revision: snap.revision,
        title: snap.doc.title,
        sheets: snap.doc.sheets,
        page: snap.doc.page,
        comments: snap.doc.comments
      }
    };
  });
}

/**
 * 手動で今の状態を履歴に残す。label は「提出前」などの名前（空でもよい）。
 */
function createSnapshot(docId, label) {
  return api_(function () {
    var file = getDocFile_(docId);
    return withLock_(function () {
      var doc = readDocJson_(file);
      var snapFile = createSnapshotInternal_(file, doc, 'manual', sanitizeLabel_(label));
      pruneSnapshots_(file.getId());
      return { versionId: snapFile.getId(), createdAt: nowIso_() };
    });
  });
}

/**
 * 履歴の版に戻す。戻す前の状態も手動の履歴として残すので、戻したことを取り消せる。
 */
function restoreVersion(docId, versionId) {
  return api_(function () {
    var file = getDocFile_(docId);
    return withLock_(function () {
      var current = readDocJson_(file);
      var snap = readSnapshot_(file.getId(), versionId);
      createSnapshotInternal_(file, current, 'manual', '復元する前の控え');
      var restored = normalizeDoc_(snap.doc);
      restored.createdAt = current.createdAt;
      restored.revision = current.revision + 1;
      restored.updatedAt = nowIso_();
      restored.meta.lastAutoSnapshotAt = current.meta.lastAutoSnapshotAt || '';
      writeDocFile_(file, restored);
      pruneSnapshots_(file.getId());
      return { document: toClientDoc_(file, restored) };
    });
  });
}

/**
 * 履歴の版から新しい文書を作る。
 */
function copyFromVersion(docId, versionId, title) {
  return api_(function () {
    var file = getDocFile_(docId);
    var snap = readSnapshot_(file.getId(), versionId);
    var stamp = formatLocal_(new Date(parseIsoMs_(snap.createdAt) || Date.now()), 'M/d HH:mm');
    var copy = buildCopy_(snap.doc, title || (snap.doc.title + '（' + stamp + 'の版）'), false);
    return withLock_(function () {
      var newFile = writeNewDocFile_(getRootFolder_(), copy);
      rememberLastDoc_(newFile.getId());
      return { document: toClientDoc_(newFile, copy) };
    });
  });
}

/**
 * 履歴の1件を消す（ゴミ箱へ）。
 */
function deleteVersion(docId, versionId) {
  return api_(function () {
    var file = getDocFile_(docId);
    return withLock_(function () {
      var snapFile = getSnapshotFile_(file.getId(), versionId);
      snapFile.setTrashed(true);
      return { deleted: true, versionId: versionId };
    });
  });
}

/**
 * テンプレートの一覧（中身は含めない）。
 */
function getTemplates() {
  return api_(function () {
    return { templates: getTemplateList_() };
  });
}

/**
 * 画面の設定を読む。
 */
function getUserSettings() {
  return api_(function () {
    return { settings: readSettings_() };
  });
}

/**
 * 画面の設定を保存する（一覧にないキーは無視する）。
 */
function saveUserSettings(partial) {
  return api_(function () {
    var p = {};
    Object.keys(partial || {}).forEach(function (k) { if (k !== 'lastDocId') p[k] = partial[k]; });
    return { settings: writeSettings_(p) };
  });
}

/**
 * Googleドキュメントとして書き出す。
 * payload = { title, blocks: [...], page }
 * blocks の形は「5. 書き出し用のブロック形式」を参照。
 * Googleドキュメントは縦書きに対応していないため、横書きで出力し、ルビは「親文字（るび）」にする。
 */
function exportToGoogleDoc(payload) {
  return api_(function () {
    var p = payload || {};
    var blocks = normalizeBlocks_(p.blocks);
    var title = sanitizeTitle_(p.title || DEFAULT_TITLE);
    var page = normalizePage_(p.page);
    var result = buildGoogleDoc_(title, blocks, page);
    return result;
  });
}

/**
 * テキスト類の書き出し。payload = { title, blocks, page, format: 'txt'|'aozora'|'novel'|'html', rubyStyle: 'paren'|'none', newline: 'lf'|'crlf' }
 * novel は小説投稿サイト向け（ルビ ｜親文字《るび》、傍点 《《文字》》）。
 * 戻り値の content を画面側で Blob にしてダウンロードさせる。
 */
function buildTextExport(payload) {
  return api_(function () {
    var p = payload || {};
    var blocks = normalizeBlocks_(p.blocks);
    var title = sanitizeTitle_(p.title || DEFAULT_TITLE);
    var format = ['txt', 'aozora', 'html', 'novel'].indexOf(p.format) >= 0 ? p.format : 'txt';
    var nl = p.newline === 'crlf' ? '\r\n' : '\n';
    var content, ext, mime;
    if (format === 'aozora') {
      content = blocksToAozora_(title, blocks, nl);
      ext = '.txt'; mime = 'text/plain;charset=utf-8';
    } else if (format === 'novel') {
      content = blocksToNovelSite_(blocks, nl);
      ext = '.txt'; mime = 'text/plain;charset=utf-8';
    } else if (format === 'html') {
      content = blocksToHtml_(title, blocks, normalizePage_(p.page));
      ext = '.html'; mime = 'text/html;charset=utf-8';
    } else {
      content = blocksToPlainText_(blocks, p.rubyStyle === 'none' ? 'none' : 'paren', nl);
      ext = '.txt'; mime = 'text/plain;charset=utf-8';
    }
    var suffix = format === 'aozora' ? '_青空文庫形式' : (format === 'novel' ? '_投稿サイト形式' : '');
    return { filename: fileSafeName_(title) + suffix + ext, mimeType: mime, content: content };
  });
}

/**
 * URL で指定した画像を取り込む（画面側で縮小してから文書に入れる）。
 * http(s) の画像だけ。8MB まで。
 */
function fetchImageAsDataUrl(url) {
  return api_(function () {
    var u = String(url || '').trim();
    if (!/^https?:\/\/[^\s]+$/i.test(u)) throw appError_('INVALID', '画像のURLは http:// か https:// で始まるものにしてください。');
    var res;
    try {
      res = UrlFetchApp.fetch(u, { muteHttpExceptions: true, followRedirects: true });
    } catch (err) {
      throw appError_('FETCH_FAILED', '画像を取得できませんでした。URLを確かめてください。');
    }
    var code = res.getResponseCode();
    if (code < 200 || code >= 300) throw appError_('FETCH_FAILED', '画像を取得できませんでした（応答 ' + code + '）。');
    var blob = res.getBlob();
    var type = String(blob.getContentType() || '').toLowerCase().split(';')[0];
    var okTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
    if (okTypes.indexOf(type) === -1) throw appError_('INVALID', 'PNG・JPEG・GIF・WebP の画像だけ取り込めます。');
    var bytes = blob.getBytes();
    if (bytes.length > MAX_IMAGE_FETCH_BYTES) throw appError_('TOO_LARGE', '画像が大きすぎます（8MBまで）。');
    return { dataUrl: 'data:' + type + ';base64,' + Utilities.base64Encode(bytes), mimeType: type, sizeBytes: bytes.length };
  });
}

/**
 * 書き出したファイル（EPUB・テキスト・HTML）を、ドライブの「書き出し」フォルダに保存する。
 * GAS の画面の中でダウンロードが止められたときの代わり。meta = { fileName, mimeType, sizeBytes }
 * uploadExportChunk で Base64 を少しずつ送り、finishExportSave で仕上げる。
 */
var EXPORT_EXTS = { epub: 'application/epub+zip', txt: 'text/plain', html: 'text/html' };
var MAX_EXPORT_BYTES = 50 * 1024 * 1024;
function beginExportSave(meta) {
  return api_(function () {
    var m = meta || {};
    var ext = (/\.([A-Za-z0-9]+)$/.exec(String(m.fileName || '')) || [])[1];
    ext = ext ? ext.toLowerCase() : '';
    if (!EXPORT_EXTS[ext]) throw appError_('INVALID', 'ドライブに保存できるのは EPUB・テキスト・HTML の書き出しだけです。');
    var size = toInt_(m.sizeBytes, 0);
    if (size <= 0) throw appError_('INVALID', '書き出したファイルが空です。');
    if (size > MAX_EXPORT_BYTES) throw appError_('TOO_LARGE', '書き出したファイルが大きすぎます（' + Math.round(size / 1048576) + 'MB）。50MBまでです。');
    var base = fileSafeName_(String(m.fileName).replace(/\.[^.]+$/, '')) || '書き出し';
    var folder = getSubFolder_(getRootFolder_(), EXPORT_FOLDER_NAME, true);
    var saveId = Utilities.getUuid().replace(/-/g, '');
    var tmp = folder.createFolder('_save_' + saveId);
    tmp.setDescription(JSON.stringify({ name: base + '.' + ext, ext: ext, sizeBytes: size, startedAt: nowIso_() }));
    return { saveId: saveId, chunkBase64Max: FONT_CHUNK_BASE64_MAX };
  });
}
function getExportSaveFolder_(saveId) {
  var id = String(saveId || '');
  if (!/^[0-9a-f]{32}$/.test(id)) throw appError_('INVALID', '保存の番号が正しくありません。');
  var folder = getSubFolder_(getRootFolder_(), EXPORT_FOLDER_NAME, true);
  var it = folder.getFoldersByName('_save_' + id);
  while (it.hasNext()) { var f = it.next(); if (!f.isTrashed()) return f; }
  throw appError_('NOT_FOUND', '保存の途中のデータが見つかりません。もう一度書き出してください。');
}
function uploadExportChunk(saveId, index, base64) {
  return api_(function () {
    var tmp = getExportSaveFolder_(saveId);
    var i = toInt_(index, -1);
    if (i < 0 || i > 999) throw appError_('INVALID', '分割の番号が正しくありません。');
    var b64 = String(base64 || '');
    if (!b64 || b64.length > FONT_CHUNK_BASE64_MAX || !/^[A-Za-z0-9+\/=]+$/.test(b64)) throw appError_('INVALID', '送られたデータの形が正しくありません。');
    var name = 'chunk_' + ('000' + i).slice(-4) + '.b64';
    var it = tmp.getFilesByName(name);
    while (it.hasNext()) it.next().setTrashed(true);
    withRetry_(function () { tmp.createFile(Utilities.newBlob(b64, 'text/plain', name)); });
    return { received: i };
  });
}
function finishExportSave(saveId, totalChunks) {
  return api_(function () {
    var tmp = getExportSaveFolder_(saveId);
    var info = JSON.parse(tmp.getDescription() || '{}');
    var total = toInt_(totalChunks, 0);
    if (total < 1 || total > 1000) throw appError_('INVALID', '分割の数が正しくありません。');
    var parts = [];
    for (var i = 0; i < total; i++) {
      var name = 'chunk_' + ('000' + i).slice(-4) + '.b64';
      var it = tmp.getFilesByName(name);
      var f = null;
      while (it.hasNext()) { var c = it.next(); if (!c.isTrashed()) f = c; }
      if (!f) throw appError_('INCOMPLETE', '送られていない部分があります（' + (i + 1) + '/' + total + '）。もう一度保存してください。');
      parts.push(f.getBlob().getDataAsString());
    }
    // 分割は3バイトの倍数で送るので、Base64 のままつないでから戻せる
    var bytes = Utilities.base64Decode(parts.join(''));
    if (bytes.length !== info.sizeBytes) throw appError_('INCOMPLETE', 'ファイルの大きさが合いません。もう一度保存してください。');
    var folder = getSubFolder_(getRootFolder_(), EXPORT_FOLDER_NAME, true);
    var blob = Utilities.newBlob(bytes, EXPORT_EXTS[info.ext], info.name);
    var file = withRetry_(function () { return folder.createFile(blob); });
    tmp.setTrashed(true);
    return { fileId: file.getId(), url: file.getUrl(), name: file.getName() };
  });
}

/**
 * 保存フォルダの情報（ドライブで開くリンク用）。
 */
function getRootFolderInfo() {
  return api_(function () {
    var root = getRootFolder_();
    return { id: root.getId(), url: root.getUrl(), name: ROOT_FOLDER_NAME };
  });
}

/**
 * ユーザーごとのデータ（定型文、追加したGoogle Fontsの名前、PCのフォントの名前、校正の自分ルール）を読む。
 */
function getUserData() {
  return api_(function () { return { userData: readUserData_() }; });
}

/**
 * ユーザーごとのデータを保存する。partial にあるキーだけ置き換える。
 */
function saveUserData(partial) {
  return api_(function () {
    return withLock_(function () { return { userData: writeUserData_(partial || {}) }; });
  });
}

// ---- カスタムフォント（TateDocs_Fonts フォルダ） ----

/**
 * 追加したフォントの一覧。
 */
function listFonts() {
  return api_(function () { return { fonts: listFontsInternal_() }; });
}

/**
 * フォントのアップロードを始める。meta = { fileName, family, sizeBytes }
 * 戻り値の uploadId を使って uploadFontChunk で少しずつ送り、finishFontUpload で仕上げる。
 */
function beginFontUpload(meta) {
  return api_(function () {
    var m = meta || {};
    var ext = fontExt_(m.fileName);
    if (!ext) throw appError_('INVALID', 'フォントは .ttf .otf .woff .woff2 のどれかにしてください。');
    var size = toInt_(m.sizeBytes, 0);
    if (size <= 0) throw appError_('INVALID', 'フォントのファイルが空です。');
    if (size > MAX_FONT_BYTES) throw appError_('TOO_LARGE', 'フォントが大きすぎます（' + Math.round(size / 1048576) + 'MB）。20MBまでです。WOFF2 に変換すると小さくなります。');
    var family = sanitizeFontFamily_(m.family || String(m.fileName).replace(/\.[^.]+$/, ''));
    var folder = getFontFolder_();
    if (listFontsInternal_().length >= MAX_FONTS) throw appError_('TOO_MANY', 'フォントは' + MAX_FONTS + '個まで追加できます。使わないフォントを消してください。');
    cleanupFontUploads_(folder);
    var uploadId = Utilities.getUuid().replace(/-/g, '');
    var tmp = folder.createFolder('_upload_' + uploadId);
    tmp.setDescription(JSON.stringify({ family: family, ext: ext, sizeBytes: size, fileName: cleanText_(m.fileName, 200), startedAt: nowIso_() }));
    return { uploadId: uploadId, family: family, chunkBase64Max: FONT_CHUNK_BASE64_MAX };
  });
}

/**
 * フォントの一部（Base64）を送る。index は 0 から。
 */
function uploadFontChunk(uploadId, index, base64) {
  return api_(function () {
    var tmp = getFontUploadFolder_(uploadId);
    var i = toInt_(index, -1);
    if (i < 0 || i > 999) throw appError_('INVALID', '分割の番号が正しくありません。');
    var b64 = String(base64 || '');
    if (!b64 || b64.length > FONT_CHUNK_BASE64_MAX || !/^[A-Za-z0-9+\/=]+$/.test(b64)) throw appError_('INVALID', '送られたデータの形が正しくありません。');
    var name = 'chunk_' + ('000' + i).slice(-4) + '.b64';
    var it = tmp.getFilesByName(name);
    while (it.hasNext()) it.next().setTrashed(true);
    withRetry_(function () { tmp.createFile(Utilities.newBlob(b64, 'text/plain', name)); });
    return { received: i };
  });
}

/**
 * アップロードを仕上げる。分割を順につなぎ、形を確かめてから TateDocs_Fonts に保存する。
 */
function finishFontUpload(uploadId, totalChunks) {
  return api_(function () {
    var tmp = getFontUploadFolder_(uploadId);
    var info = JSON.parse(tmp.getDescription() || '{}');
    var total = toInt_(totalChunks, 0);
    if (total < 1 || total > 1000) throw appError_('INVALID', '分割の数が正しくありません。');
    var bytes = [];
    for (var i = 0; i < total; i++) {
      var name = 'chunk_' + ('000' + i).slice(-4) + '.b64';
      var it = tmp.getFilesByName(name);
      var f = null;
      while (it.hasNext()) { var c = it.next(); if (!c.isTrashed()) f = c; }
      if (!f) throw appError_('INCOMPLETE', '送られていない部分があります（' + (i + 1) + '/' + total + '）。もう一度アップロードしてください。');
      var part = Utilities.base64Decode(f.getBlob().getDataAsString());
      for (var k = 0; k < part.length; k++) bytes.push(part[k]);
    }
    if (bytes.length !== info.sizeBytes) throw appError_('INCOMPLETE', 'ファイルの大きさが合いません。もう一度アップロードしてください。');
    var format = detectFontFormat_(bytes);
    if (!format) throw appError_('INVALID', 'フォントのファイルとして読めませんでした。ファイルが壊れていないか確かめてください。');
    var folder = getFontFolder_();
    var ext = { truetype: 'ttf', opentype: 'otf', woff: 'woff', woff2: 'woff2' }[format];
    var blob = Utilities.newBlob(bytes, FONT_EXTS[ext], fileSafeName_(info.family) + '.' + ext);
    var file = withRetry_(function () { return folder.createFile(blob); });
    file.setDescription(JSON.stringify({ tatedocFont: true, family: info.family, format: format, originalName: info.fileName || '' }));
    tmp.setTrashed(true);
    return { font: fontInfo_(file) };
  });
}

/**
 * フォントのデータを分割して返す（画面で FontFace に登録するため）。index は 0 から。
 */
function getFontChunk(fontId, index) {
  return api_(function () {
    var file = getFontFile_(fontId);
    var bytes = file.getBlob().getBytes();
    var total = Math.max(1, Math.ceil(bytes.length / FONT_DOWNLOAD_CHUNK));
    var i = toInt_(index, 0);
    if (i < 0 || i >= total) throw appError_('INVALID', '分割の番号が正しくありません。');
    var part = bytes.slice(i * FONT_DOWNLOAD_CHUNK, Math.min(bytes.length, (i + 1) * FONT_DOWNLOAD_CHUNK));
    return { index: i, total: total, base64: Utilities.base64Encode(part), sizeBytes: bytes.length, format: fontInfo_(file).format };
  });
}

/**
 * フォントの名前（画面に出す名前・CSSのfamily名）を変える。
 */
function renameFont(fontId, family) {
  return api_(function () {
    var file = getFontFile_(fontId);
    var info = fontInfo_(file);
    var fam = sanitizeFontFamily_(family);
    var desc = { tatedocFont: true, family: fam, format: info.format, originalName: info.originalName };
    file.setDescription(JSON.stringify(desc));
    file.setName(fileSafeName_(fam) + '.' + info.ext);
    return { font: fontInfo_(file) };
  });
}

/**
 * フォントを消す（ドライブのゴミ箱へ。30日以内なら戻せる）。
 */
function deleteFont(fontId) {
  return api_(function () {
    var file = getFontFile_(fontId);
    file.setTrashed(true);
    return { deleted: true, fontId: fontId };
  });
}

// ===================================================================
// 4. 文書ファイルの読み書き（内部用）
// ===================================================================

function getRootFolder_() {
  var props = PropertiesService.getUserProperties();
  var id = props.getProperty(PROP_ROOT_FOLDER_ID);
  if (id) {
    try {
      var f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (err) { /* 消されていたら作り直す */ }
  }
  var it = DriveApp.getRootFolder().getFoldersByName(ROOT_FOLDER_NAME);
  while (it.hasNext()) {
    var cand = it.next();
    if (!cand.isTrashed()) {
      props.setProperty(PROP_ROOT_FOLDER_ID, cand.getId());
      return cand;
    }
  }
  var created = DriveApp.getRootFolder().createFolder(ROOT_FOLDER_NAME);
  created.setDescription('TateDocs（縦書きドキュメント）の保存フォルダです。中のファイルの名前を変えたり動かしたりしないでください。');
  props.setProperty(PROP_ROOT_FOLDER_ID, created.getId());
  return created;
}

function getSubFolder_(parent, name, create) {
  var it = parent.getFoldersByName(name);
  while (it.hasNext()) {
    var f = it.next();
    if (!f.isTrashed()) return f;
  }
  return create ? parent.createFolder(name) : null;
}

function getHistoryRoot_(create) {
  return getSubFolder_(getRootFolder_(), HISTORY_FOLDER_NAME, create);
}

function findHistoryFolder_(docId, create) {
  var histRoot = getHistoryRoot_(create);
  if (!histRoot) return null;
  return getSubFolder_(histRoot, docId, create);
}

/**
 * ID を確かめてから文書ファイルを返す。TateDocs_Files の直下にある .tatedoc.json だけ扱う
 * （ほかのドライブのファイルを読み書きさせないため）。
 */
function getDocFile_(docId) {
  if (!isValidId_(docId)) throw appError_('INVALID', '文書のIDが正しくありません。');
  var file;
  try {
    file = DriveApp.getFileById(docId);
  } catch (err) {
    throw appError_('NOT_FOUND', '文書が見つかりません。消されたか、ほかのアカウントの文書かもしれません。');
  }
  if (file.isTrashed()) throw appError_('NOT_FOUND', 'この文書はゴミ箱に入っています。ドライブのゴミ箱から戻してください。');
  if (file.getName().slice(-DOC_SUFFIX.length) !== DOC_SUFFIX) throw appError_('FORBIDDEN', 'TateDocs の文書ではありません。');
  var rootId = getRootFolder_().getId();
  var parents = file.getParents();
  var inRoot = false;
  while (parents.hasNext()) {
    if (parents.next().getId() === rootId) { inRoot = true; break; }
  }
  if (!inRoot) throw appError_('FORBIDDEN', 'この文書は TateDocs_Files フォルダの中にありません。');
  return file;
}

function readDocJson_(file) {
  var text = withRetry_(function () { return file.getBlob().getDataAsString('UTF-8'); });
  var raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw appError_('BROKEN', '文書ファイルが壊れていて読めません。変更履歴から戻せるか試してください。');
  }
  if (!raw || raw.format !== 'tatedoc') throw appError_('BROKEN', 'TateDocs の文書の形式ではありません。');
  return normalizeDoc_(raw);
}

function serializeDoc_(doc) {
  var json = JSON.stringify(doc);
  var bytes = Utilities.newBlob(json, DOC_MIME).getBytes().length;
  if (bytes > MAX_DOC_BYTES) {
    throw appError_('TOO_LARGE', '文書が大きすぎて保存できません（' + Math.round(bytes / 1048576 * 10) / 10 + 'MB、上限 9.5MB）。画像を減らすか小さくしてください。');
  }
  return json;
}

function writeNewDocFile_(folder, doc) {
  var json = serializeDoc_(doc);
  var blob = Utilities.newBlob(json, DOC_MIME, docFileName_(doc.title));
  var file = withRetry_(function () { return folder.createFile(blob); });
  file.setDescription(revisionDescription_(doc.revision));
  return file;
}

function writeDocFile_(file, doc) {
  var json = serializeDoc_(doc);
  withRetry_(function () { file.setContent(json); });
  var name = docFileName_(doc.title);
  if (file.getName() !== name) file.setName(name);
  file.setDescription(revisionDescription_(doc.revision));
}

function docFileName_(title) {
  return sanitizeTitle_(title) + DOC_SUFFIX;
}

function revisionDescription_(rev) {
  return 'TateDocs 文書（rev=' + rev + '）。名前の変更や移動はアプリの中で行ってください。';
}

function toClientDoc_(file, doc) {
  return {
    docId: file.getId(),
    title: doc.title,
    revision: doc.revision,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    sheets: doc.sheets,
    activeSheetId: doc.activeSheetId,
    page: doc.page,
    comments: doc.comments,
    dictionary: doc.dictionary,
    goal: doc.goal,
    meta: doc.meta,
    driveUrl: file.getUrl()
  };
}

function listDocumentsInternal_(root, opts) {
  var items = [];
  var it = root.getFiles();
  var q = normalizeForSearch_(opts.query || '');
  while (it.hasNext()) {
    var f = it.next();
    var name = f.getName();
    if (name.slice(-DOC_SUFFIX.length) !== DOC_SUFFIX) continue;
    if (f.isTrashed()) continue;
    var title = name.slice(0, -DOC_SUFFIX.length);
    if (q && normalizeForSearch_(title).indexOf(q) === -1) continue;
    items.push({
      docId: f.getId(),
      title: title,
      modifiedTime: f.getLastUpdated().toISOString(),
      createdTime: f.getDateCreated().toISOString(),
      sizeBytes: f.getSize()
    });
  }
  var dir = opts.order === 'asc' ? 1 : -1;
  items.sort(function (a, b) {
    var ka, kb;
    if (opts.sort === 'name') { ka = a.title; kb = b.title; return dir * ka.localeCompare(kb, 'ja'); }
    if (opts.sort === 'created') { ka = a.createdTime; kb = b.createdTime; } else { ka = a.modifiedTime; kb = b.modifiedTime; }
    return ka < kb ? -dir : (ka > kb ? dir : 0);
  });
  return items.slice(0, opts.limit);
}

function normalizeListOptions_(options) {
  var o = options || {};
  var sort = ['modified', 'name', 'created'].indexOf(o.sort) >= 0 ? o.sort : 'modified';
  var order = o.order === 'asc' ? 'asc' : (o.order === 'desc' ? 'desc' : (sort === 'name' ? 'asc' : 'desc'));
  var limit = Math.max(1, Math.min(LIST_LIMIT_MAX, toInt_(o.limit, 100)));
  var query = typeof o.query === 'string' ? o.query.slice(0, 100) : '';
  return { sort: sort, order: order, limit: limit, query: query };
}

function buildCopy_(src, title, includeComments) {
  var now = nowIso_();
  var copy = normalizeDoc_(JSON.parse(JSON.stringify(src)));
  copy.title = sanitizeTitle_(title);
  copy.createdAt = now;
  copy.updatedAt = now;
  copy.revision = 1;
  if (!includeComments) {
    copy.comments = [];
    copy.sheets.forEach(function (sh) { sh.html = stripCommentMarks_(sh.html); });
  }
  copy.meta.lastAutoSnapshotAt = '';
  copy.meta.copiedFrom = src.title;
  return copy;
}

/**
 * 画面と同じ決まりで、文字列の短い印（ハッシュ）を作る。画像やシートの中身が同じかどうかを見るのに使う
 */
function hashText_(str) {
  var h = 0x811c9dc5;
  for (var i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return 'h' + str.length.toString(36) + '_' + h.toString(36);
}
/**
 * 送る量を減らした保存の中身を、ドライブにある今の文書で元の形に戻す。
 * ・シートの unchanged: true は、今のシートの中身をそのまま使う
 * ・画像の src="td-asset:印" は、今の文書の中の同じ画像か、いっしょに送られた画像に戻す
 * 足りないものがあれば RESEND を返し、画面はすべてを送り直す
 */
function expandCompactPayload_(payload, current, base) {
  if (base !== current.revision) throw appError_('RESEND', '全部を送り直してください。');
  var byId = {};
  (current.sheets || []).forEach(function (sh) { byId[sh.id] = sh; });
  var assets = {};
  var sent = payload.assets && typeof payload.assets === 'object' ? payload.assets : {};
  Object.keys(sent).forEach(function (k) {
    var v = sent[k];
    if (typeof v === 'string' && /^data:image\//.test(v) && hashText_(v) === k) assets[k] = v;
  });
  var needCurrent = false;
  (payload.sheets || []).forEach(function (sh) {
    if (sh && sh.unchanged === true) return;
    if (sh && typeof sh.html === 'string' && sh.html.indexOf('td-asset:') >= 0) needCurrent = true;
  });
  if (needCurrent) {
    (current.sheets || []).forEach(function (sh) {
      var re = /src="(data:image\/[^"]+)"/g, m;
      while ((m = re.exec(sh.html || ''))) { var k = hashText_(m[1]); if (!assets[k]) assets[k] = m[1]; }
    });
  }
  payload.sheets = (payload.sheets || []).map(function (sh) {
    if (!sh || typeof sh !== 'object') return sh;
    if (sh.unchanged === true) {
      var cur = byId[sh.id];
      if (!cur) throw appError_('RESEND', '全部を送り直してください。');
      return { id: sh.id, name: typeof sh.name === 'string' ? sh.name : cur.name, html: cur.html };
    }
    if (typeof sh.html !== 'string' || sh.html.indexOf('td-asset:') < 0) return sh;
    var html = sh.html.replace(/src="td-asset:([a-z0-9_]+)"/g, function (all, k) {
      if (!assets[k]) throw appError_('RESEND', '全部を送り直してください。');
      return 'src="' + assets[k] + '"';
    });
    return { id: sh.id, name: sh.name, html: html };
  });
  delete payload.assets;
  delete payload.compact;
}

function mergeDocForSave_(current, payload) {
  var next = normalizeDoc_(current);
  if (payload.title !== undefined) next.title = sanitizeTitle_(payload.title);
  if (Array.isArray(payload.sheets)) next.sheets = normalizeSheets_(payload.sheets);
  else if (payload.content && typeof payload.content.html === 'string') next.sheets = normalizeSheets_([{ id: next.sheets[0].id, name: next.sheets[0].name, html: payload.content.html }].concat(next.sheets.slice(1)));
  if (typeof payload.activeSheetId === 'string') next.activeSheetId = payload.activeSheetId;
  if (!next.sheets.some(function (sh) { return sh.id === next.activeSheetId; })) next.activeSheetId = next.sheets[0].id;
  if (payload.page !== undefined) next.page = normalizePage_(payload.page);
  if (payload.comments !== undefined) next.comments = normalizeComments_(payload.comments);
  if (payload.dictionary !== undefined) next.dictionary = normalizeDictionary_(payload.dictionary);
  if (payload.goal !== undefined) next.goal = normalizeGoal_(payload.goal);
  next.revision = current.revision + 1;
  next.updatedAt = nowIso_();
  next.meta.appVersion = APP_VERSION;
  return next;
}

// ===================================================================
// 5. 変更履歴（スナップショット）
// ===================================================================
// 保存場所: TateDocs_Files/_履歴/<文書ID>/v_<yyyyMMdd-HHmmss>_<auto|manual>_r<版>.json
// ファイルの説明（description）に名前（ラベル）を入れておき、一覧は中身を読まずに作る。

function createSnapshotInternal_(docFile, doc, kind, label) {
  var folder = findHistoryFolder_(docFile.getId(), true);
  var now = new Date();
  var name = 'v_' + formatLocal_(now, 'yyyyMMdd-HHmmss') + '_' + (kind === 'manual' ? 'manual' : 'auto') + '_r' + doc.revision + '.json';
  var snap = {
    format: 'tatedoc-snapshot',
    schemaVersion: SCHEMA_VERSION,
    docId: docFile.getId(),
    kind: kind === 'manual' ? 'manual' : 'auto',
    label: label || '',
    createdAt: now.toISOString(),
    revision: doc.revision,
    doc: doc
  };
  var json = JSON.stringify(snap);
  if (Utilities.newBlob(json, DOC_MIME).getBytes().length > MAX_DOC_BYTES) {
    throw appError_('TOO_LARGE', '履歴に残すには文書が大きすぎます。画像を減らしてください。');
  }
  var file = withRetry_(function () { return folder.createFile(Utilities.newBlob(json, DOC_MIME, name)); });
  file.setDescription(label || '');
  return file;
}

function listSnapshotFiles_(folder) {
  var out = [];
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    if (f.isTrashed()) continue;
    var info = parseSnapshotName_(f.getName());
    if (!info) continue;
    out.push({ file: f, kind: info.kind, revision: info.revision, createdAt: info.createdAt, label: f.getDescription() || '' });
  }
  out.sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : (a.createdAt > b.createdAt ? -1 : b.revision - a.revision); });
  return out;
}

function parseSnapshotName_(name) {
  var m = /^v_(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})_(auto|manual)_r(\d+)\.json$/.exec(name);
  if (!m) return null;
  // ファイル名は日本時間で付けているので、+09:00 として ISO にする
  var iso = m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + m[6] + '+09:00';
  return { kind: m[7], revision: parseInt(m[8], 10), createdAt: new Date(iso).toISOString() };
}

function getSnapshotFile_(docId, versionId) {
  if (!isValidId_(versionId)) throw appError_('INVALID', '履歴のIDが正しくありません。');
  var folder = findHistoryFolder_(docId, false);
  if (!folder) throw appError_('NOT_FOUND', 'この文書の履歴はまだありません。');
  var file;
  try { file = DriveApp.getFileById(versionId); } catch (err) { throw appError_('NOT_FOUND', '履歴が見つかりません。'); }
  if (file.isTrashed()) throw appError_('NOT_FOUND', 'この履歴はゴミ箱に入っています。');
  var parents = file.getParents();
  var ok = false;
  while (parents.hasNext()) { if (parents.next().getId() === folder.getId()) { ok = true; break; } }
  if (!ok || !parseSnapshotName_(file.getName())) throw appError_('FORBIDDEN', 'この文書の履歴ではありません。');
  return file;
}

function readSnapshot_(docId, versionId) {
  var file = getSnapshotFile_(docId, versionId);
  var raw;
  try { raw = JSON.parse(file.getBlob().getDataAsString('UTF-8')); } catch (err) {
    throw appError_('BROKEN', '履歴のファイルが壊れていて読めません。');
  }
  if (!raw || raw.format !== 'tatedoc-snapshot' || raw.docId !== docId || !raw.doc) {
    throw appError_('BROKEN', '履歴のファイルの形式が正しくありません。');
  }
  raw.doc = normalizeDoc_(raw.doc);
  raw.label = file.getDescription() || raw.label || '';
  return raw;
}

function pruneSnapshots_(docId) {
  var folder = findHistoryFolder_(docId, false);
  if (!folder) return 0;
  var list = listSnapshotFiles_(folder); // 新しい順
  var autoCount = 0, manualCount = 0, removed = 0;
  list.forEach(function (s) {
    if (s.kind === 'auto') {
      autoCount++;
      if (autoCount > MAX_AUTO_SNAPSHOTS) { s.file.setTrashed(true); removed++; }
    } else {
      manualCount++;
      if (manualCount > MAX_MANUAL_SNAPSHOTS) { s.file.setTrashed(true); removed++; }
    }
  });
  return removed;
}

// ===================================================================
// 6. 文書データの形をそろえる（正規化）
// ===================================================================
//
// .tatedoc.json の形（schemaVersion 2）
// {
//   format: 'tatedoc', schemaVersion: 2,
//   title, createdAt, updatedAt, revision,
//   sheets: [ { id, name, html } ],   // 本文はシートごと。使ってよいタグは sanitizeHtml_ の説明を参照
//   activeSheetId,                   // 最後に開いていたシート
//   page: { ... },                   // 用紙・組版の設定（normalizePage_）
//   comments: [ ... ],               // コメント（normalizeComments_）。sheetId でシートを指す
//   dictionary: [ { id, word, reading, note } ], // 用語・人物辞書
//   goal: { chars },                 // 目標の文字数（0 は目標なし）
//   meta: { templateId, lastAutoSnapshotAt, appVersion, copiedFrom }
// }
// schemaVersion 1（content.html だけ）の文書は、読み込むときに「本編」シート1枚に直す。

function normalizeDoc_(raw) {
  var r = raw || {};
  var meta = (r.meta && typeof r.meta === 'object') ? r.meta : {};
  var sheetsRaw = Array.isArray(r.sheets) ? r.sheets : null;
  if (!sheetsRaw || !sheetsRaw.length) {
    var oldHtml = (r.content && typeof r.content.html === 'string') ? r.content.html : '';
    sheetsRaw = [{ id: 's1', name: '本編', html: oldHtml }];
  }
  var sheets = normalizeSheets_(sheetsRaw);
  var active = typeof r.activeSheetId === 'string' && sheets.some(function (sh) { return sh.id === r.activeSheetId; }) ? r.activeSheetId : sheets[0].id;
  return {
    format: 'tatedoc',
    schemaVersion: SCHEMA_VERSION,
    title: sanitizeTitle_(r.title),
    createdAt: isIso_(r.createdAt) ? r.createdAt : nowIso_(),
    updatedAt: isIso_(r.updatedAt) ? r.updatedAt : nowIso_(),
    revision: Math.max(1, toInt_(r.revision, 1)),
    sheets: sheets,
    activeSheetId: active,
    page: normalizePage_(r.page),
    comments: normalizeComments_(r.comments),
    dictionary: normalizeDictionary_(r.dictionary),
    goal: normalizeGoal_(r.goal),
    meta: {
      templateId: typeof meta.templateId === 'string' ? meta.templateId.slice(0, 40) : '',
      lastAutoSnapshotAt: isIso_(meta.lastAutoSnapshotAt) ? meta.lastAutoSnapshotAt : '',
      appVersion: typeof meta.appVersion === 'string' ? meta.appVersion.slice(0, 40) : APP_VERSION,
      copiedFrom: typeof meta.copiedFrom === 'string' ? meta.copiedFrom.slice(0, MAX_TITLE_LENGTH) : ''
    }
  };
}

function normalizeSheets_(raw) {
  var out = [];
  var seen = {};
  (Array.isArray(raw) ? raw : []).slice(0, MAX_SHEETS).forEach(function (sh, i) {
    if (!sh || typeof sh !== 'object') return;
    var id = isSafeToken_(sh.id) && !seen[sh.id] ? sh.id : ('s' + Utilities.getUuid().replace(/-/g, '').slice(0, 10));
    seen[id] = true;
    var name = cleanText_(typeof sh.name === 'string' ? sh.name.trim() : '', MAX_SHEET_NAME) || ('シート' + (i + 1));
    out.push({ id: id, name: name, html: sanitizeHtml_(typeof sh.html === 'string' ? sh.html : '') });
  });
  if (!out.length) out.push({ id: 's1', name: '本編', html: '' });
  return out;
}

function normalizeDictionary_(raw) {
  if (!Array.isArray(raw)) return [];
  var out = [];
  raw.slice(0, MAX_DICTIONARY).forEach(function (d) {
    if (!d || typeof d !== 'object') return;
    var word = cleanText_(d.word, 50).trim();
    if (!word) return;
    out.push({
      id: isSafeToken_(d.id) ? d.id : ('d' + Utilities.getUuid().replace(/-/g, '').slice(0, 10)),
      word: word,
      reading: cleanText_(d.reading, 100).trim(),
      kind: ['term', 'person', 'place', 'other'].indexOf(d.kind) >= 0 ? d.kind : 'term',
      note: cleanText_(d.note, 500)
    });
  });
  return out;
}

function normalizeGoal_(raw) {
  var g = (raw && typeof raw === 'object') ? raw : {};
  return { chars: clampInt_(g.chars, 0, 10000000, 0) };
}

/** フォント名として安全か（追加したフォントの名前も使えるようにするため、形だけを確かめる） */
function isFontName_(name) {
  return typeof name === 'string' && /^[^"'<>;{}\\\(\)\u0000-\u001f]{1,60}$/.test(name);
}

function defaultPage_() {
  return {
    size: 'A4',
    orientation: 'landscape',          // 縦書きの文書は A4横 が多いので横置きを既定にする
    customWidth: 210,                  // 自由サイズのときの幅（mm）
    customHeight: 297,                 // 自由サイズのときの高さ（mm）
    margins: { top: 20, right: 20, bottom: 20, left: 20 }, // mm
    columns: 1,                        // 1段 か 2段（上下）
    columnGap: 10,                     // 段の間（mm）
    mode: 'document',                  // document（通常） | genko（原稿用紙）
    genko: { chars: 20, lines: 20, color: '#c0504d' }, // 1行の字数 × 1枚の行数
    grid: { enabled: false, chars: 40, lines: 30 },    // 文書スタイル：字数×行数から文字の大きさと行間を決める
    fontFamily: 'Noto Serif JP',       // 本文のフォント
    headingFont: '',                   // 見出しのフォント（空なら本文と同じ）
    rubyFont: '',                      // ルビのフォント（空なら本文と同じ）
    fontSize: 12,                      // pt
    lineHeight: 1.8,
    letterSpacing: 0,                  // em
    ruby: { size: 0.5, offset: 0 },    // ルビの大きさ（親文字に対する比）と親文字との距離（em）
    pageNumbers: { show: true, position: 'bottom-center', start: 1, style: 'arabic' }, // arabic | kanji
    header: { show: false, text: '' },
    footer: { show: false, text: '' }
  };
}

function normalizePage_(raw) {
  var d = defaultPage_();
  var r = (raw && typeof raw === 'object') ? raw : {};
  var page = {};
  page.size = PAGE_SIZES.hasOwnProperty(r.size) ? r.size : d.size;
  page.orientation = (r.orientation === 'portrait' || r.orientation === 'landscape') ? r.orientation : d.orientation;
  page.customWidth = clampNum_(r.customWidth, 50, 600, d.customWidth);
  page.customHeight = clampNum_(r.customHeight, 50, 600, d.customHeight);
  var m = (r.margins && typeof r.margins === 'object') ? r.margins : {};
  page.margins = {
    top: clampNum_(m.top, 0, 60, d.margins.top),
    right: clampNum_(m.right, 0, 60, d.margins.right),
    bottom: clampNum_(m.bottom, 0, 60, d.margins.bottom),
    left: clampNum_(m.left, 0, 60, d.margins.left)
  };
  page.columns = toInt_(r.columns, 1) === 2 ? 2 : 1;
  page.columnGap = clampNum_(r.columnGap, 0, 40, d.columnGap);
  page.mode = r.mode === 'genko' ? 'genko' : 'document';
  var g = (r.genko && typeof r.genko === 'object') ? r.genko : {};
  page.genko = {
    chars: clampInt_(g.chars, 10, 40, d.genko.chars),
    lines: clampInt_(g.lines, 5, 40, d.genko.lines),
    color: isColor_(g.color) ? g.color : d.genko.color
  };
  var gr = (r.grid && typeof r.grid === 'object') ? r.grid : {};
  page.grid = {
    enabled: gr.enabled === true,
    chars: clampInt_(gr.chars, 5, 80, d.grid.chars),
    lines: clampInt_(gr.lines, 3, 80, d.grid.lines)
  };
  page.fontFamily = isFontName_(r.fontFamily) ? r.fontFamily : d.fontFamily;
  page.headingFont = isFontName_(r.headingFont) ? r.headingFont : '';
  page.rubyFont = isFontName_(r.rubyFont) ? r.rubyFont : '';
  page.fontSize = clampNum_(r.fontSize, 6, 72, d.fontSize);
  page.lineHeight = clampNum_(r.lineHeight, 1, 3, d.lineHeight);
  page.letterSpacing = clampNum_(r.letterSpacing, -0.2, 1, d.letterSpacing);
  var rb = (r.ruby && typeof r.ruby === 'object') ? r.ruby : {};
  page.ruby = { size: clampNum_(rb.size, 0.3, 0.8, d.ruby.size), offset: clampNum_(rb.offset, -0.3, 0.5, d.ruby.offset) };
  var pn = (r.pageNumbers && typeof r.pageNumbers === 'object') ? r.pageNumbers : {};
  var positions = ['bottom-center', 'bottom-left', 'bottom-right', 'top-center', 'top-left', 'top-right'];
  page.pageNumbers = {
    show: pn.show === undefined ? d.pageNumbers.show : pn.show === true,
    position: positions.indexOf(pn.position) >= 0 ? pn.position : d.pageNumbers.position,
    start: clampInt_(pn.start, 1, 9999, 1),
    style: pn.style === 'kanji' ? 'kanji' : 'arabic'
  };
  var h = (r.header && typeof r.header === 'object') ? r.header : {};
  var f = (r.footer && typeof r.footer === 'object') ? r.footer : {};
  page.header = { show: h.show === true, text: cleanText_(h.text, 200) };
  page.footer = { show: f.show === true, text: cleanText_(f.text, 200) };
  return page;
}

/**
 * コメントの形
 * { id, sheetId, anchorId, quote, author, text, createdAt, updatedAt, resolved, replies: [{ id, author, text, createdAt, updatedAt }] }
 * 本文側は <span class="td-comment" data-comment-id="id">…</span> で該当箇所を囲む。
 */
function normalizeComments_(raw) {
  if (!Array.isArray(raw)) return [];
  var out = [];
  for (var i = 0; i < raw.length && out.length < MAX_COMMENTS; i++) {
    var c = raw[i];
    if (!c || typeof c !== 'object') continue;
    var id = isSafeToken_(c.id) ? c.id : ('c' + Utilities.getUuid().replace(/-/g, '').slice(0, 12));
    var replies = Array.isArray(c.replies) ? c.replies.slice(0, 200).filter(function (x) { return x && typeof x === 'object'; }).map(function (x) {
      return {
        id: isSafeToken_(x.id) ? x.id : ('r' + Utilities.getUuid().replace(/-/g, '').slice(0, 12)),
        author: cleanText_(x.author, 50) || '自分',
        text: cleanText_(x.text, MAX_COMMENT_TEXT),
        createdAt: isIso_(x.createdAt) ? x.createdAt : nowIso_(),
        updatedAt: isIso_(x.updatedAt) ? x.updatedAt : ''
      };
    }) : [];
    out.push({
      id: id,
      sheetId: isSafeToken_(c.sheetId) ? c.sheetId : '',
      anchorId: isSafeToken_(c.anchorId) ? c.anchorId : id,
      quote: cleanText_(c.quote, 300),
      author: cleanText_(c.author, 50) || '自分',
      text: cleanText_(c.text, MAX_COMMENT_TEXT),
      createdAt: isIso_(c.createdAt) ? c.createdAt : nowIso_(),
      updatedAt: isIso_(c.updatedAt) ? c.updatedAt : '',
      resolved: c.resolved === true,
      replies: replies
    });
  }
  return out;
}

/**
 * 本文HTMLの安全対策（サーバー側の二重チェック）。
 * 画面側（フェーズ4）で「使ってよいタグと属性だけ残す」処理を必ず通すので、ここでは
 * 危険なもの（script、イベント属性、javascript: のURL など）を取り除く役目だけを持つ。
 *
 * 本文で使うタグ（画面側の共通ルール。script_core.html の ALLOWED_CLASSES と同じ）
 *   段落:   p / h1 h2 h3（見出し1〜3）/ p.td-title（タイトル）/ ul ol li（ol.td-list-kanji は漢数字）
 *           blockquote / hr.td-hr（区切り線）/ div.td-pagebreak（改ページ）/ div.td-toc（目次）/ div.td-notes（後注の一覧）
 *           figure.td-figure > img + figcaption（画像と図番号）/ table.td-table（表。セルに td-b-double など）
 *   文字:   b strong i em u s / span.td-wavy（波線）/ span.td-tcy（縦中横）
 *           span.td-em.td-em-sesame|open-sesame|dot|circle|double-circle|triangle（傍点）
 *           ruby > rt（ルビ）/ span.td-warichu（割注）/ span.td-fn[data-fn]（後注の番号）
 *           span.td-xref[data-ref]（図表の参照）/ span.td-num（図表番号）
 *           a[href]（http・https・mailto のみ）/ span.td-comment[data-comment-id]
 *           span[style]（color, background-color, font-family, font-size）/ br
 *   段落の属性: class（td-align-center|td-align-end|td-align-justify）、data-indent（字下げ 1〜10）
 *               style（line-height, letter-spacing）
 */
function sanitizeHtml_(html) {
  var s = String(html || '');
  // 危険な要素は中身ごと消す
  s = s.replace(/<\s*(script|style|iframe|object|embed|noscript|template|svg|math|form|textarea|select|button|input|link|meta|base|frame|frameset|applet)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  s = s.replace(/<\s*\/?\s*(script|style|iframe|object|embed|noscript|template|svg|math|form|textarea|select|button|input|link|meta|base|frame|frameset|applet)\b[^>]*>/gi, '');
  // HTMLコメント
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  // on〜 のイベント属性
  s = s.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // href / src / xlink:href / action / formaction の危険なURL
  s = s.replace(/\s+(href|src|xlink:href|action|formaction|background|poster)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    function (all, attr, quoted, dq, sq, uq) {
      var val = dq !== undefined ? dq : (sq !== undefined ? sq : (uq || ''));
      var decoded = decodeEntitiesLoose_(val).replace(/[\u0000-\u0020]+/g, '').toLowerCase();
      var a = attr.toLowerCase();
      if (a === 'src') {
        if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,/.test(decoded)) return ' src="' + val.replace(/"/g, '') + '"';
        return '';
      }
      if (a === 'href') {
        if (/^(https?:|mailto:|#)/.test(decoded)) return ' href="' + val.replace(/"/g, '&quot;') + '"';
        return '';
      }
      return '';
    });
  // style の中の危険な書き方（expression(), url(), javascript:）
  s = s.replace(/\s+style\s*=\s*("([^"]*)"|'([^']*)')/gi, function (all, q, dq, sq) {
    var val = dq !== undefined ? dq : sq;
    var low = decodeEntitiesLoose_(val).toLowerCase();
    if (/expression\s*\(|url\s*\(|javascript:|@import|behavior\s*:|-moz-binding/.test(low)) return '';
    return ' style="' + val.replace(/"/g, '&quot;') + '"';
  });
  return s;
}

function stripCommentMarks_(html) {
  // <span class="td-comment" data-comment-id="…">中身</span> → 中身（入れ子を考えず、外側の開始タグだけ外す）
  var out = String(html || '');
  var re = /<span\b[^>]*\bclass\s*=\s*"[^"]*\btd-comment\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i;
  var guard = 0;
  while (re.test(out) && guard < 10000) {
    out = out.replace(re, '$1');
    guard++;
  }
  return out;
}

// ===================================================================
// 7. 書き出し用のブロック形式と、各形式への変換
// ===================================================================
//
// 画面側（フェーズ5）が本文HTMLを次の形に変えてから送る。
// blocks: [
//   { type: 'title'|'h1'|'h2'|'h3'|'p'|'quote', align: 'start'|'center'|'end'|'justify', indent: 0〜10, runs: [Run] },
//   { type: 'list', ordered: true|false, kanji: true|false, items: [{ level: 0〜8, runs: [Run] }] },
//   { type: 'hr' }, { type: 'pagebreak' },
//   { type: 'image', src: 'data:image/...;base64,...', width: px, height: px, alt: '' },
//   { type: 'table', rows: [[ { runs: [Run] }, ... ], ...] }
// ]
// Run: { text, bold, italic, underline, wavy, strike, color, bg, fontSize(pt), fontFamily, ruby, tcy, emphasis, warichu, link }
// warichu があるときは text は空で、割注の文字が warichu に入る。

function normalizeBlocks_(raw) {
  if (!Array.isArray(raw)) return [];
  var out = [];
  var textTypes = ['title', 'h1', 'h2', 'h3', 'p', 'quote'];
  for (var i = 0; i < raw.length && i < 20000; i++) {
    var b = raw[i];
    if (!b || typeof b !== 'object') continue;
    if (textTypes.indexOf(b.type) >= 0) {
      out.push({
        type: b.type,
        align: ['start', 'center', 'end', 'justify'].indexOf(b.align) >= 0 ? b.align : 'start',
        indent: clampInt_(b.indent, 0, 10, 0),
        runs: normalizeRuns_(b.runs)
      });
    } else if (b.type === 'list') {
      var items = Array.isArray(b.items) ? b.items.slice(0, 5000).map(function (it) {
        return { level: clampInt_(it && it.level, 0, 8, 0), runs: normalizeRuns_(it && it.runs) };
      }) : [];
      out.push({ type: 'list', ordered: b.ordered === true, kanji: b.kanji === true, items: items });
    } else if (b.type === 'hr' || b.type === 'pagebreak') {
      out.push({ type: b.type });
    } else if (b.type === 'image') {
      var src = String(b.src || '');
      if (!/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+\/=\s]+$/.test(src)) continue;
      out.push({ type: 'image', src: src, width: clampNum_(b.width, 1, 4000, 300), height: clampNum_(b.height, 1, 4000, 200), alt: cleanText_(b.alt, 200) });
    } else if (b.type === 'table') {
      var rows = Array.isArray(b.rows) ? b.rows.slice(0, 200).map(function (row) {
        return Array.isArray(row) ? row.slice(0, 30).map(function (cell) { return { runs: normalizeRuns_(cell && cell.runs) }; }) : [];
      }).filter(function (row) { return row.length > 0; }) : [];
      if (rows.length) out.push({ type: 'table', rows: rows });
    }
  }
  return out;
}

function normalizeRuns_(raw) {
  if (!Array.isArray(raw)) return [];
  var out = [];
  for (var i = 0; i < raw.length && i < 5000; i++) {
    var r = raw[i];
    if (!r || typeof r !== 'object') continue;
    var text = typeof r.text === 'string' ? r.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '') : '';
    var kt = null;
    if (r.kt && typeof r.kt === 'object') {
      var ktc = function (v, n) { return typeof v === 'string' ? v.replace(/[\u0000-\u001f<>"'&]/g, '').slice(0, n) : ''; };
      kt = { o: ktc(r.kt.o, 8), k: ktc(r.kt.k, 4), l: ktc(r.kt.l, 8) };
      if (!kt.o && !kt.k && !kt.l) kt = null;
    }
    if (!text && !(typeof r.warichu === 'string' && r.warichu) && !kt) continue;
    out.push({
      text: text,
      bold: r.bold === true, italic: r.italic === true, underline: r.underline === true,
      wavy: r.wavy === true, strike: r.strike === true,
      color: isColor_(r.color) ? r.color : '',
      bg: isColor_(r.bg) ? r.bg : '',
      fontSize: r.fontSize ? clampNum_(r.fontSize, 6, 96, 0) : 0,
      fontFamily: isFontName_(r.fontFamily) ? r.fontFamily : '',
      ruby: typeof r.ruby === 'string' ? r.ruby.slice(0, 100) : '',
      tcy: r.tcy === true,
      emphasis: ['sesame', 'open-sesame', 'dot', 'circle', 'double-circle', 'triangle'].indexOf(r.emphasis) >= 0 ? r.emphasis : '',
      warichu: typeof r.warichu === 'string' ? r.warichu.slice(0, 200) : '',
      kt: kt,
      link: (typeof r.link === 'string' && /^(https?:|mailto:)/i.test(r.link)) ? r.link.slice(0, 2000) : ''
    });
  }
  return out;
}

// ---- Googleドキュメント ----

function buildGoogleDoc_(title, blocks, page) {
  var doc = DocumentApp.create(title);
  var body = doc.getBody();
  var notes = ['Googleドキュメントは縦書きに対応していないため、横書きで書き出しました。'];
  var used = { ruby: false, emphasis: false, tcy: false, wavy: false, kanjiList: false, warichu: false };

  // 用紙（ポイント）
  var size = pageSizeMm_(page);
  if (size) {
    var w = mmToPt_(size.width), h = mmToPt_(size.height);
    body.setPageWidth(w);
    body.setPageHeight(h);
  }
  body.setMarginTop(mmToPt_(page.margins.top));
  body.setMarginBottom(mmToPt_(page.margins.bottom));
  body.setMarginLeft(mmToPt_(page.margins.left));
  body.setMarginRight(mmToPt_(page.margins.right));

  var headingMap = {
    title: DocumentApp.ParagraphHeading.TITLE,
    h1: DocumentApp.ParagraphHeading.HEADING1,
    h2: DocumentApp.ParagraphHeading.HEADING2,
    h3: DocumentApp.ParagraphHeading.HEADING3,
    p: DocumentApp.ParagraphHeading.NORMAL,
    quote: DocumentApp.ParagraphHeading.NORMAL
  };
  var alignMap = {
    start: DocumentApp.HorizontalAlignment.LEFT,
    center: DocumentApp.HorizontalAlignment.CENTER,
    end: DocumentApp.HorizontalAlignment.RIGHT,
    justify: DocumentApp.HorizontalAlignment.JUSTIFY
  };
  var baseFontPt = page.fontSize;

  blocks.forEach(function (b) {
    if (headingMap[b.type]) {
      var para = body.appendParagraph('');
      para.setHeading(headingMap[b.type]);
      para.setAlignment(alignMap[b.align] || DocumentApp.HorizontalAlignment.LEFT);
      if (b.indent) para.setIndentStart(b.indent * baseFontPt);
      if (b.type === 'quote') { para.setIndentStart((b.indent + 2) * baseFontPt); }
      para.setLineSpacing(page.lineHeight);
      appendRunsToElement_(para, b.runs, page, used, b.type === 'p' || b.type === 'quote');
    } else if (b.type === 'list') {
      var first = null;
      if (b.kanji) used.kanjiList = true;
      b.items.forEach(function (it) {
        var li = body.appendListItem('');
        li.setNestingLevel(it.level);
        li.setGlyphType(b.ordered ? DocumentApp.GlyphType.NUMBER : DocumentApp.GlyphType.BULLET);
        if (first) li.setListId(first); else first = li;
        appendRunsToElement_(li, it.runs, page, used, true);
      });
    } else if (b.type === 'hr') {
      body.appendParagraph('').appendHorizontalRule();
    } else if (b.type === 'pagebreak') {
      body.appendPageBreak();
    } else if (b.type === 'image') {
      var m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(b.src.replace(/\s/g, ''));
      if (!m) return;
      var imgBlob = Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], 'image');
      var img = body.appendImage(imgBlob);
      var maxW = pageContentWidthPt_(page, body);
      var ratio = b.height / b.width;
      var wPt = Math.min(maxW, b.width * 0.75);
      img.setWidth(Math.round(wPt));
      img.setHeight(Math.round(wPt * ratio));
    } else if (b.type === 'table') {
      var cells = b.rows.map(function (row) {
        return row.map(function (cell) { return runsToPlain_(cell.runs, 'paren'); });
      });
      // 列の数をそろえる（appendTable は四角い配列が必要）
      var cols = 0;
      cells.forEach(function (r) { cols = Math.max(cols, r.length); });
      cells = cells.map(function (r) { while (r.length < cols) r.push(''); return r; });
      body.appendTable(cells);
    }
  });

  // 新しい文書に最初からある空の段落を消す
  if (body.getNumChildren() > 1) {
    var firstChild = body.getChild(0);
    if (firstChild.getType() === DocumentApp.ElementType.PARAGRAPH && firstChild.asParagraph().getText() === '') {
      body.removeChild(firstChild);
    }
  }
  doc.saveAndClose();

  // 書き出しフォルダへ移す
  var exportFolder = getSubFolder_(getRootFolder_(), EXPORT_FOLDER_NAME, true);
  var gfile = DriveApp.getFileById(doc.getId());
  gfile.moveTo(exportFolder);

  if (used.ruby) notes.push('ルビは「親文字（るび）」の形にしました。');
  if (used.emphasis) notes.push('傍点はGoogleドキュメントにないため、付けていません。');
  if (used.tcy) notes.push('縦中横は横書きでは不要なため、そのままの文字にしました。');
  if (used.wavy) notes.push('波線は下線にしました。');
  if (used.kanjiList) notes.push('漢数字の番号は算用数字の番号にしました。');
  if (used.warichu) notes.push('割注は小さめの文字で（ ）に入れました。');
  if (used.kunten) notes.push('漢文の返り点・送り仮名は、小さめの文字で字の後ろに入れました（返り点は［ ］の中）。');
  return { docId: doc.getId(), url: doc.getUrl(), title: title, notes: notes, folderUrl: exportFolder.getUrl() };
}

function appendRunsToElement_(el, runs, page, used, applyBaseFont) {
  if (!runs.length) return;
  runs.forEach(function (r) {
    var text = r.text;
    if (r.ruby) { text = r.text + '（' + r.ruby + '）'; used.ruby = true; }
    if (r.warichu) { text = '（' + r.warichu + '）'; used.warichu = true; }
    if (r.kt) { text = ktPlain_(r.kt); used.kunten = true; }
    if (!text) return;
    if (r.emphasis) used.emphasis = true;
    if (r.tcy) used.tcy = true;
    var t = el.appendText(text);
    if (r.bold) t.setBold(true);
    if (r.italic) t.setItalic(true);
    if (r.underline || r.wavy) t.setUnderline(true);
    if (r.wavy) used.wavy = true;
    if (r.strike) t.setStrikethrough(true);
    if (r.color) t.setForegroundColor(r.color);
    if (r.bg) t.setBackgroundColor(r.bg);
    if (r.warichu || r.kt) t.setFontSize(Math.max(6, Math.round(page.fontSize * (r.kt ? 0.55 : 0.7))));
    else if (r.fontSize) t.setFontSize(Math.round(r.fontSize));
    else if (applyBaseFont) t.setFontSize(Math.round(page.fontSize));
    var family = r.fontFamily || page.fontFamily;
    try { t.setFontFamily(family); } catch (err) { /* ドキュメントにないフォントはそのまま */ }
    if (r.link) t.setLinkUrl(r.link);
  });
}

function pageContentWidthPt_(page, body) {
  var w = body.getPageWidth ? body.getPageWidth() : 595;
  return Math.max(50, w - mmToPt_(page.margins.left) - mmToPt_(page.margins.right));
}

// ---- テキスト ----

/** 訓点を文字にする。例：ビテ［レ］ */
function ktPlain_(kt) {
  return (kt.o || '') + (kt.k ? '［' + kt.k + '］' : '') + (kt.l ? '〔' + kt.l + '〕' : '');
}

function runsToPlain_(runs, rubyStyle) {
  return runs.map(function (r) {
    if (r.kt) return ktPlain_(r.kt);
    if (r.warichu) return '（' + r.warichu + '）';
    if (r.ruby && rubyStyle === 'paren') return r.text + '（' + r.ruby + '）';
    return r.text;
  }).join('');
}

/** 用紙の大きさ（mm、向きを反映）。自由スクロールのときは null */
function pageSizeMm_(page) {
  var w, h;
  if (page.size === 'custom') { w = page.customWidth; h = page.customHeight; }
  else {
    var sz = PAGE_SIZES[page.size];
    if (!sz || !sz.width) return null;
    w = sz.width; h = sz.height;
  }
  if (page.orientation === 'landscape' && w < h) { var t = w; w = h; h = t; }
  if (page.orientation === 'portrait' && w > h) { var t2 = w; w = h; h = t2; }
  return { width: w, height: h };
}

function blocksToPlainText_(blocks, rubyStyle, nl) {
  var lines = [];
  blocks.forEach(function (b) {
    if (b.type === 'list') {
      b.items.forEach(function (it, idx) {
        var mark = b.ordered ? (b.kanji ? toKanjiNumber_(idx + 1) + '、' : (idx + 1) + '. ') : '・';
        lines.push(repeatStr_('　', it.level) + mark + runsToPlain_(it.runs, rubyStyle));
      });
    } else if (b.type === 'hr') {
      lines.push('');
    } else if (b.type === 'pagebreak') {
      lines.push('');
    } else if (b.type === 'image') {
      lines.push('［画像' + (b.alt ? '：' + b.alt : '') + '］');
    } else if (b.type === 'table') {
      b.rows.forEach(function (row) {
        lines.push(row.map(function (c) { return runsToPlain_(c.runs, rubyStyle); }).join('\t'));
      });
    } else {
      lines.push(repeatStr_('　', b.indent) + runsToPlain_(b.runs, rubyStyle));
    }
  });
  return lines.join(nl) + nl;
}

// ---- 青空文庫形式 ----

function escapeAozora_(text) {
  // 1回の置き換えで済ませる（置き換えた注記をもう一度置き換えないため）
  var map = {
    '《': '※［＃始め二重山括弧、1-1-52］',
    '》': '※［＃終わり二重山括弧、1-1-53］',
    '｜': '※［＃縦線、1-1-35］',
    '［＃': '※［＃始め角括弧、1-1-46］＃'
  };
  return String(text).replace(/［＃|《|》|｜/g, function (m) { return map[m]; });
}

function runsToAozora_(runs) {
  var emphasisName = { 'sesame': '傍点', 'open-sesame': '白ゴマ傍点', 'dot': '丸傍点', 'circle': '白丸傍点', 'double-circle': '二重丸傍点', 'triangle': '黒三角傍点' };
  return runs.map(function (r) {
    if (r.warichu) return '［＃割り注］' + escapeAozora_(r.warichu) + '［＃割り注終わり］';
    // 青空文庫の注記：返り点は［＃レ］、送り仮名は［＃（ビテ）］
    if (r.kt) return (r.kt.k ? '［＃' + escapeAozora_(r.kt.k) + '］' : '') + (r.kt.o ? '［＃（' + escapeAozora_(r.kt.o) + '）］' : '') + (r.kt.l ? '［＃左に（' + escapeAozora_(r.kt.l) + '）］' : '');
    var base = escapeAozora_(r.text);
    var s = r.ruby ? '｜' + base + '《' + escapeAozora_(r.ruby) + '》' : base;
    var plain = r.text;
    if (r.tcy) s += '［＃「' + escapeAozora_(plain) + '」は縦中横］';
    if (r.emphasis) s += '［＃「' + escapeAozora_(plain) + '」に' + emphasisName[r.emphasis] + '］';
    if (r.bold) s += '［＃「' + escapeAozora_(plain) + '」は太字］';
    if (r.underline) s += '［＃「' + escapeAozora_(plain) + '」に傍線］';
    if (r.wavy) s += '［＃「' + escapeAozora_(plain) + '」に波線］';
    return s;
  }).join('');
}

function blocksToAozora_(title, blocks, nl) {
  var lines = [];
  var hasTitleBlock = blocks.some(function (b) { return b.type === 'title'; });
  if (!hasTitleBlock) { lines.push(escapeAozora_(title)); lines.push(''); }
  var headingTag = { h1: '大見出し', h2: '中見出し', h3: '小見出し' };
  blocks.forEach(function (b) {
    if (b.type === 'title') {
      lines.push(runsToAozora_(b.runs));
      lines.push('');
    } else if (headingTag[b.type]) {
      var tag = headingTag[b.type];
      lines.push('［＃３字下げ］' + runsToAozora_(b.runs) + '［＃「' + escapeAozora_(runsToPlain_(b.runs, 'none')) + '」は' + tag + '］');
    } else if (b.type === 'p' || b.type === 'quote') {
      var prefix = '';
      var ind = b.indent + (b.type === 'quote' ? 2 : 0);
      if (b.align === 'end') prefix = '［＃地付き］';
      else if (ind > 0) prefix = '［＃' + toZenkakuNumber_(ind) + '字下げ］';
      lines.push(prefix + runsToAozora_(b.runs));
    } else if (b.type === 'list') {
      b.items.forEach(function (it, idx) {
        var mark = b.ordered ? (b.kanji ? toKanjiNumber_(idx + 1) + '、' : toZenkakuNumber_(idx + 1) + '．') : '・';
        var pre = it.level > 0 ? '［＃' + toZenkakuNumber_(it.level) + '字下げ］' : '';
        lines.push(pre + mark + runsToAozora_(it.runs));
      });
    } else if (b.type === 'hr') {
      lines.push('');
    } else if (b.type === 'pagebreak') {
      lines.push('［＃改ページ］');
    } else if (b.type === 'image') {
      lines.push('［＃挿絵（' + escapeAozora_(b.alt || '画像') + '）入る］');
    } else if (b.type === 'table') {
      b.rows.forEach(function (row) {
        lines.push(row.map(function (c) { return runsToAozora_(c.runs); }).join('　'));
      });
    }
  });
  lines.push('');
  lines.push('［＃本文終わり］');
  return lines.join(nl) + nl;
}

// ---- 小説投稿サイト形式（カクヨム・小説家になろうのルビ記法） ----

function blocksToNovelSite_(blocks, nl) {
  var esc = function (t) { return String(t).replace(/《/g, '≪').replace(/》/g, '≫'); };
  var runsTo = function (runs) {
    return runs.map(function (r) {
      if (r.warichu) return '（' + esc(r.warichu) + '）';
      var base = esc(r.text);
      if (r.ruby) return '｜' + base + '《' + esc(r.ruby) + '》';
      if (r.emphasis) return '《《' + base + '》》';
      return base;
    }).join('');
  };
  var lines = [];
  blocks.forEach(function (b) {
    if (b.type === 'list') {
      b.items.forEach(function (it, idx) { lines.push((b.ordered ? (b.kanji ? toKanjiNumber_(idx + 1) + '、' : (idx + 1) + '. ') : '・') + runsTo(it.runs)); });
    } else if (b.type === 'hr') { lines.push(''); lines.push('　　　　＊'); lines.push(''); }
    else if (b.type === 'pagebreak') { lines.push(''); }
    else if (b.type === 'image') { lines.push(''); }
    else if (b.type === 'table') { b.rows.forEach(function (row) { lines.push(row.map(function (c) { return runsTo(c.runs); }).join('　')); }); }
    else lines.push(repeatStr_('　', b.indent || 0) + runsTo(b.runs));
  });
  return lines.join(nl) + nl;
}

// ---- HTML（縦書きのまま開ける1ファイル） ----

function blocksToHtml_(title, blocks, page) {
  var size = pageSizeMm_(page);
  var pageCss = '';
  if (size) {
    var w = size.width, h = size.height;
    pageCss = '@page{size:' + w + 'mm ' + h + 'mm;margin:' + page.margins.top + 'mm ' + page.margins.right + 'mm ' + page.margins.bottom + 'mm ' + page.margins.left + 'mm;}';
  }
  var css = [
    pageCss,
    'body{margin:0;background:#f4f1ea;}',
    '.page{writing-mode:vertical-rl;-webkit-writing-mode:vertical-rl;text-orientation:mixed;line-break:strict;',
    'font-family:"' + page.fontFamily + '","Noto Serif JP","Hiragino Mincho ProN","Yu Mincho",serif;',
    'font-size:' + page.fontSize + 'pt;line-height:' + page.lineHeight + ';letter-spacing:' + page.letterSpacing + 'em;',
    'height:calc(100vh - 4em);padding:2em;background:#fff;overflow-x:auto;}',
    'p,h1,h2,h3,blockquote,ul,ol{margin:0;}',
    '.td-title{font-size:1.6em;font-weight:bold;margin-inline-start:2em;}',
    'h1{font-size:1.4em;}h2{font-size:1.25em;}h3{font-size:1.1em;}',
    '.al-center{text-align:center;}.al-end{text-align:end;}.al-justify{text-align:justify;}',
    '.tcy{text-combine-upright:all;-webkit-text-combine:horizontal;}',
    'u{text-underline-position:right;}.wavy{text-decoration:underline wavy;text-underline-position:right;}',
    '.em-sesame{text-emphasis-style:sesame;-webkit-text-emphasis-style:sesame;}',
    '.em-open-sesame{text-emphasis-style:open sesame;-webkit-text-emphasis-style:open sesame;}',
    '.em-dot{text-emphasis-style:filled dot;-webkit-text-emphasis-style:filled dot;}',
    '.em-double-circle{text-emphasis-style:filled double-circle;-webkit-text-emphasis-style:filled double-circle;}',
    '.em-circle{text-emphasis-style:open dot;-webkit-text-emphasis-style:open dot;}',
    '.em-triangle{text-emphasis-style:filled triangle;-webkit-text-emphasis-style:filled triangle;}',
    '.warichu{font-size:.6em;}',
    'hr{border:none;border-right:1px solid #999;margin:0 1em;}',
    '.pagebreak{break-after:page;}',
    'img{max-height:80vh;}',
    'table{border-collapse:collapse;}td{border:1px solid #888;padding:.3em;}',
    '@media print{body{background:#fff;}.page{height:auto;padding:0;overflow:visible;}}'
  ].join('');
  var out = [];
  blocks.forEach(function (b) {
    var cls = b.align && b.align !== 'start' ? ' class="al-' + b.align + '"' : '';
    var style = b.indent ? ' style="padding-inline-start:' + b.indent + 'em"' : '';
    if (b.type === 'title') out.push('<p class="td-title' + (b.align && b.align !== 'start' ? ' al-' + b.align : '') + '"' + style + '>' + runsToHtml_(b.runs) + '</p>');
    else if (b.type === 'h1' || b.type === 'h2' || b.type === 'h3') out.push('<' + b.type + cls + style + '>' + runsToHtml_(b.runs) + '</' + b.type + '>');
    else if (b.type === 'p') out.push('<p' + cls + style + '>' + (runsToHtml_(b.runs) || '<br>') + '</p>');
    else if (b.type === 'quote') out.push('<blockquote' + cls + style + '>' + runsToHtml_(b.runs) + '</blockquote>');
    else if (b.type === 'list') {
      var tag = b.ordered ? 'ol' : 'ul';
      out.push('<' + tag + '>' + b.items.map(function (it) {
        return '<li style="margin-inline-start:' + it.level + 'em">' + runsToHtml_(it.runs) + '</li>';
      }).join('') + '</' + tag + '>');
    }
    else if (b.type === 'hr') out.push('<hr>');
    else if (b.type === 'pagebreak') out.push('<div class="pagebreak"></div>');
    else if (b.type === 'image') out.push('<figure><img src="' + escapeHtml_(b.src) + '" alt="' + escapeHtml_(b.alt) + '" style="width:' + Math.round(b.width) + 'px"></figure>');
    else if (b.type === 'table') {
      out.push('<table>' + b.rows.map(function (row) {
        return '<tr>' + row.map(function (c) { return '<td>' + runsToHtml_(c.runs) + '</td>'; }).join('') + '</tr>';
      }).join('') + '</table>');
    }
  });
  return '<!DOCTYPE html>\n<html lang="ja">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>' +
    escapeHtml_(title) + '</title>\n<link rel="preconnect" href="https://fonts.googleapis.com">\n' +
    '<link href="https://fonts.googleapis.com/css2?family=Noto+Serif+JP:wght@400;700&family=Noto+Sans+JP:wght@400;700&family=BIZ+UDMincho&family=BIZ+UDGothic&family=Shippori+Mincho&family=Yuji+Syuku&display=swap" rel="stylesheet">\n' +
    '<style>' + css + '</style>\n</head>\n<body>\n<main class="page">\n' + out.join('\n') + '\n</main>\n</body>\n</html>\n';
}

function runsToHtml_(runs) {
  return runs.map(function (r) {
    if (r.warichu) return '<span class="warichu">（' + escapeHtml_(r.warichu) + '）</span>';
    var s = escapeHtml_(r.text);
    if (r.tcy) s = '<span class="tcy">' + s + '</span>';
    if (r.ruby) s = '<ruby>' + s + '<rt>' + escapeHtml_(r.ruby) + '</rt></ruby>';
    if (r.emphasis) s = '<span class="em-' + r.emphasis + '">' + s + '</span>';
    if (r.bold) s = '<b>' + s + '</b>';
    if (r.italic) s = '<i>' + s + '</i>';
    if (r.underline) s = '<u>' + s + '</u>';
    if (r.wavy) s = '<span class="wavy">' + s + '</span>';
    if (r.strike) s = '<s>' + s + '</s>';
    var st = [];
    if (r.color) st.push('color:' + r.color);
    if (r.bg) st.push('background-color:' + r.bg);
    if (r.fontSize) st.push('font-size:' + r.fontSize + 'pt');
    if (r.fontFamily) st.push('font-family:\'' + r.fontFamily + '\'');
    if (st.length) s = '<span style="' + st.join(';') + '">' + s + '</span>';
    if (r.link) s = '<a href="' + escapeHtml_(r.link) + '">' + s + '</a>';
    return s;
  }).join('');
}

// ===================================================================
// 8. テンプレート
// ===================================================================

function getTemplateList_() {
  return getTemplatesAll_().map(function (t) {
    return { id: t.id, name: t.name, description: t.description, defaultTitle: t.defaultTitle, mode: normalizePage_(t.page).mode };
  });
}

function getTemplateById_(id) {
  var all = getTemplatesAll_();
  for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i];
  return null;
}

function getTemplatesAll_() {
  var one = function (html) { return [{ id: 's1', name: '本編', html: html }]; };
  return [
    {
      id: 'blank',
      name: '白紙',
      description: 'A4横・明朝体の何もない文書',
      defaultTitle: DEFAULT_TITLE,
      page: {},
      sheets: one('<p><br></p>')
    },
    {
      id: 'novel',
      name: '小説原稿',
      description: '本編・プロット・設定資料の3シートつき。章見出しと一字下げの本文',
      defaultTitle: '無題の小説',
      page: { size: 'A4', orientation: 'landscape', fontSize: 11, lineHeight: 1.9 },
      sheets: [
        { id: 's1', name: '本編', html: [
          '<p class="td-title td-align-center">作品名</p>',
          '<p class="td-align-end">作者名</p>',
          '<h1>第<span class="td-tcy">1</span>章　見出し</h1>',
          '<p>　ここから本文を書きます。段落の始まりは一字下げます。</p>',
          '<p>「会話文はかぎ括弧から始めます」</p>',
          '<p>　場面が変わるときは、区切り記号を入れます。</p>',
          '<p class="td-align-center">＊</p>',
          '<p>　続きの本文。</p>'
        ].join('') },
        { id: 's2', name: 'プロット', html: [
          '<h1>あらすじ</h1><p>（一行で）</p>',
          '<h1>起</h1><p></p><h1>承</h1><p></p><h1>転</h1><p></p><h1>結</h1><p></p>'
        ].join('') },
        { id: 's3', name: '設定資料', html: [
          '<h1>登場人物</h1><p>名前（読み）：年齢・立場・性格</p>',
          '<h1>舞台</h1><p>時代・場所</p>',
          '<h1>用語</h1><p>（辞書パネルにも登録できます）</p>'
        ].join('') }
      ]
    },
    {
      id: 'sakubun',
      name: '作文・原稿用紙',
      description: '400字詰め（20字×20行）の原稿用紙。題名・名前・本文の書き方つき',
      defaultTitle: '作文',
      page: { size: 'B4', orientation: 'landscape', mode: 'genko', genko: { chars: 20, lines: 20 }, fontSize: 14, lineHeight: 1.0, margins: { top: 15, right: 15, bottom: 15, left: 15 }, pageNumbers: { show: true, position: 'bottom-center' } },
      sheets: one([
        '<p data-indent="2">題名</p>',
        '<p class="td-align-end">〇年〇組　名前</p>',
        '<p>　書き出しの段落は一マス空けて書きます。</p>',
        '<p>　段落を変えるときも、一マス空けます。</p>'
      ].join(''))
    },
    {
      id: 'koubunsho',
      name: '縦書き公文書',
      description: '文書番号・日付・宛先・発信者・件名・本文・記書きのある縦書きの通知',
      defaultTitle: '通知',
      page: { size: 'A4', orientation: 'landscape', fontSize: 12, lineHeight: 1.9 },
      sheets: one([
        '<p class="td-align-end">〇〇第〇〇〇号</p>',
        '<p class="td-align-end">令和〇年〇月〇日</p>',
        '<p>〇〇〇〇　様</p>',
        '<p class="td-align-end">〇〇〇〇〇〇</p>',
        '<p class="td-title td-align-center">〇〇〇〇について（通知）</p>',
        '<p>　このことについて、下記のとおり〇〇しますので通知します。</p>',
        '<p class="td-align-center">記</p>',
        '<p data-indent="1">一　〇〇〇〇</p>',
        '<p data-indent="1">二　〇〇〇〇</p>',
        '<p class="td-align-end">以上</p>'
      ].join(''))
    },
    {
      id: 'aisatsu',
      name: '挨拶状',
      description: '拝啓〜敬具、記書きのある縦書きの挨拶状',
      defaultTitle: '挨拶状',
      page: { size: 'A4', orientation: 'landscape', fontSize: 12, lineHeight: 1.9 },
      sheets: one([
        '<p class="td-align-end">令和〇年〇月〇日</p>',
        '<p>〇〇〇〇　様</p>',
        '<p class="td-align-end">〇〇〇〇</p>',
        '<p class="td-title td-align-center">件名</p>',
        '<p>拝啓　〇〇の候、ますますご清祥のこととお喜び申し上げます。</p>',
        '<p>　さて、このたび〇〇〇〇。</p>',
        '<p>　まずは略儀ながら書中をもってご挨拶申し上げます。</p>',
        '<p class="td-align-end">敬具</p>',
        '<p class="td-align-center">記</p>',
        '<p data-indent="1">一　日時　令和〇年〇月〇日</p>',
        '<p data-indent="1">二　場所　〇〇〇〇</p>',
        '<p class="td-align-end">以上</p>'
      ].join(''))
    },
    {
      id: 'report',
      name: '論文・レポート',
      description: '題・氏名・章立て・参考文献のあるレポート',
      defaultTitle: 'レポート',
      page: { size: 'A4', orientation: 'landscape', fontSize: 10.5, lineHeight: 1.75 },
      sheets: one([
        '<p class="td-title td-align-center">題名</p>',
        '<p class="td-align-end">所属　氏名</p>',
        '<h1>一　はじめに</h1>',
        '<p>　目的と背景を書きます。</p>',
        '<h1>二　方法</h1>',
        '<p>　何をどのように調べたかを書きます。</p>',
        '<h1>三　結果と考察</h1>',
        '<p>　分かったことと、その理由を書きます。</p>',
        '<h1>四　おわりに</h1>',
        '<p>　まとめと今後の課題を書きます。</p>',
        '<h2>参考文献</h2>',
        '<p>著者名『書名』出版社、発行年。</p>'
      ].join(''))
    },
    {
      id: 'shikiji',
      name: '式辞・祝辞',
      description: '式典で読み上げる式辞・祝辞（大きめの文字、ゆったりした行間）',
      defaultTitle: '式辞',
      page: { size: 'A4', orientation: 'landscape', fontSize: 16, lineHeight: 2.2, margins: { top: 25, right: 25, bottom: 25, left: 25 }, pageNumbers: { show: false } },
      sheets: one([
        '<p class="td-title td-align-center">式辞</p>',
        '<p>　〇〇の候、本日ここに、〇〇をお迎えし、令和〇年度〇〇式を挙行できますことは、この上ない喜びです。</p>',
        '<p>　（本文）</p>',
        '<p>　結びに、皆さんのこれからのご活躍を心から願い、式辞といたします。</p>',
        '<p data-indent="3">令和〇年〇月〇日</p>',
        '<p class="td-align-end">〇〇〇〇〇〇　〇〇　〇〇〇〇</p>'
      ].join(''))
    },
    {
      id: 'hagaki',
      name: 'はがき（挨拶状）',
      description: 'はがき縦の短い挨拶状（年賀・暑中見舞い・お礼など）',
      defaultTitle: 'はがき',
      page: { size: 'hagaki', orientation: 'portrait', fontSize: 11, lineHeight: 1.9, margins: { top: 12, right: 10, bottom: 12, left: 10 }, pageNumbers: { show: false } },
      sheets: one([
        '<p class="td-title">謹んで新春のお慶びを申し上げます</p>',
        '<p>　旧年中は大変お世話になりました。</p>',
        '<p>　本年もどうぞよろしくお願いいたします。</p>',
        '<p data-indent="2">令和〇年　元旦</p>'
      ].join(''))
    }
  ];
}

// ===================================================================
// 9. 設定（ユーザーごと）
// ===================================================================

function readSettings_() {
  var raw = PropertiesService.getUserProperties().getProperty(PROP_SETTINGS);
  var saved = {};
  if (raw) { try { saved = JSON.parse(raw) || {}; } catch (err) { saved = {}; } }
  return normalizeSettings_(saved);
}

function writeSettings_(partial) {
  var merged = readSettings_();
  Object.keys(partial || {}).forEach(function (k) {
    if (DEFAULT_SETTINGS.hasOwnProperty(k)) merged[k] = partial[k];
  });
  var clean = normalizeSettings_(merged);
  PropertiesService.getUserProperties().setProperty(PROP_SETTINGS, JSON.stringify(clean));
  return clean;
}

function normalizeSettings_(s) {
  var d = DEFAULT_SETTINGS;
  var bool = function (k) { return typeof s[k] === 'boolean' ? s[k] : d[k]; };
  return {
    theme: ['light', 'sepia', 'navy', 'board'].indexOf(s.theme) >= 0 ? s.theme : (s.theme === 'dark' ? 'navy' : d.theme),
    privacyFilter: bool('privacyFilter'),
    wheelHorizontal: bool('wheelHorizontal'),
    wheelSpeed: clampNum_(s.wheelSpeed, 0.5, 3, d.wheelSpeed),
    zoom: clampInt_(s.zoom, 25, 200, d.zoom),
    zoomFit: bool('zoomFit'),
    zoomFitExact: bool('zoomFitExact'),
    displayName: cleanText_(s.displayName, 50) || d.displayName,
    autosaveDelayMs: clampInt_(s.autosaveDelayMs, 800, 10000, d.autosaveDelayMs),
    showOutline: bool('showOutline'),
    showPalette: bool('showPalette'),
    showRulers: bool('showRulers'),
    showFunctionBar: bool('showFunctionBar'),
    showMarks: bool('showMarks'),
    pageGuides: bool('pageGuides'),
    focusMode: bool('focusMode'),
    autoTcy: bool('autoTcy'),
    autoPunct: bool('autoPunct'),
    viewMode: ['draft', 'image', 'print', 'spread'].indexOf(s.viewMode) >= 0 ? s.viewMode : d.viewMode,
    phase: ['edit', 'outline', 'layout', 'proof', 'viewer'].indexOf(s.phase) >= 0 ? s.phase : d.phase,
    proofStyle: ['novel', 'business', 'paper', 'custom'].indexOf(s.proofStyle) >= 0 ? s.proofStyle : d.proofStyle,
    speechRate: clampNum_(s.speechRate, 0.5, 2, d.speechRate),
    speechPitch: clampNum_(s.speechPitch, 0.5, 2, d.speechPitch),
    speechVoice: cleanText_(s.speechVoice, 100),
    lastDocId: isValidId_(s.lastDocId) ? s.lastDocId : ''
  };
}

function rememberLastDoc_(docId) {
  try { writeSettings_({ lastDocId: docId }); } catch (err) { /* 設定が保存できなくても文書は開く */ }
}

// ===================================================================
// 9b. ユーザーデータ（ドライブのJSON）
// ===================================================================

function defaultUserData_() {
  return {
    snippets: [],        // 自分で登録した定型文 [{ id, group, title, text }]
    googleFonts: [],     // 追加した Google Fonts の名前
    localFonts: [],      // このPCのフォントから選んだ名前
    proofRules: { variants: [], ngWords: [] } // 表記ゆれの組（[['出来る','できる'], ...]）と使わない言葉
  };
}

function normalizeUserData_(raw) {
  var r = (raw && typeof raw === 'object') ? raw : {};
  var d = defaultUserData_();
  d.snippets = (Array.isArray(r.snippets) ? r.snippets : []).slice(0, 300).filter(function (x) { return x && typeof x === 'object'; }).map(function (x) {
    return {
      id: isSafeToken_(x.id) ? x.id : ('t' + Utilities.getUuid().replace(/-/g, '').slice(0, 10)),
      group: cleanText_(x.group, 30) || '自分の定型文',
      title: cleanText_(x.title, 60) || '（無題）',
      text: cleanText_(x.text, 4000)
    };
  });
  d.googleFonts = (Array.isArray(r.googleFonts) ? r.googleFonts : []).filter(isFontName_).slice(0, 60);
  d.localFonts = (Array.isArray(r.localFonts) ? r.localFonts : []).filter(isFontName_).slice(0, 100);
  var pr = (r.proofRules && typeof r.proofRules === 'object') ? r.proofRules : {};
  d.proofRules.variants = (Array.isArray(pr.variants) ? pr.variants : []).slice(0, 500).filter(function (v) {
    return Array.isArray(v) && v.length >= 2;
  }).map(function (v) { return v.slice(0, 5).map(function (w) { return cleanText_(String(w), 30); }).filter(Boolean); }).filter(function (v) { return v.length >= 2; });
  d.proofRules.ngWords = (Array.isArray(pr.ngWords) ? pr.ngWords : []).slice(0, 500).map(function (w) { return cleanText_(String(w), 30); }).filter(Boolean);
  return d;
}

function getUserDataFile_(create) {
  var root = getRootFolder_();
  var it = root.getFilesByName(USER_DATA_FILE);
  while (it.hasNext()) { var f = it.next(); if (!f.isTrashed()) return f; }
  if (!create) return null;
  var file = root.createFile(Utilities.newBlob(JSON.stringify(defaultUserData_()), DOC_MIME, USER_DATA_FILE));
  file.setDescription('縦郎のユーザーデータ（定型文・フォントの一覧など）');
  return file;
}

function readUserData_() {
  var f = getUserDataFile_(false);
  if (!f) return defaultUserData_();
  try { return normalizeUserData_(JSON.parse(f.getBlob().getDataAsString('UTF-8'))); } catch (err) { return defaultUserData_(); }
}

function writeUserData_(partial) {
  var cur = readUserData_();
  ['snippets', 'googleFonts', 'localFonts', 'proofRules'].forEach(function (k) {
    if (partial.hasOwnProperty(k)) cur[k] = partial[k];
  });
  var clean = normalizeUserData_(cur);
  var json = JSON.stringify(clean);
  if (json.length > 2 * 1024 * 1024) throw appError_('TOO_LARGE', '定型文などが多すぎて保存できません。');
  var f = getUserDataFile_(true);
  withRetry_(function () { f.setContent(json); });
  return clean;
}

// ===================================================================
// 9c. カスタムフォント（内部用）
// ===================================================================

function getFontFolder_() {
  var props = PropertiesService.getUserProperties();
  var id = props.getProperty(PROP_FONT_FOLDER_ID);
  if (id) {
    try { var f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (err) { /* 作り直す */ }
  }
  var it = DriveApp.getRootFolder().getFoldersByName(FONT_FOLDER_NAME);
  while (it.hasNext()) { var c = it.next(); if (!c.isTrashed()) { props.setProperty(PROP_FONT_FOLDER_ID, c.getId()); return c; } }
  var created = DriveApp.getRootFolder().createFolder(FONT_FOLDER_NAME);
  created.setDescription('縦郎（縦書きワープロ）に追加したフォントの保存フォルダです。');
  props.setProperty(PROP_FONT_FOLDER_ID, created.getId());
  return created;
}

function fontExt_(fileName) {
  var m = /\.([A-Za-z0-9]+)$/.exec(String(fileName || ''));
  if (!m) return '';
  var e = m[1].toLowerCase();
  return FONT_EXTS.hasOwnProperty(e) ? e : '';
}

function sanitizeFontFamily_(name) {
  var t = String(name || '').replace(/["'<>;{}\\\(\)\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return t || 'カスタムフォント';
}

/** ファイルの先頭の数バイトからフォントの形式を調べる */
function detectFontFormat_(bytes) {
  if (!bytes || bytes.length < 12) return '';
  var b = function (i) { return bytes[i] & 255; };
  var sig = String.fromCharCode(b(0), b(1), b(2), b(3));
  if (b(0) === 0 && b(1) === 1 && b(2) === 0 && b(3) === 0) return 'truetype';
  if (sig === 'true') return 'truetype';
  if (sig === 'OTTO') return 'opentype';
  if (sig === 'wOFF') return 'woff';
  if (sig === 'wOF2') return 'woff2';
  return '';
}

function fontInfo_(file) {
  var desc = {};
  try { desc = JSON.parse(file.getDescription() || '{}'); } catch (err) { desc = {}; }
  var ext = fontExt_(file.getName()) || 'ttf';
  var fmt = desc.format || { ttf: 'truetype', otf: 'opentype', woff: 'woff', woff2: 'woff2' }[ext];
  return {
    fontId: file.getId(),
    family: desc.family || file.getName().replace(/\.[^.]+$/, ''),
    format: fmt,
    ext: ext,
    originalName: desc.originalName || '',
    sizeBytes: file.getSize(),
    createdTime: file.getDateCreated().toISOString()
  };
}

function listFontsInternal_() {
  var folder = getFontFolder_();
  var out = [];
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    if (f.isTrashed() || !fontExt_(f.getName())) continue;
    out.push(fontInfo_(f));
  }
  out.sort(function (a, b) { return a.family.localeCompare(b.family, 'ja'); });
  return out;
}

function getFontFile_(fontId) {
  if (!isValidId_(fontId)) throw appError_('INVALID', 'フォントのIDが正しくありません。');
  var file;
  try { file = DriveApp.getFileById(fontId); } catch (err) { throw appError_('NOT_FOUND', 'フォントが見つかりません。'); }
  if (file.isTrashed()) throw appError_('NOT_FOUND', 'このフォントはゴミ箱に入っています。');
  var folderId = getFontFolder_().getId();
  var parents = file.getParents();
  var ok = false;
  while (parents.hasNext()) { if (parents.next().getId() === folderId) { ok = true; break; } }
  if (!ok || !fontExt_(file.getName())) throw appError_('FORBIDDEN', 'TateDocs_Fonts フォルダのフォントではありません。');
  return file;
}

function getFontUploadFolder_(uploadId) {
  if (!/^[a-f0-9]{32}$/.test(String(uploadId || ''))) throw appError_('INVALID', 'アップロードの番号が正しくありません。');
  var it = getFontFolder_().getFoldersByName('_upload_' + uploadId);
  while (it.hasNext()) { var f = it.next(); if (!f.isTrashed()) return f; }
  throw appError_('NOT_FOUND', 'アップロードの途中のデータが見つかりません。もう一度アップロードしてください。');
}

/** 1日以上前の、途中で止まったアップロードを片づける */
function cleanupFontUploads_(folder) {
  var it = folder.getFolders();
  var limit = Date.now() - 24 * 3600 * 1000;
  while (it.hasNext()) {
    var f = it.next();
    if (f.getName().indexOf('_upload_') !== 0 || f.isTrashed()) continue;
    var info = {};
    try { info = JSON.parse(f.getDescription() || '{}'); } catch (err) { info = {}; }
    if (!info.startedAt || Date.parse(info.startedAt) < limit) f.setTrashed(true);
  }
}

// ===================================================================
// 10. 共通の道具
// ===================================================================

/**
 * API の共通処理。成功は { ok:true, ... }、想定内の失敗は { ok:false, error } で返す。
 */
function api_(fn) {
  try {
    var result = fn();
    var out = { ok: true };
    Object.keys(result || {}).forEach(function (k) { out[k] = result[k]; });
    return out;
  } catch (err) {
    if (err && err.isAppError) {
      return { ok: false, error: { code: err.code, message: err.message, detail: err.detail || null } };
    }
    console.error(err && err.stack ? err.stack : err);
    var msg = String(err && err.message ? err.message : err);
    var code = 'INTERNAL';
    if (/Service invoked too many times|Rate Limit|quota/i.test(msg)) code = 'QUOTA';
    else if (/Drive|ドライブ|backend|Service error|サービス エラー/i.test(msg)) code = 'DRIVE_ERROR';
    else if (/permission|権限|access denied|authoriz/i.test(msg)) code = 'FORBIDDEN';
    var friendly = {
      QUOTA: 'Googleの利用回数の上限に近づいています。少し待ってからもう一度試してください。',
      DRIVE_ERROR: 'Googleドライブとのやり取りに失敗しました。少し待ってからもう一度試してください。',
      FORBIDDEN: 'ドライブのファイルにアクセスする権限がありません。',
      INTERNAL: '思わぬエラーが起きました。もう一度試してください。'
    };
    return { ok: false, error: { code: code, message: friendly[code], detail: msg.slice(0, 300) } };
  }
}

function appError_(code, message, detail) {
  var e = new Error(message);
  e.isAppError = true;
  e.code = code;
  e.detail = detail || null;
  return e;
}

function withLock_(fn) {
  var lock = LockService.getUserLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    throw appError_('LOCK_TIMEOUT', 'ほかの保存が終わるのを待っています。少し待ってからもう一度試してください。');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/**
 * ドライブの一時的なエラーのときに、間を空けて2回までやり直す。
 */
function withRetry_(fn, attempts) {
  var n = attempts || 3;
  var lastErr;
  for (var i = 0; i < n; i++) {
    try {
      return fn();
    } catch (err) {
      if (err && err.isAppError) throw err;
      lastErr = err;
      if (i < n - 1) Utilities.sleep(500 * Math.pow(2, i));
    }
  }
  throw lastErr;
}

function isValidId_(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{10,200}$/.test(id);
}

function isSafeToken_(s) {
  return typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);
}

function isColor_(c) {
  return typeof c === 'string' && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(c);
}

function isIso_(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(s) && !isNaN(Date.parse(s));
}

function parseIsoMs_(s) {
  if (!isIso_(s)) return 0;
  return Date.parse(s);
}

function nowIso_() {
  return new Date().toISOString();
}

function formatLocal_(date, pattern) {
  return Utilities.formatDate(date, 'Asia/Tokyo', pattern);
}

function toInt_(v, def) {
  var n = parseInt(v, 10);
  return isNaN(n) ? def : n;
}

function clampInt_(v, min, max, def) {
  var n = parseInt(v, 10);
  if (isNaN(n)) return def;
  return Math.max(min, Math.min(max, n));
}

function clampNum_(v, min, max, def) {
  var n = typeof v === 'number' ? v : parseFloat(v);
  if (isNaN(n) || !isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

function cleanText_(s, max) {
  if (typeof s !== 'string') return '';
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);
}

function sanitizeTitle_(title) {
  var t = typeof title === 'string' ? title : '';
  t = t.replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\\/:\*\?"<>\|]/g, '')
    .replace(/\.tatedoc\.json$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > MAX_TITLE_LENGTH) t = t.slice(0, MAX_TITLE_LENGTH);
  return t || DEFAULT_TITLE;
}

function sanitizeLabel_(label) {
  return cleanText_(typeof label === 'string' ? label.trim() : '', 100);
}

function fileSafeName_(title) {
  return sanitizeTitle_(title).replace(/\s/g, '_');
}

function normalizeForSearch_(s) {
  var t = String(s || '');
  try { t = t.normalize('NFKC'); } catch (err) { /* 古い環境では正規化しない */ }
  return t.toLowerCase().replace(/\s+/g, '');
}

function escapeHtml_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function decodeEntitiesLoose_(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);?/gi, function (a, h) { return String.fromCharCode(parseInt(h, 16)); })
    .replace(/&#(\d+);?/g, function (a, d) { return String.fromCharCode(parseInt(d, 10)); })
    .replace(/&colon;/gi, ':').replace(/&tab;/gi, '\t').replace(/&newline;/gi, '\n')
    .replace(/&quot;/g, '"').replace(/&apos;/g, '\'').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function mmToPt_(mm) {
  return Math.round(mm * 72 / 25.4 * 100) / 100;
}

function repeatStr_(s, n) {
  var out = '';
  for (var i = 0; i < n; i++) out += s;
  return out;
}

function toZenkakuNumber_(n) {
  return String(n).replace(/[0-9]/g, function (d) { return String.fromCharCode(d.charCodeAt(0) + 0xFEE0); });
}

/**
 * 1〜9999 を漢数字にする（例: 12 → 十二、105 → 百五）。
 */
function toKanjiNumber_(n) {
  var digits = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  var units = ['', '十', '百', '千'];
  n = Math.floor(n);
  if (n <= 0) return '〇';
  if (n > 9999) return String(n);
  var s = '';
  var str = String(n);
  for (var i = 0; i < str.length; i++) {
    var d = parseInt(str.charAt(i), 10);
    var u = str.length - 1 - i;
    if (d === 0) continue;
    s += (d === 1 && u > 0 ? '' : digits[d]) + units[u];
  }
  return s;
}

// ===================================================================
// 11. 動作確認用（GASエディタから手で実行する）
// ===================================================================

/**
 * GASエディタで関数「selfTest」を選んで実行すると、保存フォルダ（TateDocs_Files・TateDocs_Fonts）を作り、
 * テスト用の文書を作って保存・履歴・書き出しまで試し、最後にゴミ箱へ入れる。
 * 結果は「実行ログ」に出る。
 */
function selfTest() {
  var log = [];
  function check(label, res) {
    log.push((res && res.ok ? 'OK  ' : 'NG  ') + label + (res && !res.ok ? ' … ' + JSON.stringify(res.error) : ''));
    return res;
  }
  var boot = check('getBootstrap', getBootstrap());
  var created = check('createDocument', createDocument({ title: '縦郎 動作確認テスト', templateId: 'novel' }));
  if (!created.ok) { console.log(log.join('\n')); return log; }
  var d = created.document;
  var saved = check('saveDocument', saveDocument({ docId: d.docId, baseRevision: d.revision, sheets: [{ id: 's1', name: '本編', html: '<p>テスト<span class="td-tcy">12</span>月</p>' }, { id: 's2', name: 'メモ', html: '<p>メモ</p>' }] }));
  check('saveDocument（競合を検出）', (function () {
    var r = saveDocument({ docId: d.docId, baseRevision: d.revision, sheets: [{ id: 's1', name: '本編', html: '<p>古い内容</p>' }] });
    return { ok: !r.ok && r.error.code === 'CONFLICT', error: r.error };
  })());
  check('listVersions', listVersions(d.docId));
  check('createSnapshot', createSnapshot(d.docId, '確認用'));
  var blocks = [{ type: 'title', runs: [{ text: '動作確認' }] }, { type: 'p', indent: 1, runs: [{ text: '漢字', ruby: 'かんじ' }, { text: 'のテスト' }] }];
  check('buildTextExport（青空文庫）', buildTextExport({ title: '動作確認', blocks: blocks, format: 'aozora' }));
  var gdoc = check('exportToGoogleDoc', exportToGoogleDoc({ title: '縦郎 動作確認テスト', blocks: blocks, page: d.page }));
  check('listFonts', listFonts());
  check('getUserData', getUserData());
  check('trashDocument', trashDocument(d.docId));
  if (gdoc.ok) { try { DriveApp.getFileById(gdoc.docId).setTrashed(true); } catch (err) { /* そのまま */ } }
  console.log(log.join('\n'));
  if (boot.ok) console.log('保存フォルダ: ' + boot.rootFolder.url);
  if (saved && saved.ok) console.log('保存後の版: ' + saved.revision);
  return log;
}

APP_VERSION = '2026-12-25 v21 web';
window.__tateroServer = {getBootstrap: getBootstrap, listDocuments: listDocuments, createDocument: createDocument, openDocument: openDocument, saveDocument: saveDocument, renameDocument: renameDocument, copyDocument: copyDocument, trashDocument: trashDocument, listVersions: listVersions, getVersion: getVersion, createSnapshot: createSnapshot, restoreVersion: restoreVersion, copyFromVersion: copyFromVersion, deleteVersion: deleteVersion, getTemplates: getTemplates, getUserSettings: getUserSettings, saveUserSettings: saveUserSettings, exportToGoogleDoc: exportToGoogleDoc, buildTextExport: buildTextExport, fetchImageAsDataUrl: fetchImageAsDataUrl, beginExportSave: beginExportSave, uploadExportChunk: uploadExportChunk, finishExportSave: finishExportSave, getRootFolderInfo: getRootFolderInfo, getUserData: getUserData, saveUserData: saveUserData, listFonts: listFonts, beginFontUpload: beginFontUpload, uploadFontChunk: uploadFontChunk, finishFontUpload: finishFontUpload, getFontChunk: getFontChunk, renameFont: renameFont, deleteFont: deleteFont, selfTest: selfTest};
})(window.__tateroGas.DriveApp, window.__tateroGas.Utilities, window.__tateroGas.LockService, window.__tateroGas.PropertiesService, window.__tateroGas.DocumentApp, window.__tateroGas.UrlFetchApp, window.__tateroGas.HtmlService, window.__tateroGas.ScriptApp, window.__tateroGas.Logger);
