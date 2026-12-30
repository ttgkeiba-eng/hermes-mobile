// Hermes Mobile / 銘柄チェックの画面（成長の条件・チャートの形・ローソク足）
//
// 読む表:
//   stock_sheet … VPS が毎日書く、銘柄ごとの判定と直近の日足（読み取りのみ。1銘柄1行）
//
// 判定は VPS が済ませている。ここは出すだけで、条件を決め直さない。
// 足すのは「いまの資金で100株買えるか」だけ（計算は ledger.js）。「買い」「上がる」とは書かない。

import { select } from "./session.js";
import { candleChart, tableView } from "./charts.js";
import { checkWord, sizeTrade } from "./ledger.js";
import { block, button, cautions, el, facts, fmtDay, isMissingTable, pct, pickState, plainPct, segmented, tone, yen } from "./desk.js";

/** 1銘柄の判定と日足。表がまだ無い・その銘柄が無いときは null。 */
export async function loadSheet(ticker) {
  try {
    const rows = await select(`stock_sheet?select=ticker,run_date,growth,summary,detail&ticker=eq.${encodeURIComponent(ticker)}&limit=1`);
    return rows[0] || null;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

const SPANS = [["60", "3か月"], ["120", "6か月"]];
const checkState = { span: "60" };

function searchForm(ticker) {
  const form = el("form", "sheet-search");
  const input = el("input");
  for (const [k, v] of Object.entries({ type: "text", maxlength: "4", autocapitalize: "characters", autocomplete: "off", spellcheck: "false", placeholder: "例：7203", "aria-label": "銘柄コード" })) input.setAttribute(k, v);
  input.value = ticker || "";
  const go = el("button", "primary", "調べる");
  go.type = "submit";
  const msg = el("p", "form-message down");
  form.append(input, go);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const code = input.value.normalize("NFKC").trim().toUpperCase();
    if (!/^[0-9][0-9A-Z]{3}$/.test(code)) { msg.textContent = "銘柄コードは4文字で入れてください。"; return; }
    msg.textContent = "";
    input.blur();
    location.hash = `#/check/${code}`;
  });
  const box = el("div", "form");
  box.append(form, msg);
  return box;
}

const ago = (n) => (Number.isFinite(n) ? `${n}日前` : "—");

/** いまの言葉と、次に何を見るか。 */
function wordCard(sheet, plan, redraw) {
  const { summary, detail } = sheet;
  const word = checkWord(summary, plan);
  const card = el("article", `hero money word-${word.key}`);
  card.append(el("span", "hero-label", [detail.chart.flow && `流れ：${detail.chart.flow}`, detail.chart.form].filter(Boolean).join(" ・ ") || "チャート"));
  card.append(el("h2", "stage-title", word.label));
  if (word.key === "none") card.append(el("p", "stage-text", `${detail.chart.why || "データが足りません"}。`));
  if (word.reason) card.append(el("p", "stage-text", word.reason));
  if (word.key === "skip" && plan?.blocked && plan.lotAmount) {
    card.append(facts([["100株の代金", yen(plan.lotAmount)], ["損切りの案", `${yen(Math.ceil(summary.stop))}（−${plainPct(detail.chart.stop_width, 1)}）`],
      ["100株の損切りの損失", `−${yen(plan.lotLoss)}`, "down"], ["使える損失の枠", yen(plan.cap)]]));
  }
  if (word.key === "ready") {
    card.append(el("p", "stage-text", "買うと決めたときの、株数と損切りの目安です。"));
    card.append(facts([["終値", yen(summary.close)], ["損切りの案", `${yen(Math.ceil(summary.stop))}（−${plainPct(detail.chart.stop_width, 1)}）`],
      ["買える株数の上限", `${plan.shares}株 ${yen(plan.amount)}`], ["損切りになったら", `−${yen(plan.loss)}`, "down"]]));
  }
  if (word.key === "wait" && detail.wait) {
    const list = el("ul", "todo");
    if (detail.wait.dip) list.append(el("li", null, `${yen(detail.wait.dip)}あたりまで下げて止まり、上げて終わったら「${detail.wait.dip_form}」`));
    list.append(el("li", null, `終値で${yen(detail.wait.break)}を超え、売買代金も増えたら「高値の更新」`));
    card.append(el("p", "stage-text", "形になる目安の値段です。"), list);
  }
  if (summary.state && summary.state !== "skip") card.append(segmented([["split", "2銘柄に分ける"], ["single", "1銘柄だけ"]], pickState.mode, (mode) => { pickState.mode = mode; redraw(); }, "資金の分け方"));
  return card;
}

function chartBlock(sheet) {
  const { chart, bars } = sheet.detail;
  const sec = block("チャート", `${fmtDay(sheet.run_date)} の終値まで`);
  const holder = el("div", "sector-holder");
  const levels = ["above", "below"].filter((k) => chart[k]).map((k) => ({ value: chart[k], name: "節目", kind: "level" }));
  if (chart.stop) levels.push({ value: Math.ceil(chart.stop), name: "損切", kind: "stop" });
  const draw = () => {
    holder.textContent = "";
    const rows = bars.slice(-Number(checkState.span)).map(([date, open, high, low, close, va, ma]) => ({ label: fmtDay(date), head: date.replaceAll("-", "/"), open, high, low, close, va, ma }));
    holder.append(segmented(SPANS, checkState.span, (k) => { checkState.span = k; draw(); }, "期間"));
    const figure = candleChart(rows, levels, { ariaLabel: `${sheet.ticker} のローソク足。終値 ${rows.at(-1)?.close} 円` });
    if (figure) holder.append(figure);
    const key = el("p", "note candle-key");
    key.append(el("i", "key-up"), "上げた日", el("i", "key-down"), "下げた日", el("i", "key-ma"), "25日の平均");
    holder.append(key, tableView("日足を表で見る", ["日付", "始値", "高値", "安値", "終値", "売買代金"],
      rows.slice().reverse().map((b) => [b.label, ...[b.open, b.high, b.low, b.close].map((v) => v.toLocaleString("ja-JP")), `${Math.round(b.va).toLocaleString("ja-JP")}百万`])));
  };
  draw();
  sec.append(holder);
  if (chart.flow) {
    const c = el("div", "card compact");
    c.append(facts([
      ["上の節目", chart.above ? `${yen(chart.above)}（${ago(chart.above_age)}）` : "見えている範囲に無い"],
      ...(chart.above && chart.room !== null ? [["上の節目までの近さ", `損切り幅の ${chart.room.toFixed(1)}倍`]] : []),
      ["下の節目", chart.below ? `${yen(chart.below)}（${ago(chart.below_age)}）` : "見えている範囲に無い"],
      ["損切りの案", `${yen(Math.ceil(chart.stop))}（−${plainPct(chart.stop_width, 1)}）`],
      ["52週の高値から", pct(chart.from_high52), tone(chart.from_high52)],
      ["売買代金の勢い", chart.pace ? `真ん中の銘柄の ${chart.pace.toFixed(1)}倍` : "—"],
    ]));
    c.append(el("p", "note", "節目は、前後10日でいちばん高い・安い値段と52週の高値です。勢いは、直近5日の売買代金がその前の60日より増えた割合を、その日の全銘柄と比べています。"));
    sec.append(c);
  }
  return sec;
}

function growthBlock(sheet) {
  const g = sheet.detail.grow;
  const met = g.checks.filter((x) => x.ok).length;
  const sec = block("成長の条件", g.checks.length ? `${met} / ${g.checks.length}` : null);
  const card = el("div", "card compact");
  if (!g.checks.length) {
    card.append(el("p", "note", `判定できません（${g.why || "決算のデータが足りない"}）。`));
    sec.append(card);
    return sec;
  }
  card.append(el("strong", null, g.ok ? g.type : `${g.type === "赤字の成長" ? "赤字の会社" : "黒字の会社"}。条件に ${g.checks.length - met} つ届いていません`));
  const list = el("ul", "sheet-checks");
  for (const x of g.checks) {
    const line = el("li", x.ok ? "ok" : "ng");
    line.append(el("span", "mark-ox", x.ok ? "○" : "×"), el("span", "label", x.label), el("span", "mono", x.value), el("span", "need", `条件 ${x.need}`));
    line.setAttribute("aria-label", `${x.label} ${x.value} 条件 ${x.need} ${x.ok ? "満たす" : "満たさない"}`);
    list.append(line);
  }
  card.append(list, el("p", "note", `${g.period ? `${g.period}までの決算。` : ""}売上と利益は、その3か月だけの値を前の年の同じ時期と比べています。`));
  sec.append(card);
  return sec;
}

/** 銘柄チェック。sheet が undefined ならコードを入れる欄だけ、null なら「データが無い」を出す。 */
export function renderCheck(root, desk, sheet, row, ticker, sectorName) {
  root.textContent = "";
  root.append(searchForm(ticker));
  if (!ticker) {
    root.append(el("p", "note", "気になる銘柄のコードを入れると、成長の条件・チャートの形・損切りの案・買える株数を1つの画面で見られます。調べられるのは、Hermes がその日に採点した銘柄です。"));
    return;
  }
  if (!sheet) {
    root.append(el("p", "alert", `${ticker} のデータがありません。Hermes が採点している銘柄だけを調べられます。`));
    return;
  }
  const { summary, detail } = sheet;
  const head = el("div", "plan-head");
  head.append(el("span", "ticker", ticker), el("h2", null, summary.name || "銘柄"));
  const line = el("p", "note", [`終値 ${yen(summary.close)}（${pct(summary.chg1)}）`, sectorName(summary.sector) || "業種不明", row ? `Hermes ${row.rank}位` : null].filter(Boolean).join(" ・ "));
  head.append(line);
  root.append(head);
  if (desk.contextDate && sheet.run_date < desk.contextDate) {
    root.append(el("p", "alert", `${fmtDay(sheet.run_date)} の判定です。いまは採点の対象から外れたか、その日の値段が付いていないため、新しくなっていません。`));
  }

  const plan = desk.ready && summary.stop && summary.close > 0
    ? sizeTrade({ price: summary.close, stop: Math.ceil(summary.stop), ledger: desk.ledger, budget: desk.budget, mode: pickState.mode }) : null;
  root.append(wordCard(sheet, plan, () => renderCheck(root, desk, sheet, row, ticker, sectorName)));

  const notes = [...detail.notes, ...(desk.ready ? cautions({ ticker }, desk.stocks[ticker] || {}, desk).map((x) => `${x}。`) : [])];
  if (notes.length) {
    const sec = block("気をつけること");
    const list = el("ul", "todo");
    for (const x of notes) list.append(el("li", null, x));
    sec.append(list);
    root.append(sec);
  }
  root.append(chartBlock(sheet), growthBlock(sheet));

  const links = el("div", "pair");
  links.append(button("注文の準備へ", "primary", () => { location.hash = `#/plan/${encodeURIComponent(ticker)}`; }), button("点数の内訳", "ghost", () => { location.hash = `#/s/${encodeURIComponent(ticker)}`; }));
  root.append(links, el("p", "disclaimer", "形も成長の条件も、そのあと上がると確かめられたものではありません。でたらめに動く株価でも、5日に1日ほどは形が出ます。買わずに見送る理由と、損切りの場所を先に決めるために使います。"));
}
