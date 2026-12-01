// 生ログ → 利用回数への変換。生ログは読むだけで書き換えない。
//
// 判定ルール：同じ device_id・同じ text_id で「最後にカウントした記録の時刻」から
// しきい値以内の再アクセスは同一利用とみなす。主な値は 90 分（授業の長さから事前に固定）。
// 感度分析として 2/30/60/90/120/180 分でも数え直し、結果は「最小〜最大」の幅で出す。
// 件数が少ないうちは、データからの閾値推定やブートストラップは使わない。

var ANALYSIS_SHEET = "解析";
var THRESHOLDS_MIN = [2, 30, 60, 90, 120, 180];
var PRIMARY_THRESHOLD_MIN = 90;
var ALL = "（合計）";
// これより前の記録は導入時の動作確認なので数えない（生ログには残したまま、解析でだけ除外する）。
// 最後の確認記録が 2026-10-08 02:50:11 なので、その次の秒から数える。
var COUNT_FROM = "2026-10-08 02:50:12";
// 自分（管理者）の端末など、利用回数に入れたくない端末の device_id を「除外端末」シートに書く。
// 載っている端末の記録は過去分も含めて解析・人気順の両方から外す（生ログには残す）。
var EXCLUDE_SHEET = "除外端末";
// 受け口は誰でも送れるので、偽の記録を大量に送られたときに回数が膨らまないよう、
// 「短い時間に多すぎる記録」を疑わしいとみなして解析・人気順から外す（生ログには残す）。
// しきい値は、普通の授業での利用では届かない大きさにしてある（変えるときは本人に確認する）。
var BURST_WINDOW_MIN = 10;       // この分数の中で
var BURST_MAX_ALL = 50;          // 全体でこの件数を超えたら、その時間帯の記録をすべて疑わしいとする
var BURST_MAX_PER_DEVICE = 20;   // 1つの端末でこの件数を超えたら、その端末のその時間帯の記録を疑わしいとする
// 保存期間：月が終わってから3か月たった月の生ログを消す（生ログが残るのは最大でおよそ4か月分）。
// 消す前に、その月の利用回数（テキスト別・しきい値別）を「月別集計」シートに固定して残す。
// 月別集計に入った月は、あとから除外端末・疑わしい記録のしきい値を変えても数え直さない。
var ARCHIVE_SHEET = "月別集計";
// 疑わしい記録がある月の生ログは、本人が「削除の確認」シートで✓を入れるまで消さない。
var CONFIRM_SHEET = "削除の確認";
var CONFIRM_HEADER = ["月", "疑わしい記録", "確認した（✓で削除）", "状態"];
var RETENTION_MONTHS = 3;

function excludedDeviceIds_(ss) {
  var sh = ss.getSheetByName(EXCLUDE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(EXCLUDE_SHEET);
    sh.getRange(1, 1, 1, 3).setValues([["デバイス名", "device_id", "メモ"]]).setFontWeight("bold");
    sh.setFrozenRows(1);
    sh.getRange("B:B").setNumberFormat("@");
  }
  var ids = {};
  // 列の並びが変わっても読めるよう、見出しが device_id の列を探す。
  var values = sh.getDataRange().getValues();
  var col = values[0].map(function (h) { return String(h).trim(); }).indexOf("device_id");
  if (col < 0) return {};
  values.slice(1).forEach(function (r) {
    var id = String(r[col]).trim().toLowerCase();
    if (id) ids[id] = true;
  });
  return ids;
}

// 生ログを読み、集計に使う記録だけを返す（解析と人気順で共通）。
// 動作確認の期間・除外端末・疑わしい記録を外す。生ログそのものは書き換えない。
function loadEvents_(ss) {
  var raw = ss.getSheetByName("生ログ");
  var values = raw ? raw.getDataRange().getValues().slice(1) : [];
  var tz = ss.getSpreadsheetTimeZone();
  var countFrom = Utilities.parseDate(COUNT_FROM, tz, "yyyy-MM-dd HH:mm:ss").getTime();
  var excluded = excludedDeviceIds_(ss);
  // 生ログにある月（数えない記録しかない月も含む）。保存期間で消す対象を漏らさないために使う。
  var rawMonths = {};
  values.forEach(function (r) { if (r[0] instanceof Date) rawMonths[Utilities.formatDate(r[0], tz, "yyyy-MM")] = true; });
  var events = values
    .filter(function (r) { return r[0] instanceof Date && r[0].getTime() >= countFrom && r[1] && r[2] && !excluded[String(r[1]).toLowerCase()]; })
    .map(function (r) {
      return {
        time: r[0].getTime(),
        month: Utilities.formatDate(r[0], tz, "yyyy-MM"),
        deviceId: String(r[1]),
        textId: String(r[2]),
        referrer: String(r[3]),
      };
    });
  var flags = suspiciousFlags(events, BURST_WINDOW_MIN, BURST_MAX_ALL, BURST_MAX_PER_DEVICE);
  var suspiciousByMonth = {};
  events.forEach(function (e, i) {
    if (flags[i]) suspiciousByMonth[e.month] = (suspiciousByMonth[e.month] || 0) + 1;
  });
  return {
    events: events.filter(function (e, i) { return !flags[i]; }),
    suspicious: flags.filter(function (f) { return f; }).length,
    suspiciousByMonth: suspiciousByMonth,
    rawMonths: Object.keys(rawMonths),
    excludedDevices: Object.keys(excluded).length,
  };
}

function runAnalysis() {
  var ss = SpreadsheetApp.getActive();
  var tz = ss.getSpreadsheetTimeZone();
  var loaded = loadEvents_(ss);
  var events = loaded.events;

  var live = buildReport(events, THRESHOLDS_MIN);
  var currentMonth = Utilities.formatDate(new Date(), tz, "yyyy-MM");
  // 終わった月を月別集計に固定してから、保存期間を過ぎた生ログを消す（この順番を崩さない）。
  var archive = archiveMonths_(ss, live.counts, currentMonth, loaded.rawMonths);
  var cutoff = purgeCutoff(currentMonth, RETENTION_MONTHS);
  var confirm = readConfirm_(ss);
  var held = purgeHolds(loaded.suspiciousByMonth, confirm.approved, cutoff, archive.months);
  var deleted = purgeRawLog_(ss, tz, cutoff, archive.months, held);
  updateConfirm_(ss, confirm, held, deleted, loaded.suspiciousByMonth, tz);

  var out = { counts: mergeCounts(archive.rows, live.counts, archive.months), gaps: live.gaps };
  // referrer が general の内訳行は（合計）と区別していないので表示しない。
  out.counts = out.counts.filter(function (c) { return c.referrer !== "general"; });
  var sheet = ss.getSheetByName(ANALYSIS_SHEET) || ss.insertSheet(ANALYSIS_SHEET);
  resetSheet_(sheet);

  // レイアウト：左に「利用回数」(A〜K)、1列あけて右に「連続して開いた間隔」(M〜P)。
  // 見出し行(4行目)を共通にして固定し、縦に長くなっても列名が見えるようにする。
  var width = 5 + THRESHOLDS_MIN.length;
  var gapCol = width + 2;
  var head = 4;
  var countRows = out.counts.map(function (c) {
    return [c.period, c.textId, c.referrer, c.opens]
      .concat(c.byThreshold)
      .concat([c.min + "〜" + c.max + "回"]);
  });
  var gapRows = out.gaps.map(function (g) {
    return [g.textId, g.under1, g.from1to90, g.over90];
  });
  var lastRow = head + Math.max(countRows.length, gapRows.length, 1);

  // 「2026-10」や更新時刻が日付に化けないよう、書き込む前に文字列書式にしておく。
  sheet.getRange(1, 2).setNumberFormat("@");
  sheet.getRange(head, 1, lastRow - head + 1, 3).setNumberFormat("@");
  sheet.getRange(head, gapCol, lastRow - head + 1, 1).setNumberFormat("@");

  sheet.getRange(1, 1, 1, 3).setValues([["更新", Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm"), "主な値は " + PRIMARY_THRESHOLD_MIN + " 分。数字は感度分析の幅（最小〜最大）とあわせて読む。" + COUNT_FROM + " 以降の記録を集計（それより前は動作確認として除外）。除外端末 " + loaded.excludedDevices + " 台の記録も除外。" +
    (loaded.suspicious ? "【要確認】短時間に多すぎる疑わしい記録 " + loaded.suspicious + " 件を除外（生ログで確認）。" : "疑わしい記録はなし。") +
    (held.length ? "【削除待ち】" + held.join("・") + " の生ログは疑わしい記録があるため消していません。「" + CONFIRM_SHEET + "」シートで確認して✓を入れると、次の解析で消します。" : "")]]);
  sheet.getRange(3, 1).setValue("■ 利用回数（しきい値別）");
  sheet.getRange(3, gapCol).setValue("■ 同じ端末・同じテキストで連続して開いた間隔（残っている生ログの期間）");
  sheet.getRange(head, 1, 1, width).setValues([["期間", "text_id", "referrer", "開いた件数"]
    .concat(THRESHOLDS_MIN.map(function (m) { return m + "分"; }))
    .concat(["幅"])]);
  sheet.getRange(head, gapCol, 1, 4).setValues([["text_id", "1分未満", "1〜90分", "90分超"]]);
  if (countRows.length) sheet.getRange(head + 1, 1, countRows.length, width).setValues(countRows);
  if (gapRows.length) sheet.getRange(head + 1, gapCol, gapRows.length, 4).setValues(gapRows);

  formatAnalysis_(sheet, out.counts, out.gaps, width, gapCol, head, lastRow);
}

// 月別集計を読む。{ sheet, months: {月: true}, rows: [集計行] } を返す（無ければシートを作る）。
function readArchive_(ss) {
  var sh = ss.getSheetByName(ARCHIVE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(ARCHIVE_SHEET);
    sh.getRange("A:C").setNumberFormat("@"); // 「2026-10」が日付に化けないように
    sh.getRange(1, 1, 1, 4 + THRESHOLDS_MIN.length)
      .setValues([["月", "text_id", "referrer", "開いた件数"].concat(THRESHOLDS_MIN.map(function (m) { return m + "分"; }))])
      .setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  var rows = sh.getDataRange().getValues().slice(1)
    .filter(function (r) { return r[0] !== "" && r[1] !== ""; })
    .map(function (r) {
      var month = r[0] instanceof Date ? Utilities.formatDate(r[0], ss.getSpreadsheetTimeZone(), "yyyy-MM") : String(r[0]);
      return {
        period: month, textId: String(r[1]), referrer: String(r[2]), opens: Number(r[3]),
        byThreshold: THRESHOLDS_MIN.map(function (m, i) { return Number(r[4 + i]); }),
      };
    });
  var months = {};
  rows.forEach(function (r) { months[r.period] = true; });
  return { sheet: sh, months: months, rows: rows };
}

// まだ月別集計に入っていない終わった月を書き足す。{ months, rows } を返す。
// 数える記録が1件もない月（疑わしい記録・除外端末の記録だけの月）は、合計0回の行を入れる。
// こうしないと、その月が月別集計に入らず、生ログがいつまでも消えない。
function archiveMonths_(ss, liveCounts, currentMonth, rawMonths) {
  var a = readArchive_(ss), sh = a.sheet, months = a.months, rows = a.rows;
  var add = monthsToArchive(liveCounts, months, currentMonth, rawMonths);
  if (add.length) {
    var addSet = {};
    add.forEach(function (m) { addSet[m] = true; months[m] = true; });
    var fresh = archiveRows(liveCounts, add, THRESHOLDS_MIN.length);
    sh.getRange(sh.getLastRow() + 1, 1, fresh.length, 4 + THRESHOLDS_MIN.length).setValues(fresh.map(function (c) {
      return [c.period, c.textId, c.referrer, c.opens].concat(c.byThreshold);
    }));
    rows = rows.concat(fresh);
  }
  return { months: months, rows: rows };
}

// 生ログから、cutoffMonth より前の月で、月別集計に入っていて、held（確認待ち）でない月の行を消す。
// 受け口と同じロックをとる。消した月の一覧を返す。
function purgeRawLog_(ss, tz, cutoffMonth, archivedMonths, held) {
  var raw = ss.getSheetByName("生ログ");
  if (!raw) return [];
  var hold = {};
  held.forEach(function (m) { hold[m] = true; });
  var deletedMonths = {};
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var values = raw.getDataRange().getValues();
    var del = [];
    for (var i = 1; i < values.length; i++) {
      var t = values[i][0];
      if (!(t instanceof Date)) continue;
      var m = Utilities.formatDate(t, tz, "yyyy-MM");
      if (m < cutoffMonth && archivedMonths[m] && !hold[m]) {
        del.push(i + 1); // シートの行番号
        deletedMonths[m] = true;
      }
    }
    // 下から、続いている行をまとめて消す（上から消すと行番号がずれる）
    for (var j = del.length - 1; j >= 0;) {
      var end = del[j], start = end;
      while (j - 1 >= 0 && del[j - 1] === start - 1) { start--; j--; }
      raw.deleteRows(start, end - start + 1);
      j--;
    }
  } finally {
    lock.releaseLock();
  }
  return Object.keys(deletedMonths).sort();
}

// 「削除の確認」シートを読む（無ければ作る）。{ sheet, rows: {月: 行番号}, approved: {月: true} }
function readConfirm_(ss) {
  var sh = ss.getSheetByName(CONFIRM_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CONFIRM_SHEET);
    sh.getRange("A:A").setNumberFormat("@");
    sh.getRange(1, 1, 1, CONFIRM_HEADER.length).setValues([CONFIRM_HEADER]).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  var rows = {}, approved = {};
  sh.getDataRange().getValues().slice(1).forEach(function (r, i) {
    var m = r[0] instanceof Date ? Utilities.formatDate(r[0], ss.getSpreadsheetTimeZone(), "yyyy-MM") : String(r[0]);
    if (!m) return;
    rows[m] = i + 2;
    if (r[2] === true) approved[m] = true;
  });
  return { sheet: sh, rows: rows, approved: approved };
}

// 確認待ちの月を書き足し・件数を更新し、消した月の状態を「削除済み」にする。
function updateConfirm_(ss, confirm, held, deleted, suspiciousByMonth, tz) {
  var sh = confirm.sheet;
  var today = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd");
  held.forEach(function (m) {
    var row = confirm.rows[m];
    if (!row) {
      row = sh.getLastRow() + 1;
      sh.getRange(row, 1, 1, 2).setValues([[m, suspiciousByMonth[m]]]);
      sh.getRange(row, 3).insertCheckboxes();
      confirm.rows[m] = row;
    } else {
      sh.getRange(row, 2).setValue(suspiciousByMonth[m]);
    }
    sh.getRange(row, 4).setValue("削除待ち：生ログで疑わしい記録を確認し、✓を入れてください");
  });
  deleted.forEach(function (m) {
    var row = confirm.rows[m];
    if (row) sh.getRange(row, 4).setValue("削除済み（" + today + "）");
  });
}

// 削除待ち（確認待ち）の月の一覧。毎月のレポートで本人に知らせる。
function pendingConfirm_(ss) {
  var sh = ss.getSheetByName(CONFIRM_SHEET);
  if (!sh) return [];
  return sh.getDataRange().getValues().slice(1)
    .filter(function (r) { return r[0] !== "" && r[2] !== true && String(r[3]).indexOf("削除待ち") === 0; })
    .map(function (r) {
      var m = r[0] instanceof Date ? Utilities.formatDate(r[0], ss.getSpreadsheetTimeZone(), "yyyy-MM") : String(r[0]);
      return { month: m, suspicious: Number(r[1]) };
    });
}

// 前回の書式・メモ・固定を残さないように初期化する（clear() だけではメモ等が残る）。
function resetSheet_(sheet) {
  sheet.clear();
  sheet.clearNotes();
  sheet.clearConditionalFormatRules();
  sheet.getBandings().forEach(function (b) { b.remove(); });
  sheet.setFrozenRows(0);
  sheet.setFrozenColumns(0);
}

// 見た目だけを整える。値は変えない。
function formatAnalysis_(sheet, counts, gaps, width, gapCol, head, lastRow) {
  var C = {
    dark: "#263238", header: "#37474F", white: "#FFFFFF", muted: "#B0BEC5",
    text: "#263238", detail: "#607D8B", line: "#CFD8DC", periodLine: "#78909C",
    period: "#E3F2FD", primary: "#FFF8E1", primaryStrong: "#FFE082", primaryHead: "#FBC02D",
    warn: "#E65100", zebra: "#F7F9FA",
  };
  var SOLID = SpreadsheetApp.BorderStyle.SOLID;
  var first = head + 1;
  var n = counts.length;
  var maxCol = gapCol + 3;
  var primaryCol = 5 + THRESHOLDS_MIN.indexOf(PRIMARY_THRESHOLD_MIN);

  sheet.setHiddenGridlines(true);
  sheet.getRange(1, 1, lastRow, maxCol)
    .setFontSize(10).setFontColor(C.text).setVerticalAlignment("middle");

  // 1行目：更新情報の帯
  sheet.getRange(1, 1, 1, maxCol).setBackground(C.dark).setFontColor(C.white);
  sheet.getRange(1, 1, 1, 2).setFontWeight("bold");
  sheet.getRange(1, 2).setHorizontalAlignment("left");
  sheet.getRange(1, 3).setFontColor(C.muted);
  sheet.setRowHeight(1, 34);
  sheet.setRowHeight(2, 12);

  // 3行目：セクション名
  [1, gapCol].forEach(function (col) {
    sheet.getRange(3, col).setFontSize(12).setFontWeight("bold").setFontColor(C.dark);
  });
  sheet.setRowHeight(3, 30);

  // 4行目：表の見出し
  [sheet.getRange(head, 1, 1, width), sheet.getRange(head, gapCol, 1, 4)].forEach(function (r) {
    r.setBackground(C.header).setFontColor(C.white).setFontWeight("bold")
      .setHorizontalAlignment("center").setWrap(true);
  });
  sheet.getRange(head, primaryCol).setBackground(C.primaryHead).setFontColor(C.dark)
    .setNote("主な値（" + PRIMARY_THRESHOLD_MIN + " 分）。授業の長さから事前に固定したしきい値。");
  sheet.getRange(head, width)
    .setNote("しきい値 " + THRESHOLDS_MIN.join("/") + " 分で数え直したときの最小〜最大。\nオレンジ色は、しきい値によって回数が変わる行。");
  sheet.getRange(head, 4).setNote("記録された「開いた」回数そのもの（重複を含む）。");
  sheet.setRowHeight(head, 32);

  // 利用回数の本体
  if (n) {
    var bg = [], fc = [], fw = [], nf = [];
    counts.forEach(function (c) {
      var periodTotal = c.textId === ALL && c.referrer === ALL;
      var textTotal = c.textId !== ALL && c.referrer === ALL;
      var rb = [], rf = [], rw = [];
      for (var col = 1; col <= width; col++) {
        var b = periodTotal ? C.period : C.white;
        if (col === primaryCol) b = periodTotal ? C.primaryStrong : C.primary;
        var f = (periodTotal || textTotal) ? C.text : C.detail;
        if (col === 1 && !periodTotal) f = C.muted; // 期間は各ブロックの先頭行だけ目立たせる
        if (col === width && c.min !== c.max) f = C.warn;
        var w = (periodTotal || (textTotal && col === 2) || col === primaryCol) ? "bold" : "normal";
        rb.push(b); rf.push(f); rw.push(w);
      }
      bg.push(rb); fc.push(rf); fw.push(rw);
      nf.push([textTotal || periodTotal ? "@" : "\"　└ \"@"]); // referrer の内訳は字下げ表示
    });
    var body = sheet.getRange(first, 1, n, width);
    body.setBackgrounds(bg).setFontColors(fc).setFontWeights(fw);
    sheet.getRange(first, 3, n, 1).setNumberFormats(nf);
    sheet.getRange(first, 4, n, width - 4).setNumberFormat("0").setHorizontalAlignment("right");
    sheet.getRange(first, width, n, 1).setHorizontalAlignment("center");
    sheet.getRange(first, 1, n, 1).setHorizontalAlignment("left");
    body.setBorder(null, null, null, null, null, true, C.line, SOLID);
    sheet.getRange(head, 1, n + 1, width).setBorder(true, true, true, true, null, null, C.line, SOLID);
    counts.forEach(function (c, i) {
      if (i > 0 && c.textId === ALL && c.referrer === ALL) {
        sheet.getRange(first + i, 1, 1, width)
          .setBorder(true, null, null, null, null, null, C.periodLine, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
      }
    });
  }

  // 連続して開いた間隔の本体
  if (gaps.length) {
    var gbody = sheet.getRange(first, gapCol, gaps.length, 4);
    gbody.setBackgrounds(gaps.map(function (g, i) {
      var b = i % 2 ? C.zebra : C.white;
      return [b, b, b, b];
    }));
    sheet.getRange(first, gapCol, gaps.length, 1).setFontWeight("bold");
    sheet.getRange(first, gapCol + 1, gaps.length, 3)
      .setNumberFormat("0;-0;\"–\"").setHorizontalAlignment("center");
    gbody.setBorder(null, null, null, null, null, true, C.line, SOLID);
    sheet.getRange(head, gapCol, gaps.length + 1, 4).setBorder(true, true, true, true, null, null, C.line, SOLID);
  }

  // 列幅と固定
  var widths = [90, 180, 120, 84];
  THRESHOLDS_MIN.forEach(function () { widths.push(64); });
  widths.push(96, 24, 180, 80, 80, 80);
  widths.forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });
  sheet.setFrozenRows(head);
}


// ここから下はスプレッドシートに依存しない純粋な計算（tests/analysis.test.js で検証）。

// 1つの (device_id, text_id) の時刻列について、しきい値ごとに「カウントした記録」を返す。
function countedFlags(sortedTimes, thresholdMin) {
  var limit = thresholdMin * 60 * 1000;
  var flags = [];
  var lastCounted = null;
  sortedTimes.forEach(function (t) {
    var counted = lastCounted === null || t - lastCounted > limit;
    if (counted) lastCounted = t;
    flags.push(counted);
  });
  return flags;
}

function buildReport(events, thresholds) {
  // 端末×テキストでまとめて時系列に並べる。referrer は端末の途中で general→share に変わりうるので
  // まとめる単位には含めず、カウントした記録ごとに集計する。
  var groups = {};
  events.forEach(function (e) {
    var key = e.deviceId + "\u0000" + e.textId;
    (groups[key] = groups[key] || []).push(e);
  });

  var tally = {};
  function add(period, textId, referrer, field, idx) {
    var key = [period, textId, referrer].join("\u0000");
    var t = tally[key] = tally[key] || {
      period: period, textId: textId, referrer: referrer,
      opens: 0, byThreshold: thresholds.map(function () { return 0; }),
    };
    if (field === "open") t.opens++;
    else t.byThreshold[idx]++;
  }
  function addAll(e, field, idx) {
    [e.month, "全期間"].forEach(function (p) {
      add(p, e.textId, e.referrer, field, idx);
      add(p, e.textId, ALL, field, idx);
      add(p, ALL, ALL, field, idx);
    });
  }

  var gapByText = {};
  Object.keys(groups).forEach(function (key) {
    var list = groups[key].sort(function (a, b) { return a.time - b.time; });
    var times = list.map(function (e) { return e.time; });
    list.forEach(function (e) { addAll(e, "open"); });
    thresholds.forEach(function (m, idx) {
      countedFlags(times, m).forEach(function (counted, i) {
        if (counted) addAll(list[i], "count", idx);
      });
    });

    var textId = list[0].textId;
    var g = gapByText[textId] = gapByText[textId] || { textId: textId, under1: 0, from1to90: 0, over90: 0 };
    for (var i = 1; i < times.length; i++) {
      var gapMin = (times[i] - times[i - 1]) / 60000;
      if (gapMin < 1) g.under1++;
      else if (gapMin <= 90) g.from1to90++;
      else g.over90++;
    }
  });

  var counts = Object.keys(tally).map(function (k) {
    var t = tally[k];
    t.min = Math.min.apply(null, t.byThreshold);
    t.max = Math.max.apply(null, t.byThreshold);
    return t;
  });
  counts.sort(function (a, b) {
    return order_(a.period, b.period, true) || order_(a.textId, b.textId) || order_(a.referrer, b.referrer);
  });
  var gaps = Object.keys(gapByText).sort().map(function (k) { return gapByText[k]; });
  return { counts: counts, gaps: gaps };
}

// 「全期間」「（合計）」を先頭に、月は新しい順、それ以外は名前順。
function order_(a, b, newestFirst) {
  var top = { "全期間": 1, "（合計）": 1 };
  if (top[a] && !top[b]) return -1;
  if (top[b] && !top[a]) return 1;
  if (a === b) return 0;
  var asc = a < b ? -1 : 1;
  return newestFirst ? -asc : asc;
}

// 「yyyy-MM」から n か月前の「yyyy-MM」。これより前の月の生ログを消す。
// 例：2027-02 で 3 → 2026-11（2026-10 の生ログは、月末から3か月たった 2027-02 に消える）。
function purgeCutoff(currentMonth, n) {
  var y = Number(currentMonth.slice(0, 4)), m = Number(currentMonth.slice(5, 7)) - n;
  while (m < 1) { m += 12; y--; }
  return y + "-" + (m < 10 ? "0" : "") + m;
}

// 消す時期が来ていても、疑わしい記録があって本人の確認（✓）がない月は消さない。その月の一覧を返す。
function purgeHolds(suspiciousByMonth, approved, cutoffMonth, archivedMonths) {
  return Object.keys(suspiciousByMonth).filter(function (m) {
    return suspiciousByMonth[m] > 0 && m < cutoffMonth && archivedMonths[m] && !approved[m];
  }).sort();
}

// 月別集計に書き足す月：生ログの集計にある月と、生ログにある月（rawMonths）のうち、
// 終わっていて（今月より前）、まだ入っていない月。
function monthsToArchive(liveCounts, archivedMonths, currentMonth, rawMonths) {
  var seen = {};
  var add = function (m) { if (m !== "全期間" && m < currentMonth && !archivedMonths[m]) seen[m] = true; };
  liveCounts.forEach(function (c) { add(c.period); });
  (rawMonths || []).forEach(add);
  return Object.keys(seen).sort();
}

// 月別集計に書き足す行。数える記録がない月は、合計0回の行を1行だけ作る。
function archiveRows(liveCounts, months, nThresholds) {
  var out = [];
  months.forEach(function (m) {
    var rows = liveCounts.filter(function (c) { return c.period === m; });
    if (!rows.length) {
      var zeros = [];
      for (var i = 0; i < nThresholds; i++) zeros.push(0);
      rows = [{ period: m, textId: ALL, referrer: ALL, opens: 0, byThreshold: zeros }];
    }
    out = out.concat(rows);
  });
  return out;
}

// 月別集計の月はそちらの値を、それ以外の月は生ログからの値を使い、「全期間」は月の合計として作り直す。
// 1回の利用はちょうど1つの月に数えられるので、月を足せば全期間になる。
function mergeCounts(archivedRows, liveCounts, archivedMonths) {
  var monthRows = archivedRows.concat(liveCounts.filter(function (c) {
    return c.period !== "全期間" && !archivedMonths[c.period];
  }));
  var totals = {};
  monthRows.forEach(function (c) {
    var key = c.textId + "\u0000" + c.referrer;
    var t = totals[key] = totals[key] || {
      period: "全期間", textId: c.textId, referrer: c.referrer,
      opens: 0, byThreshold: c.byThreshold.map(function () { return 0; }),
    };
    t.opens += c.opens;
    c.byThreshold.forEach(function (v, i) { t.byThreshold[i] += v; });
  });
  var all = monthRows.map(function (c) {
    return { period: c.period, textId: c.textId, referrer: c.referrer, opens: c.opens, byThreshold: c.byThreshold.slice() };
  }).concat(Object.keys(totals).map(function (k) { return totals[k]; }));
  all.forEach(function (c) {
    c.min = Math.min.apply(null, c.byThreshold);
    c.max = Math.max.apply(null, c.byThreshold);
  });
  all.sort(function (a, b) {
    return order_(a.period, b.period, true) || order_(a.textId, b.textId) || order_(a.referrer, b.referrer);
  });
  return all;
}

// 毎月のレポート用：終わった月の、テキストごとの利用回数（referrer は合計）だけを返す。端末・時刻は含めない。
function monthlyReport(counts, currentMonth) {
  return counts
    .filter(function (c) { return c.period !== "全期間" && c.period < currentMonth && c.textId !== ALL && c.referrer === ALL; })
    .map(function (c) { return { month: c.period, textId: c.textId, opens: c.opens, byThreshold: c.byThreshold.slice() }; });
}

// 疑わしい記録の判定。events と同じ並びの true/false を返す（true＝疑わしい）。
// windowMin 分以内に、全体で maxAll 件を超える／1つの端末で maxPerDevice 件を超える記録が集まっていたら、
// その範囲の記録をすべて疑わしいとする。
function suspiciousFlags(events, windowMin, maxAll, maxPerDevice) {
  var flags = events.map(function () { return false; });
  var limit = windowMin * 60 * 1000;
  // idx は時刻順に並べた添字の列。しゃくとり法で windowMin 分以内に max を超える範囲を探す。
  function mark(idx, max) {
    var i = 0;
    for (var j = 0; j < idx.length; j++) {
      while (events[idx[j]].time - events[idx[i]].time > limit) i++;
      if (j - i + 1 > max) {
        for (var k = i; k <= j; k++) flags[idx[k]] = true;
      }
    }
  }
  var all = events.map(function (e, i) { return i; })
    .sort(function (a, b) { return events[a].time - events[b].time; });
  mark(all, maxAll);
  var byDevice = {};
  all.forEach(function (i) { (byDevice[events[i].deviceId] = byDevice[events[i].deviceId] || []).push(i); });
  Object.keys(byDevice).forEach(function (d) { mark(byDevice[d], maxPerDevice); });
  return flags;
}

// サイトの「おすすめのテキスト」用。主な値（90分）で数えた利用回数の多い順に text_id を返す。
// 回数そのものはサイトに出さない（順番だけ使う）。同じ回数なら text_id の順。
function rankTexts(events, thresholdMin) {
  var byKey = {};
  events.forEach(function (e) {
    var key = e.deviceId + "\t" + e.textId;
    (byKey[key] = byKey[key] || { textId: e.textId, times: [] }).times.push(e.time);
  });
  var tally = {};
  Object.keys(byKey).forEach(function (k) {
    var g = byKey[k];
    var n = countedFlags(g.times.sort(function (a, b) { return a - b; }), thresholdMin)
      .filter(function (c) { return c; }).length;
    tally[g.textId] = (tally[g.textId] || 0) + n;
  });
  return Object.keys(tally)
    .map(function (id) { return { textId: id, count: tally[id] }; })
    .sort(function (a, b) { return b.count - a.count || (a.textId < b.textId ? -1 : a.textId > b.textId ? 1 : 0); });
}
