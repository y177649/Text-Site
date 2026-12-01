// node tests/analysis.test.cjs で実行する。gas/Analysis.gs の純粋な計算部分を検証する。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ctx = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, "../gas/Analysis.gs"), "utf8"), ctx);
const { countedFlags, buildReport, rankTexts, excludedDeviceIds_, suspiciousFlags } = ctx;

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 9, 1, 1, 0);

function ev(min, deviceId, textId, referrer, month) {
  return { time: T0 + min * MIN, deviceId, textId, referrer: referrer || "share", month: month || "2026-10" };
}

function find(report, period, textId, referrer) {
  return report.counts.find((c) => c.period === period && c.textId === textId && c.referrer === referrer);
}

// しきい値は「最後にカウントした時刻」から測る（直前の記録からではない）。
// 0, 60, 100 分：90 分なら 0 と 100 をカウント（60 は 0 から 90 分以内、100 は 0 から 100 分）。
assert.deepEqual([...countedFlags([0, 60, 100].map((m) => m * MIN), 90)], [true, false, true]);
// ちょうど 90 分は「90 分以内」なので同一利用。
assert.deepEqual([...countedFlags([0, 90].map((m) => m * MIN), 90)], [true, false]);
// 直前からなら 40 分ずつでも、最後にカウントした時刻からは 120 分あいている。
assert.deepEqual([...countedFlags([0, 40, 80, 120].map((m) => m * MIN), 90)], [true, false, false, true]);
assert.deepEqual([...countedFlags([], 90)], []);

// 授業の想定：1コマ目で 10 分に開き、押し間違いで 10.5 分にもう一度、2コマ目の 115 分に開く。
const events = [
  ev(10, "pc-a", "lego-gacha"),
  ev(10.5, "pc-a", "lego-gacha"),
  ev(115, "pc-a", "lego-gacha"),
  ev(12, "pc-b", "lego-gacha"),            // 別の PC は別に数える
  ev(20, "pc-a", "3dp-keycap-toy", "general"),
];
const thresholds = [2, 30, 60, 90, 120, 180];
const report = buildReport(events, thresholds);

const gacha = find(report, "全期間", "lego-gacha", "share");
assert.equal(gacha.opens, 4);
// 2/30/60/90分:2+1（10.5分は2分以内で同一）, 120/180分:1+1
assert.deepEqual([...gacha.byThreshold], [3, 3, 3, 3, 2, 2]);
assert.equal(gacha.min, 2);
assert.equal(gacha.max, 3);

const total = find(report, "全期間", "（合計）", "（合計）");
assert.equal(total.opens, 5);
assert.deepEqual([...total.byThreshold], [4, 4, 4, 4, 3, 3]);
assert.ok(find(report, "2026-10", "3dp-keycap-toy", "general"));

// referrer が途中で general → share に変わっても、同じ端末・同じテキストとして判定する。
const mixed = buildReport([ev(0, "pc-c", "lego-kaidan-car", "general"), ev(5, "pc-c", "lego-kaidan-car", "share")], [90]);
assert.deepEqual([...find(mixed, "全期間", "lego-kaidan-car", "general").byThreshold], [1]);
assert.equal(find(mixed, "全期間", "lego-kaidan-car", "share").byThreshold[0], 0);
assert.equal(find(mixed, "全期間", "lego-kaidan-car", "share").opens, 1);

// 開いた間隔の内訳（同じ端末・同じテキストの連続する2回）
const gachaGaps = report.gaps.find((g) => g.textId === "lego-gacha");
assert.deepEqual({ ...gachaGaps }, { textId: "lego-gacha", under1: 1, from1to90: 0, over90: 1 });

// 並び順：全期間が先頭、合計行が各期間の先頭
assert.equal(report.counts[0].period, "全期間");
assert.equal(report.counts[0].textId, "（合計）");

// 生ログが空でも落ちない
assert.deepEqual([...buildReport([], thresholds).counts], []);

console.log("ok");

// おすすめ用の順位：90分で数えた利用回数の多い順。同じ端末の90分以内の再アクセスは1回。
{
  const evs = [
    ev(0, "d1", "b"), ev(10, "d1", "b"), ev(200, "d1", "b"), // b: d1 で2回
    ev(0, "d2", "b"),                                       // b: d2 で1回 → 合計3回
    ev(0, "d1", "a"), ev(5, "d2", "a"),                      // a: 2回
    ev(0, "d3", "c"), ev(0, "d4", "c"),                      // c: 2回（a と同数 → text_id 順）
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(rankTexts(evs, 90))).map((r) => r.textId), ["b", "a", "c"]);
  assert.deepEqual(JSON.parse(JSON.stringify(rankTexts([], 90))), []);
}

// 除外端末：見出しが device_id の列を読む（列の位置は問わない）。大文字小文字・前後の空白はそろえる。
{
  const sheetOf = (values) => ({ getSheetByName: () => ({ getDataRange: () => ({ getValues: () => values }) }) });
  const ids = excludedDeviceIds_(sheetOf([
    ["デバイス名", "device_id", "メモ"],
    ["PC", " ABC-1 ", ""],
    ["", "", "空行"],
  ]));
  assert.deepEqual(Object.keys(ids), ["abc-1"]);
  // device_id の列がなければ何も除外しない。
  assert.deepEqual(Object.keys(excludedDeviceIds_(sheetOf([["id"], ["abc-1"]]))), []);
}

// 疑わしい記録：10分以内に全体で上限を超える／1端末で上限を超える記録は、その範囲をすべて疑わしいとする。
{
  const flags = (evs, all, dev) => [...suspiciousFlags(evs, 10, all, dev)];
  // 上限ちょうどまでは普通の記録（全体3件まで・1端末2件まで）
  assert.deepEqual(flags([ev(0, "a", "x"), ev(1, "b", "x"), ev(2, "c", "x")], 3, 2), [false, false, false]);
  // 全体で上限を超えると、その10分の記録はすべて疑わしい。10分より後の記録は普通。
  assert.deepEqual(
    flags([ev(0, "a", "x"), ev(1, "b", "x"), ev(2, "c", "x"), ev(3, "d", "x"), ev(30, "e", "x")], 3, 9),
    [true, true, true, true, false],
  );
  // 1端末で上限を超えると、その端末の記録だけが疑わしい。並びは入力のまま返す。
  assert.deepEqual(
    flags([ev(2, "a", "x"), ev(0, "a", "y"), ev(1, "b", "x"), ev(1, "a", "x")], 99, 2),
    [true, true, false, true],
  );
  // ちょうど10分あいていれば同じ範囲（10分以内）、それを超えれば別の範囲
  assert.deepEqual(flags([ev(0, "a", "x"), ev(10, "b", "x")], 1, 9), [true, true]);
  assert.deepEqual(flags([ev(0, "a", "x"), ev(10.5, "b", "x")], 1, 9), [false, false]);
  assert.deepEqual(flags([], 1, 1), []);
}
