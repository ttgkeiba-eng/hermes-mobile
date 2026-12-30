// node tools/ledger_test.mjs
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS as S, buildLedger, checkWord, decodeCsv, growthPicks, readTradeCsv, riskBudget, sellLine, sizeTrade, stageWorsened, stopPrice } from "../ledger.js";
let n = 0;
const test = (name, fn) => { fn(); n += 1; console.log("PASS ", name); };
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);
const csv = `取引履歴\r\n約定日,受渡日,銘柄コード,銘柄名,取引区分,数量,約定単価,手数料\r\n2026/12/01,2026/12/03,1234,"見本, 工業",現物買,100,"1,000",0\r\n2026/12/08,2026/12/10,1234,見本工業,現物売,100,"1,100",0\r\n2026/12/09,,1234,見本工業,信用新規買,100,900,0\r\n2026/12/10,,1234,見本工業,配当金,,,\r\n2026/12/11,,456A,見本化学,現物買,100,abc,0`;
test("CSV: 読めた行と、理由つきの飛ばした行", () => {
  const r = readTradeCsv(csv);
  assert.equal(r.error, null);
  assert.equal(r.trades.length, 2);
  assert.equal(r.trades[0].price, 1000);
  assert.equal(r.trades[0].name, "見本, 工業");
  assert.deepEqual(r.skipped.map((s) => s.line), [5, 6, 7]);
});
test("CSV: 見出しが無い・列が足りないときは止まる", () => {
  assert.match(readTradeCsv("a,b\n1,2").error, /見出し/);
  assert.match(readTradeCsv("約定日,銘柄コード,銘柄名,数量\n").error, /売買・約定単価/);
});
test("CSV: Shift_JIS", () => {
  assert.equal(decodeCsv(new Uint8Array([0x96, 0xf1, 0x92, 0xe8, 0x93, 0xfa])), "約定日");
});
test("CSV: 同じ内容の約定が2本あっても、別の鍵になる", () => {
  const line = "2026/12/01,1234,買,100,500\n";
  const r = readTradeCsv(`約定日,銘柄コード,売買,株数,単価\n${line}${line}`);
  assert.equal(new Set(r.trades.map((t) => t.dedupe_key)).size, 2);
});
const t = (trade_date, ticker, side, qty, price, fee = 0) => ({ trade_date, ticker, side, qty, price, fee, name: ticker });
test("移動平均・現金・確定損益", () => {
  const l = buildLedger([t("2026-12-01", "1111", "buy", 100, 500), t("2026-12-02", "1111", "buy", 100, 600), t("2026-12-03", "1111", "sell", 100, 650)], S, { 1111: { close: 700 } });
  near(l.cash, 160000 - 110000 + 65000);
  near(l.closed[0].pnl, 10000);
  near(l.positions[0].avg, 550);
  near(l.equity, 115000 + 70000);
});
test("買いの記録が無い売りは、成績にも現金にも入れず知らせる", () => {
  const l = buildLedger([t("2026-12-03", "1111", "sell", 100, 650)], S);
  assert.equal(l.closed.length, 0); near(l.cash, 160000); assert.equal(l.problems.length, 1);
});
test("一時停止の線（−20% ちょうどで止まる）", () => {
  const l = buildLedger([t("2026-12-01", "1", "buy", 100, 1000), t("2026-12-02", "1", "sell", 100, 680)], S);
  near(l.equity, 128000); assert.equal(l.paused, true);
});
const size = (price, mode, trades = [], plans = {}) => {
  const l = buildLedger(trades, S, { 9: { close: 500 } });
  return sizeTrade({ price, stop: stopPrice(price, 8), ledger: l, budget: riskBudget(l, S, plans), mode });
};
test("16万円・8%：2分割は800円まで、1銘柄なら1600円まで", () => {
  assert.equal(size(800, "split").shares, 100); near(size(800, "split").loss, 6400);
  assert.equal(size(801, "split").shares, 100); // 切り上げで損失 6,400 円ちょうど
  assert.equal(size(815, "split").shares, 0);
  assert.equal(size(1600, "single").shares, 100); near(size(1600, "single").loss, 12800);
  assert.equal(size(1601, "single").shares, 0);
});
test("保有があると、残りの枠と現金で決まる", () => {
  const held = [t("2026-12-01", "9", "buy", 200, 500)];
  assert.equal(size(700, "single", held).shares, 0);
  assert.equal(size(500, "single", held).shares, 100);
});
test("損切りが買値以上なら出さない", () => {
  const l = buildLedger([], S);
  assert.ok(sizeTrade({ price: 500, stop: 500, ledger: l, budget: riskBudget(l, S) }).blocked);
});
const closes = { 1306: { "2026-12-01": 100, "2026-12-02": 110, "2026-12-03": 120 }, 1111: { "2026-11-30": 999, "2026-12-01": 500, "2026-12-02": 700, "2026-12-03": 640 } };
test("1306 との比較：同じ日・同じ金額。買い増しと一部の売りも分ける", () => {
  const l = buildLedger([t("2026-12-01", "1111", "buy", 100, 500), t("2026-12-02", "1111", "buy", 100, 550), t("2026-12-03", "1111", "sell", 100, 640)], S, { 1111: { close: 640 } }, { closes });
  near(l.closed[0].benchPnl, (500 + 500) / 2 * 120 - 52500);
  near(l.positions[0].benchPnl, 60000 - 52500);
  near(l.versus.diff, l.versus.mine - 15000); assert.equal(l.versus.n, 2);
});
test("1306 の終値が無い日の取引は比べず、数を出す", () => {
  const l = buildLedger([t("2026-11-01", "1111", "buy", 100, 500), t("2026-12-03", "1111", "sell", 100, 640)], S, {}, { closes });
  assert.equal(l.closed[0].benchPnl, null); assert.equal(l.versus.missing, 1); near(l.versus.mine, 0);
});
test("途中の最高・最安は、買った日から売った日までの終値だけ", () => {
  const l = buildLedger([t("2026-12-01", "1111", "buy", 100, 560), t("2026-12-02", "1111", "sell", 100, 650)], S, {}, { closes });
  near(l.closed[0].best, 700 / 560 - 1); near(l.closed[0].worst, 500 / 560 - 1);
});
const line = (plans, trail = 10) => { const l = buildLedger([t("2026-12-01", "1111", "buy", 100, 500)], S, {}, { closes }); return sellLine(l.positions[0], { ...S, trail_pct: trail }, plans); };
test("売る線は上げる案だけを出す", () => {
  assert.deepEqual(line({}), { now: 460, next: 630 });
  assert.deepEqual(line({ 1111: { stop_price: 640 } }), { now: 640, next: null });
  assert.deepEqual(line({}, 40), { now: 460, next: null });
});
test("前に持っていた時の古い登録は使わない（日本時間の日付で見る）", () => {
  assert.equal(line({ 1111: { stop_price: 300, updated_at: "2026-11-30T14:59:00Z" } }).now, 460);
  assert.equal(line({ 1111: { stop_price: 470, updated_at: "2026-11-30T15:00:00Z" } }).now, 470);
});
test("線が買値より上なら、損失の枠を使わない（次の銘柄を買える）", () => {
  const l = buildLedger([t("2026-12-01", "1111", "buy", 100, 500)], S, {}, { closes });
  near(riskBudget(l, S, { 1111: { stop_price: 630 } }).used, 0); near(riskBudget(l, S).used, 4000);
});
test("損小利大：勝率4割でも、勝ちが負けの2倍ならプラス", () => {
  const pairs = [600, 600, 450, 450, 450].flatMap((sell, i) => [t(`2026-12-0${i + 1}`, `111${i}`, "buy", 100, 500), { ...t(`2026-12-0${i + 1}`, `111${i}`, "sell", 100, sell), exit_reason: ["trail", "early", "stop", "late", null][i] }]);
  const s = buildLedger(pairs, S).stats;
  near(s.payoff, 2); near(s.needRate, 1 / 3); near(s.total, 5000);
  assert.equal(s.kept.n, 2); near(s.kept.total, 5000); assert.equal(s.broke.n, 2); near(s.broke.total, 5000); assert.equal(s.unlabeled, 1);
});
test("入出金は損益に数えず、税金と配当は数える", () => {
  const l = buildLedger([], S, {}, { cashMoves: [{ kind: "transfer", amount: 40000 }, { kind: "tax", amount: -2000 }, { kind: "dividend", amount: 500 }] });
  near(l.cash, 198500); near(l.change, -1500); near(l.capital, 200000);
});
const H = (...stages) => stages.map((stage, i) => ({ date: `2026-12-0${i + 1}`, stage }));
test("地合い：持っている間に悪くなった日だけを知らせ、確認後と、戻った後は出さない", () => {
  assert.deepEqual(stageWorsened(H(0, 0, 1), "2026-12-01"), { date: "2026-12-03", from: 0, to: 1 });
  assert.deepEqual(stageWorsened(H(0, 0, 1), "2026-12-03"), { date: "2026-12-03", from: 0, to: 1 }); // 買った日の夜に悪くなった
  assert.equal(stageWorsened(H(0, 1, 1), "2026-12-03"), null); // 悪い段階と知って買った
  assert.equal(stageWorsened(H(0, 0, 1), "2026-12-01", "2026-12-03"), null);
  assert.deepEqual(stageWorsened(H(0, 1, 2), "2026-12-01", "2026-12-02"), { date: "2026-12-03", from: 1, to: 2 });
  assert.equal(stageWorsened(H(0, 1, 0), "2026-12-01"), null);
  assert.equal(stageWorsened(H(2, 1, null), "2026-12-01"), null);
});
test("伸びていない日数は、最後に高値を付けた終値から数える", () => {
  const l = buildLedger([t("2026-12-01", "1111", "buy", 100, 500)], S, {}, { closes });
  assert.equal(l.positions[0].idle, 1);
});
test("1306 が分割しても、比べる相手の損益が変わらない", () => {
  const trades = [t("2026-12-01", "1111", "buy", 100, 500)];
  const run = (b) => buildLedger(trades, S, { 1111: { close: 550 } }, { closes: { 1306: b } }).versus.bench;
  near(run({ "2026-12-01": 4000, "2026-12-02": 4040, "2026-12-03": 4200 }), 2500);
  near(run({ "2026-12-01": 4000, "2026-12-02": 404, "2026-12-03": 420 }), 2500);
  near(run({ "2026-12-01": 400, "2026-12-02": 4040, "2026-12-03": 4200 }), 2500);
});
test("相場の写しから外れた株は、届いている一番新しい終値で数える", () => {
  const trades = [t("2026-12-01", "1111", "buy", 100, 500)];
  const c = { 1111: { "2026-12-02": 480, "2026-12-01": 510 } };
  const p = buildLedger(trades, S, {}, { closes: c }).positions[0];
  near(p.pnl, -2000); assert.equal(p.closeDay, "2026-12-02");
  assert.equal(buildLedger(trades, S, { 1111: { close: 490 } }, { closes: c }).positions[0].closeDay, null);
  assert.equal(buildLedger(trades, S).positions[0].close, null);
});
test("銘柄チェックの言葉：形・流れ・買えるかの順に決まる", () => {
  const can = { shares: 100, blocked: null };
  const cannot = { shares: 0, blocked: "100株でも、損失の枠を超えます。" };
  const word = (state, plan) => checkWord({ state }, plan).key;
  assert.deepEqual([word("ready", can), word("wait", can), word("skip", can), word(null, can)], ["ready", "wait", "skip", "none"]);
  assert.deepEqual([word("ready", cannot), word("wait", cannot)], ["skip", "skip"]);
  assert.match(checkWord({ state: "ready" }, cannot).reason, /損失の枠/);
  assert.match(checkWord({ state: "skip" }, can).reason, /下降/);
  assert.equal(word("ready", null), "ready"); // 口座の準備前でも、形は出す
});
test("成長の候補：買えるものだけ、形がそろった銘柄を先に、その中は売買代金の多い順", () => {
  const row = (ticker, state, turnover, ok = true) => ({ ticker, summary: { state, turnover, ok } });
  const rows = [row("A", "wait", 900), row("B", "ready", 100), row("C", "ready", 500), row("D", "skip", 999), row("E", "ready", 999, false), row("F", null, 50)];
  const { fit, over } = growthPicks(rows, (s) => (s.ok ? { shares: 100 } : { shares: 0, blocked: "x" }));
  assert.deepEqual(fit.map((x) => x.row.ticker), ["C", "B", "A", "F"]);
  assert.deepEqual(over.map((x) => x.row.ticker), ["D", "E"]);
});
test("損切りの決め方は、買いの記録から売りの成績まで持ち越す（売り切ったら忘れる）", () => {
  const l = buildLedger([{ ...t("2026-12-01", "1", "buy", 100, 500), stop_kind: "chart" }, t("2026-12-03", "1", "sell", 100, 550),
    t("2026-12-04", "1", "buy", 100, 500), t("2026-12-05", "1", "sell", 100, 480)], S);
  assert.deepEqual(l.closed.map((c) => c.stopKind), ["chart", null]);
});
console.log(`${n} 件 すべて PASS`);
