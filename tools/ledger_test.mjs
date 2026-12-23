// node tools/ledger_test.mjs
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS as S, buildLedger, decodeCsv, readTradeCsv, riskBudget, sizeTrade, stopPrice } from "../ledger.js";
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
console.log(`${n} 件 すべて PASS`);
