// Hermes Mobile / 売買の画面（口座・候補・相場・注文の準備）
//
// 読む表:
//   daily_context    … VPS が毎日書く、相場・業種・銘柄ごとの終値など（読み取りのみ）
//   daily_closes     … VPS が毎日書く、銘柄ごとの終値（1306 を含む。読み取りのみ）
//   stock_sheet      … VPS が毎日書く、成長とチャートの判定（読み取りのみ。1銘柄の画面は check.js）
//   account_settings / account_trades / account_plans / account_cash … 本人だけが読み書きできる口座の記録
//
// 計算は ledger.js。ここは取得と描画だけ。どの画面も「買い」とは言い切らない。
// 口座の数字は端末と本人の表の間だけを通り、note 記事や VPS の出力には入らない。

import { rest, select } from "./session.js";
import { barList, divergingBars, tableView } from "./charts.js";
import {
  BENCH, DEFAULT_SETTINGS, EXIT_REASONS, HIGH_SIGMA, LOT, STOP_KINDS, buildLedger, checkWord, decodeCsv, growthPicks, jstDay, planFor, readTradeCsv, riskBudget, sellLine, sizeTrade, stageWorsened, stopPrice, withKeys,
} from "./ledger.js";

export const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};
export const yen = (v) => (Number.isFinite(v) ? `${Math.round(v).toLocaleString("ja-JP")}円` : "—");
const signedYen = (v) => (Number.isFinite(v) ? `${v > 0 ? "+" : v < 0 ? "−" : "±"}${Math.abs(Math.round(v)).toLocaleString("ja-JP")}円` : "—");
export const pct = (v, digits = 1) => (Number.isFinite(v) ? `${v > 0 ? "+" : v < 0 ? "−" : "±"}${Math.abs(v * 100).toFixed(digits)}%` : "—");
export const plainPct = (v, digits = 0) => (Number.isFinite(v) ? `${(v * 100).toFixed(digits)}%` : "—");
export const tone = (v) => (v > 0 ? "up" : v < 0 ? "down" : "flat");
export const fmtDay = (iso) => (iso ? iso.slice(5).replace("-", "/") : "—");
const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export function block(title, note) {
  const node = el("section", "block");
  const head = el("div", "block-head");
  head.append(el("h2", null, title));
  if (note) head.append(el("span", "block-note", note));
  node.append(head);
  return node;
}
export function button(text, className, onClick) {
  const b = el("button", className, text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}
export function segmented(options, current, onPick, label) {
  const box = el("div", "segmented");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", label);
  for (const [key, text] of options) {
    const b = button(text, key === current ? "seg on" : "seg", () => onPick(key));
    b.setAttribute("aria-pressed", String(key === current));
    box.append(b);
  }
  return box;
}
export function facts(rows) {
  const list = el("dl", "facts");
  for (const [label, value, kind] of rows) {
    const line = el("div", "fact");
    line.append(el("dt", null, label), el("dd", kind ? `mono ${kind}` : "mono", value));
    list.append(line);
  }
  return list;
}
function field(label, attrs) {
  const wrap = el("label", "field");
  wrap.append(el("span", null, label));
  const input = attrs.options ? el("select", "filter-select") : el("input");
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "options") for (const [value, text] of v) input.append(new Option(text, value));
    else if (k !== "value") input.setAttribute(k, v);
  }
  if (attrs.value !== undefined && attrs.value !== null) input.value = attrs.value;
  wrap.append(input);
  return { wrap, input };
}

// ── 取得 ────────────────────────────────────────────────────────────────────

export const isMissingTable = (error) => /HTTP 404/.test(String(error?.message));

const PAGE = 1000; // PostgREST の1回の上限
/** 売買した銘柄と 1306 の終値。最初の約定日から後を、上限で切れないように順に取る。 */
async function loadCloses(trades) {
  const closes = {};
  if (!trades.length) return closes;
  const tickers = [...new Set([BENCH, ...trades.map((t) => t.ticker)])];
  for (let i = 0; i < tickers.length; i += 50) {
    const base = `daily_closes?select=ticker,run_date,close&ticker=in.(${tickers.slice(i, i + 50).join(",")})&run_date=gte.${trades[0].trade_date}&order=run_date.asc,ticker.asc&limit=${PAGE}`;
    for (let offset = 0; ; offset += PAGE) {
      const rows = await select(`${base}&offset=${offset}`);
      for (const x of rows) (closes[x.ticker] ||= {})[x.run_date] = Number(x.close);
      if (rows.length < PAGE) break;
    }
  }
  return closes;
}

/** 最初の約定日から後の、地合いの段階の並び。 */
async function loadStages(trades) {
  if (!trades.length) return [];
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await select(`daily_context?select=run_date,stage:payload->regime->stage&run_date=gte.${addDays(trades[0].trade_date, -14)}&order=run_date.asc&limit=${PAGE}&offset=${offset}`);
    rows.push(...page.map((x) => ({ date: x.run_date, stage: x.stage })));
    if (page.length < PAGE) return rows;
  }
}

/** 相場と口座をまとめて取る。表がまだ無い（準備前）ときは、その旨を持って返す。 */
export async function loadDesk() {
  const [context, growth, account] = await Promise.all([
    select("daily_context?select=run_date,payload&order=run_date.desc&limit=1")
      .then((rows) => rows[0] || null)
      .catch((error) => { if (isMissingTable(error)) return null; throw error; }),
    // 成長の条件を満たした銘柄の一覧（日足は入れない。軽い）。表がまだ無ければ null
    select("stock_sheet?select=ticker,run_date,summary&growth=eq.profit&order=run_date.desc,ticker.asc&limit=1000")
      .catch((error) => { if (isMissingTable(error)) return null; throw error; }),
    Promise.all([
      select("account_settings?select=*&limit=1"),
      // PostgREST の既定の上限（1000行）で静かに切れないよう、上限に当たったら止める
      select("account_trades?select=*&order=trade_date.asc,id.asc&limit=1000"),
      select("account_plans?select=*"),
      select("account_cash?select=*&order=move_date.asc,id.asc&limit=1000"),
    ]).catch((error) => { if (isMissingTable(error)) return null; throw error; }),
  ]);
  const payload = context?.payload || {};
  const [settingsRows, trades, plans, cashMoves] = account || [[], [], [], []];
  if (trades.length >= 1000 || cashMoves.length >= 1000) throw new Error("記録が1000件に達しました。読み方を分ける改修が必要です。");
  const settings = { ...DEFAULT_SETTINGS, ...(settingsRows[0] || {}) };
  for (const key of Object.keys(DEFAULT_SETTINGS)) settings[key] = Number(settings[key]);
  const planMap = Object.fromEntries(plans.map((p) => [p.ticker, p]));
  const missing = (empty) => (error) => { if (isMissingTable(error)) return empty; throw error; };
  const [closes, stages] = await Promise.all([loadCloses(trades).catch(missing({})), loadStages(trades).catch(missing([]))]);
  const extra = { closes, cashMoves };
  const ledger = buildLedger(trades, settings, payload.stocks || {}, extra);
  return {
    ready: account !== null, hasSettings: settingsRows.length > 0,
    contextDate: context?.run_date || null, context: payload, stocks: payload.stocks || {},
    // 母集団から外れた銘柄の行は古い日付のまま残るので、一番新しい日の分だけを使う
    growth: growth && growth.filter((x) => x.run_date === growth[0].run_date),
    settings, trades, extra, stages, plans: planMap, ledger, budget: riskBudget(ledger, settings, planMap),
  };
}

const upsert = (table, conflict, rows, mode = "merge") => rest(`${table}?on_conflict=${conflict}`, {
  method: "POST",
  headers: { prefer: `resolution=${mode === "merge" ? "merge" : "ignore"}-duplicates,return=minimal` },
  body: JSON.stringify(rows),
});
const saveTrades = (trades, source) => upsert("account_trades", "owner,dedupe_key",
  trades.map(({ trade_date, ticker, name, side, qty, price, fee, dedupe_key, exit_reason, stop_kind }) => ({ trade_date, ticker, name, side, qty, price, fee: fee || 0, dedupe_key, exit_reason: exit_reason || null, ...(stop_kind ? { stop_kind } : {}), source })), "ignore");

function notReady(root) {
  const box = el("div", "error-box");
  box.append(el("p", null, "口座の表がまだ用意されていません。データベースの準備が終わると使えます。"));
  root.append(box);
}
function dateHead(root, desk, text) {
  const head = el("div", "section-head");
  head.append(el("span", "run-date", desk.contextDate ? `${fmtDay(desk.contextDate)} の終値` : "相場のデータがまだありません"));
  if (text) head.append(el("span", "run-count", text));
  root.append(head);
}

/** 失敗をその場に出し、押した間はボタンを止める。 */
async function act(b, message, work) {
  b.disabled = true;
  message.textContent = "";
  try {
    await work();
  } catch (error) {
    message.className = "form-message down";
    message.textContent = error.message;
  } finally {
    b.disabled = false;
  }
}

// ── 口座 ────────────────────────────────────────────────────────────────────

const accountState = { panel: null, preset: null };

export function renderAccount(root, desk, reload) {
  root.textContent = "";
  if (!desk.ready) return notReady(root);
  const { ledger, settings, budget } = desk;
  dateHead(root, desk, "税引き前");
  const redraw = () => renderAccount(root, desk, reload);

  const hero = el("article", "hero money");
  hero.append(el("span", "hero-label", "資産の合計"));
  hero.append(el("div", "money-total mono", yen(ledger.equity)));
  const change = el("p", `money-change mono ${tone(ledger.change)}`, `${signedYen(ledger.change)}（${pct(ledger.changeRate)}）`);
  hero.append(change);
  hero.append(facts([["株", yen(ledger.value)], ["現金", yen(ledger.cash)], ["元手", yen(ledger.capital)]]));
  root.append(hero);

  if (ledger.paused) root.append(el("p", "alert", `資金が −${settings.pause_pct}% の線まで減りました。新しく買わずに振り返る決まりです。`));
  for (const p of ledger.problems) root.append(el("p", "alert", p));

  // 損失の枠
  const risk = block("損失の枠", `資金の ${settings.risk_limit_pct}%`);
  const card = el("div", "card compact");
  const share = budget.limit ? budget.used / budget.limit : 0;
  const track = el("div", "meter");
  track.setAttribute("role", "img");
  track.setAttribute("aria-label", `損失の枠を ${plainPct(share)} 使っています`);
  const fill = el("i", share > 1 ? "over" : "");
  fill.style.width = `${Math.min(100, share * 100)}%`;
  track.append(fill);
  card.append(track, facts([["全部損切りになったら", `−${yen(budget.used)}`], ["あと使える枠", yen(budget.left)]]));
  if (share > 1) card.append(el("p", "form-message down", "いまの保有だけで枠を超えています。"));
  risk.append(card);
  root.append(risk);

  // 保有
  const hold = block("持っている株", `${ledger.positions.length} 銘柄`);
  if (!ledger.positions.length) hold.append(el("p", "empty", "いまは持っていません。"));
  for (const p of ledger.positions) hold.append(positionCard(p, desk, reload));
  if (ledger.positions.length) {
    const through = desk.context.news_through;
    hold.append(el("p", "note", `${through ? `会社の開示は ${fmtDay(through)} の夕方までに取れた分です。` : "会社の開示の記録が届いていません。"}知らせが無くても、開示が無かったとは限りません。売買の前に、松井証券などで確かめてください。`));
    const outside = ledger.positions.filter((p) => !desk.stocks[p.ticker]).map((p) => p.ticker);
    if (outside.length) hold.append(el("p", "note", `${outside.join("・")} は、いまHermesが見ている銘柄に入っていないため、新しい開示が届きません。`));
  }
  root.append(hold);

  // 記録
  const record = block("取引を記録する");
  const buttons = el("div", "pair");
  const toggle = (name) => () => { accountState.panel = accountState.panel === name ? null : name; accountState.preset = null; redraw(); };
  buttons.append(button("CSVを読み込む", "ghost", toggle("csv")), button("1件ずつ入れる", "ghost", toggle("manual")), button("松井証券と合わせる", "ghost", toggle("match")));
  record.append(buttons);
  if (accountState.panel === "csv") record.append(csvPanel(desk, reload));
  if (accountState.panel === "manual") {
    record.append(manualPanel(desk, reload, accountState.preset || {}));
    if (accountState.preset) setTimeout(() => record.scrollIntoView({ block: "start" }));
  }
  if (accountState.panel === "match") record.append(matchPanel(desk, reload));
  root.append(record);

  root.append(versusBlock(ledger), resultBlock(ledger, settings, reload), settingsPanel(desk, reload));
  return undefined;
}

/** 同じ日に同じ金額で 1306 を買っていたら、との比較。 */
function versusBlock(ledger) {
  const v = ledger.versus;
  const box = block("1306（TOPIX連動）を買っていたら", v.n ? `${v.n} 回の買い` : null);
  if (!v.n) {
    box.append(el("p", "empty", "比べられる取引がまだありません。"));
    return box;
  }
  const c = el("div", "card compact");
  c.append(facts([
    ["自分の売買", signedYen(v.mine), tone(v.mine)], ["同じ日に同じ金額で1306", signedYen(v.bench), tone(v.bench)],
    ["差", signedYen(v.diff), tone(v.diff)],
  ]));
  c.append(el("p", "note", `持っている株の含み損益も入れています。税引き前で、1306の分配金は入れていません。${v.missing ? `終値が無くて比べられない取引が ${v.missing} 件あります。` : ""}`));
  box.append(c);
  return box;
}

function resultBlock(ledger, settings, reload) {
  const stats = ledger.stats;
  const result = block("終わった取引の成績", stats ? `${stats.n} 回` : null);
  if (!stats) {
    result.append(el("p", "empty", "売りまで終わった取引がたまると、ここに成績が出ます。"));
    return result;
  }
  const c = el("div", "card compact");
  c.append(el("span", "hero-label", "勝ちの大きさ ÷ 負けの大きさ"));
  c.append(el("div", "money-total mono", stats.payoff === null ? "—" : `${stats.payoff.toFixed(2)}倍`));
  c.append(el("p", "note", stats.payoff === null ? "勝ちと負けが1回ずつ以上たまると出ます。"
    : `この大きさなら、勝率 ${plainPct(stats.needRate)} で差し引きゼロです。いまの勝率は ${plainPct(stats.winRate)}。`));
  c.append(facts([
    ["確定した損益", signedYen(stats.total), tone(stats.total)],
    ["1回あたりの平均", signedYen(stats.expectancy), tone(stats.expectancy)],
    ["勝率", `${plainPct(stats.winRate)}（${stats.wins} / ${stats.n}）`],
    ["勝ちの平均", signedYen(stats.avgWin ?? NaN), "up"],
    ["負けの平均", signedYen(stats.avgLoss ?? NaN), "down"],
  ]));
  // 乱数の株価（1日2.5%の値動き）に今の売り方を当てた目安。決まりを変えたら当てはまらない
  if (settings.stop_pct === 8 && settings.trail_pct === 10) c.append(el("p", "note", "比べる目安：でたらめに買っても、いまの売り方なら勝率は約33%、勝ちの大きさは負けの約2倍になります。それより良いかと、上の1306との差の両方を見てください。"));
  if (stats.n < 30) c.append(el("p", "note", `まだ ${stats.n} 回です。30回ほどたまるまでは、偶然の影響が大きい数字です。`));
  result.append(c);

  const rule = el("div", "card compact");
  rule.append(el("strong", null, "決めた通りに売れたか"));
  const text = (g) => (g ? `${g.n}回・平均 ${signedYen(g.mean)}` : "0回");
  rule.append(facts([["決めた通りの売り", text(stats.kept), stats.kept ? tone(stats.kept.mean) : ""], ["決めていない売り", text(stats.broke), stats.broke ? tone(stats.broke.mean) : ""]]));
  if (stats.unlabeled) rule.append(el("p", "form-message", `売った理由を選んでいない取引が ${stats.unlabeled} 件あります。`));
  for (const x of ledger.closed.filter((y) => !EXIT_REASONS[y.exitReason])) {
    const f = field(`${fmtDay(x.date)} ${x.ticker} ${x.name || ""} ${signedYen(x.pnl)}`, { options: exitOptions(), value: "" });
    const msg = el("p", "form-message");
    f.input.addEventListener("change", async () => {
      if (!f.input.value) return;
      await act(f.input, msg, async () => {
        await rest(`account_trades?dedupe_key=eq.${encodeURIComponent(x.key)}`, { method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ exit_reason: f.input.value }) });
        await reload();
      });
    });
    rule.append(f.wrap, msg);
  }
  result.append(rule);
  result.append(tableView("取引を1件ずつ見る", ["売った日", "銘柄", "損益", "途中の最高", "途中の最安", "1306なら", "損切りの決め方"],
    ledger.closed.slice().reverse().map((x) => [fmtDay(x.date), `${x.ticker} ${x.name || ""}`, `${signedYen(x.pnl)}（${pct(x.rate)}）`, pct(x.best ?? NaN), pct(x.worst ?? NaN), signedYen(x.benchPnl ?? NaN), STOP_KINDS[x.stopKind] || "—"])));
  return result;
}
const exitOptions = () => [["", "売った理由を選ぶ"], ...Object.entries(EXIT_REASONS).map(([k, v]) => [k, v.label])];

const CASH_KINDS = [["", "差の理由を選ぶ"], ["tax", "税金"], ["dividend", "配当"], ["transfer", "入金・出金"], ["other", "そのほか"]];
/** 松井証券の画面の数字と比べる。合わないものだけを出す。 */
function matchPanel(desk, reload) {
  const box = el("div", "card compact form");
  box.append(el("p", "note", "松井証券の画面に出ている数字を入れると、アプリの記録と比べます。現金は、持っている株を除いた分です。"));
  const cashF = field("現金（円）", { type: "number", inputmode: "numeric", step: "any" });
  const shares = desk.ledger.positions.map((p) => [p, field(`${p.ticker} ${p.name || ""} の株数`, { type: "number", inputmode: "numeric", min: "0" })]);
  const out = el("div", "form");
  const check = button("比べる", "primary", () => {
    out.textContent = "";
    if (cashF.input.value === "" || shares.some(([, f]) => f.input.value === "")) { out.append(el("p", "form-message down", "全部の欄に数字を入れてください。")); return; }
    const off = shares.filter(([p, f]) => Number(f.input.value) !== p.qty);
    for (const [p, f] of off) out.append(el("p", "alert", `${p.ticker}：アプリ ${p.qty}株、松井証券 ${f.input.value}株。記録していない約定がないか、取引履歴を確かめてください。`));
    const diff = Math.round(Number(cashF.input.value) - desk.ledger.cash);
    if (!diff) out.append(el("p", "form-message up", off.length ? "現金は合っています。" : "すべて合っています。"));
    else {
      out.append(el("p", "alert", `現金が ${signedYen(diff)} ずれています（アプリ ${yen(desk.ledger.cash)}）。`));
      if (off.length) return;
      const kind = field("差の理由", { options: CASH_KINDS, value: "" });
      const msg = el("p", "form-message");
      const save = button("この差を記録する", "ghost", () => act(save, msg, async () => {
        if (!kind.input.value) throw new Error("差の理由を選んでください。");
        await rest("account_cash", { method: "POST", headers: { prefer: "return=minimal" }, body: JSON.stringify([{ move_date: today(), kind: kind.input.value, amount: diff }]) });
        accountState.panel = null;
        await reload();
      }));
      out.append(el("p", "note", "記録していない約定が無いことを、先に確かめてください。特定口座の税金は、利益が出た売りのあとに引かれることがあります。"), kind.wrap, msg, save);
    }
  });
  box.append(cashF.wrap, ...shares.map(([, f]) => f.wrap), check, out);
  return box;
}

const IDLE_DAYS = 15; // これだけ高値を更新しなければ「伸びていない」と知らせる（売る合図ではない）
const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86400000);

/** 地合いの段階が悪くなったときの選択。どれも勧めない。 */
function stageNotice(p, worse, desk, savePlan, reload) {
  const box = el("div", "raise");
  box.append(el("p", null, `${fmtDay(worse.date)} に、地合いの段階が ${worse.from} → ${worse.to} になりました。どうするかを選んでください。`));
  box.append(el("p", "note", desk.context.regime?.note || "過去の検証では、段階2の日に買った株の方が、その後15日の平均は段階0の日より高めでした（回数は少なめ）。悪くなったら売る方が良い、とは確かめられていません。"));
  const msg = el("p", "form-message");
  const ack = (values, after) => async (event) => act(event.currentTarget, msg, async () => { await savePlan({ stage_ack: desk.contextDate, ...values }); after?.(); await reload(); });
  const near = stopPrice(p.close ?? p.avg, desk.settings.trail_pct / 2);
  const row = el("div", "pair");
  row.append(button("そのまま持つ", "ghost", ack({})));
  if (p.close !== null && near > sellLine(p, desk.settings, desk.plans).now) row.append(button(`線を ${yen(near)} に近づけた`, "ghost", ack({ stop_price: near })));
  row.append(button("売った", "ghost", () => { accountState.panel = "manual"; accountState.preset = { ticker: p.ticker, qty: p.qty, side: "sell", exit: "regime" }; reload(); }));
  box.append(row, el("p", "note", "線を近づけるときも売るときも、先に松井証券の注文を直してください。"), msg);
  return box;
}

const ORDER_WARN_DAYS = 25; // 返済予約の期限は最長で翌月の同じ日
function positionCard(p, desk, reload) {
  const plan = planFor(p, desk.plans) || {};
  const { now: stop, next } = sellLine(p, desk.settings, desk.plans);
  const card = el("article", "card compact position");
  const head = el("div", "position-head");
  const label = el("a", "position-name");
  label.href = `#/s/${encodeURIComponent(p.ticker)}`;
  label.append(el("span", "ticker", p.ticker), el("strong", null, p.name || ""));
  const pnl = el("div", `position-pnl mono ${tone(p.pnl)}`);
  pnl.append(el("strong", null, p.pnl === null ? "—" : signedYen(p.pnl)), el("span", null, p.rate === null ? "終値なし" : pct(p.rate)));
  head.append(label, pnl);
  card.append(head);

  if (p.close !== null) {
    if (p.close <= stop) card.append(el("p", "alert", `終値が売る線（${yen(stop)}）以下です。松井証券の注文と約定を確かめてください。`));
    else card.append(el("p", "distance", `売る線まで あと ${plainPct((p.close - stop) / p.close, 1)}`));
  } else card.append(el("p", "note", "終値のデータが無いため、買値で数えています。"));
  if (p.closeDay && p.closeDay < desk.contextDate) card.append(el("p", "note", `${fmtDay(p.closeDay)} の終値で数えています。その後の終値が届いていません。`));
  const savePlan = (values) => upsert("account_plans", "owner,ticker", [{ ticker: p.ticker, stop_price: stop, stage_ack: plan.stage_ack || null, reason: plan.reason || null, ...values }]);
  if (next && p.close > next) {
    const raise = el("div", "raise");
    raise.append(el("p", null, `売る線を ${yen(stop)} → ${yen(next)} に上げられます。`));
    raise.append(el("p", "note", `一番高い終値 ${yen(p.peak)} から −${desk.settings.trail_pct}%。${next > p.avg ? "買値より上なので、この値で売れれば利益が残ります。" : "負けたときの損が小さくなります。"}`));
    const msg = el("p", "form-message");
    const done = button("松井証券の注文を直した", "ghost", () => act(done, msg, async () => { await savePlan({ stop_price: next }); await reload(); }));
    raise.append(msg, done);
    card.append(raise);
  }
  const worse = stageWorsened(desk.stages, p.since, plan.stage_ack);
  if (worse) card.append(stageNotice(p, worse, desk, savePlan, reload));
  for (const n of ((desk.stocks[p.ticker] || desk.context.others?.[p.ticker])?.news || []).filter((x) => x.date >= p.since)) {
    card.append(el("p", "alert", n.kind === "split"
      ? `${fmtDay(n.date)} ${n.label}。アプリの株数・買値・売る線は自動では直りません。松井証券の数字に合わせて直すまで、この銘柄の表示は当てになりません。`
      : `${fmtDay(n.date)}の開示「${n.label}」。${plan.reason ? `買った理由「${plan.reason}」` : "買った理由"}がいまも成り立つか、確かめてください。`));
  }
  if (p.idle >= IDLE_DAYS) card.append(el("p", "note", `${p.idle}取引日、一番高い終値を更新していません。このまま持つか、ほかの候補に入れ替えるかを考える目安です。`));
  if (addDays(plan.updated_at ? jstDay(plan.updated_at) : p.since, ORDER_WARN_DAYS) <= today()) card.append(el("p", "alert", "松井証券の返済予約の期限が近いかもしれません。切れると損切りが働かないので、期限を確かめてください。"));
  const earnings = desk.stocks[p.ticker]?.earnings;
  if (earnings) card.append(el("p", "note", `決算：${earnings}`));
  card.append(facts([
    ["株数", `${p.qty}株`], ["買値の平均", yen(p.avg)], ["終値", p.close === null ? "—" : yen(p.close)],
    [plan.stop_price ? "売る線" : "売る線（標準の損切り）", yen(stop)], ["途中の最高／最安", `${pct(p.best ?? NaN)}／${pct(p.worst ?? NaN)}`], ["持っている日数", `${daysBetween(p.since, today())}日`],
  ]));
  if (plan.reason) card.append(el("p", "reason", `買った理由：${plan.reason}`));

  const edit = el("details", "edit");
  edit.append(el("summary", null, "売る線・理由を書き換える"));
  const stopF = field("売る線（円）", { type: "number", inputmode: "decimal", min: "1", step: "any", value: stop });
  const whyF = field("買った理由", { type: "text", maxlength: "200", value: plan.reason || "" });
  const msg = el("p", "form-message");
  const save = button("保存する", "primary", () => act(save, msg, async () => {
    const value = Number(stopF.input.value);
    if (!(value > 0)) throw new Error("売る線を数字で入れてください。");
    await savePlan({ stop_price: value, reason: whyF.input.value.trim() || null });
    await reload();
  }));
  edit.append(stopF.wrap, whyF.wrap, el("p", "note", "ここを変えても、松井証券の注文は変わりません。"), msg, save);
  card.append(edit);
  return card;
}

function csvPanel(desk, reload) {
  const box = el("div", "card compact form");
  box.append(el("p", "note", "松井証券のサイトの「資産状況 → 取引履歴」で「CSV出力」を押したファイルを選びます。読めた内容を確かめてから記録します。"));
  const fileF = field("取引履歴の CSV", { type: "file", accept: ".csv,text/csv" });
  const out = el("div", "csv-result");
  box.append(fileF.wrap, out);
  fileF.input.addEventListener("change", async () => {
    out.textContent = "";
    const file = fileF.input.files?.[0];
    if (!file) return;
    const result = readTradeCsv(decodeCsv(await file.arrayBuffer()));
    if (result.error) { out.append(el("p", "alert", result.error)); return; }
    const known = new Set(desk.trades.map((t) => t.dedupe_key));
    const fresh = result.trades.filter((t) => !known.has(t.dedupe_key));
    out.append(el("p", "csv-summary", `新しい取引 ${fresh.length}件 ／ 記録済み ${result.trades.length - fresh.length}件 ／ 読まなかった行 ${result.skipped.length}件`));
    if (fresh.length) {
      const list = tableView("新しい取引", ["約定日", "銘柄", "売買", "株数", "単価"], fresh.map((t) => [fmtDay(t.trade_date), `${t.ticker} ${t.name}`, t.side === "buy" ? "買い" : "売り", `${t.qty}`, t.price.toLocaleString()]));
      list.open = true;
      out.append(list);
    }
    if (result.skipped.length) {
      const list = tableView("読まなかった行", ["行", "理由", "内容"], result.skipped.map((s) => [`${s.line}`, s.reason, s.text]));
      list.open = true;
      out.append(list);
    }
    const preview = buildLedger([...desk.trades, ...fresh], desk.settings, desk.stocks, desk.extra);
    for (const p of preview.problems) out.append(el("p", "alert", p));
    if (!fresh.length) return;
    const msg = el("p", "form-message");
    const save = button(`${fresh.length}件を記録する`, "primary", () => act(save, msg, async () => {
      await saveTrades(fresh, "csv");
      accountState.panel = null;
      await reload();
    }));
    out.append(msg, save);
  });
  return box;
}

function manualPanel(desk, reload, preset = {}) {
  const box = el("div", "card compact form");
  const f = {
    date: field("約定日", { type: "date", value: today() }),
    side: field("売買", { options: [["buy", "買い"], ["sell", "売り"]], value: preset.side || "buy" }),
    ticker: field("銘柄コード", { type: "text", maxlength: "4", autocapitalize: "characters", autocomplete: "off", value: preset.ticker || "" }),
    qty: field("株数", { type: "number", inputmode: "numeric", min: "1", value: preset.qty || LOT }),
    price: field("約定した値段（円）", { type: "number", inputmode: "decimal", min: "0", step: "any", value: preset.price || "" }),
  };
  const exitF = field("売った理由", { options: exitOptions(), value: preset.exit || "" });
  const showExit = () => { exitF.wrap.hidden = f.side.input.value !== "sell"; };
  f.side.input.addEventListener("change", showExit);
  showExit();
  const grid = el("div", "form-grid");
  grid.append(f.date.wrap, f.side.wrap, f.ticker.wrap, f.qty.wrap, f.price.wrap);
  const msg = el("p", "form-message");
  const save = button("記録する", "primary", () => act(save, msg, async () => {
    const ticker = f.ticker.input.value.normalize("NFKC").trim().toUpperCase();
    const qty = Number(f.qty.input.value);
    const price = Number(f.price.input.value);
    if (!f.date.input.value) throw new Error("約定日を入れてください。");
    if (!/^[0-9][0-9A-Z]{3}$/.test(ticker)) throw new Error("銘柄コードは4文字で入れてください。");
    if (!Number.isInteger(qty) || qty <= 0 || !(price > 0)) throw new Error("株数と値段を数字で入れてください。");
    const side = f.side.input.value;
    if (side === "sell" && (desk.ledger.positions.find((p) => p.ticker === ticker)?.qty || 0) < qty) throw new Error("持っている株数より多い売りです。");
    if (side === "sell" && !exitF.input.value) throw new Error("売った理由を選んでください。");
    const trade = { trade_date: f.date.input.value, ticker, name: desk.stocks[ticker]?.name || "", side, qty, price, fee: 0, exit_reason: side === "sell" ? exitF.input.value : null, stop_kind: side === "buy" ? preset.stopKind : null };
    // 同じ内容が既にあるときは次の番号になる（CSV を後で読んでも二重にならない鍵）
    const same = desk.trades.filter((t) => t.trade_date === trade.trade_date && t.ticker === ticker && t.side === side && Number(t.qty) === qty && Number(t.price) === price);
    await saveTrades([withKeys([...same, trade]).at(-1)], "manual");
    if (side === "buy" && preset.stop) {
      await upsert("account_plans", "owner,ticker", [{ ticker, stop_price: preset.stop, stage_ack: null, reason: preset.reason || null }]);
    }
    accountState.panel = null;
    accountState.preset = null;
    if (preset.ticker) location.hash = "#/account";
    await reload();
  }));
  box.append(grid, exitF.wrap, msg, save);
  return box;
}

function settingsPanel(desk, reload) {
  const box = el("details", "card compact edit");
  box.open = !desk.hasSettings;
  box.append(el("summary", null, "資金と損失の決まり"));
  const s = desk.settings;
  const f = {
    base_capital: field("始めたときの資金（円）", { type: "number", inputmode: "numeric", min: "1", value: s.base_capital }),
    risk_limit_pct: field("損失の枠（資金の %）", { type: "number", inputmode: "decimal", min: "0.1", max: "100", step: "any", value: s.risk_limit_pct }),
    stop_pct: field("1銘柄の損切り幅（%）", { type: "number", inputmode: "decimal", min: "0.1", max: "99", step: "any", value: s.stop_pct }),
    trail_pct: field("売る線の幅（一番高い終値から −%）", { type: "number", inputmode: "decimal", min: "0.1", max: "99", step: "any", value: s.trail_pct }),
    pause_pct: field("新しく買わない線（資金の −%）", { type: "number", inputmode: "decimal", min: "0.1", max: "99", step: "any", value: s.pause_pct }),
  };
  for (const x of Object.values(f)) box.append(x.wrap);
  const msg = el("p", "form-message");
  const save = button("保存する", "ghost", () => act(save, msg, async () => {
    const row = Object.fromEntries(Object.entries(f).map(([k, x]) => [k, Number(x.input.value)]));
    if (!Object.values(row).every((v) => v > 0) || row.stop_pct >= 100 || row.trail_pct >= 100 || row.pause_pct >= 100) throw new Error("0より大きい数字を入れてください（%は100未満）。");
    await upsert("account_settings", "owner", [row]);
    await reload();
  }));
  box.append(msg, save);
  return box;
}

// ── 候補 ────────────────────────────────────────────────────────────────────

const PICK_TOP = 30; // Hermes の上位いくつから探すか
const PICK_SHOW = 10; // 1日に見る候補は10銘柄まで
export const pickState = { mode: "split", style: "value" };

export function cautions(row, stock, desk) {
  const out = [];
  if (desk.ledger.positions.some((p) => p.ticker === row.ticker)) out.push("保有中");
  else if (stock.sector && desk.ledger.positions.some((p) => p.sector === stock.sector)) out.push("保有と同じ業種");
  if (stock.earnings) out.push(`決算 ${stock.earnings}`);
  if (stock.sigma20 > HIGH_SIGMA) out.push("値動きが大きい");
  return out;
}

export function renderPicks(root, desk, overview, sectorName) {
  root.textContent = "";
  const growth = pickState.style === "growth";
  dateHead(root, desk, growth ? "業績が伸びている銘柄から" : `Hermes の上位 ${PICK_TOP} から`);
  const pick = (key) => (value) => { pickState[key] = value; renderPicks(root, desk, overview, sectorName); };
  root.append(segmented([["value", "割安"], ["growth", "成長"]], pickState.style, pick("style"), "探し方"));
  root.append(segmented([["split", "2銘柄に分ける"], ["single", "1銘柄だけ"]], pickState.mode, pick("mode"), "資金の分け方"));
  if (growth) return growthList(root, desk, sectorName);

  const fit = [];
  const over = [];
  let missing = 0;
  for (const row of overview.rows.slice(0, PICK_TOP)) {
    const stock = desk.stocks[row.ticker];
    if (!(stock?.close > 0)) { missing += 1; continue; }
    const plan = sizeTrade({ price: stock.close, stop: stopPrice(stock.close, desk.settings.stop_pct), ledger: desk.ledger, budget: desk.budget, mode: pickState.mode });
    (plan.shares ? fit : over).push({ row, stock, plan });
  }
  const sec = block("いまの資金で買える候補", `${Math.min(fit.length, PICK_SHOW)} 銘柄`);
  if (!fit.length) {
    sec.append(el("p", "empty", desk.ledger.paused
      ? "一時停止の線まで減っているため、候補を出していません。"
      : `現金 ${yen(desk.ledger.cash)}・損失の枠の残り ${yen(desk.budget.left)} で、100株買える銘柄がありません。`));
  }
  for (const { row, stock, plan } of fit.slice(0, PICK_SHOW)) {
    const card = el("a", "card compact pick");
    card.href = `#/plan/${encodeURIComponent(row.ticker)}`;
    const head = el("div", "position-head");
    const label = el("div", "position-name");
    label.append(el("span", "ticker", `${row.rank}位 ${row.ticker}`), el("strong", null, row.name || ""));
    const price = el("div", "position-pnl mono");
    price.append(el("strong", null, yen(stock.close)), el("span", tone(stock.chg1), pct(stock.chg1)));
    head.append(label, price);
    card.append(head);
    const line = el("p", "pick-line mono");
    line.append(el("span", null, `${plan.shares}株 ${yen(plan.amount)}`), el("span", "down", `損切りで −${yen(plan.loss)}`));
    card.append(line);
    const chips = el("div", "chips");
    chips.append(el("span", "chip", sectorName(row.sector || stock.sector) || "業種不明"));
    for (const c of cautions(row, stock, desk)) chips.append(el("span", "chip warn", c));
    card.append(chips);
    sec.append(card);
  }
  root.append(sec);
  if (over.length) {
    root.append(tableView(`いまは買えない上位の銘柄（${over.length}）`, ["順位", "銘柄", "終値", "理由"],
      over.map(({ row, stock, plan }) => [`${row.rank}`, `${row.ticker} ${row.name || ""}`, yen(stock.close), plan.blocked])));
  }
  if (missing) root.append(el("p", "note", `終値のデータが無い ${missing} 銘柄は出していません。`));
  root.append(el("p", "disclaimer", "Hermes の順位は、調べる銘柄を絞るためのものです。上がる銘柄を当てる力は、まだ確かめられていません。上位10の平均の成績は、1〜2銘柄の売買には当てはまりません。"));
  return undefined;
}

const NOTE_CHIPS = { spike: "直近に急騰", ceiling: "すぐ上に節目", small_base: "前の年の利益が小さい", slowing: "伸びが鈍化", cyclical: "市況の影響" };
/** 成長の候補。形がそろった銘柄を先に、その中は売買代金の多い順。 */
function growthList(root, desk, sectorName) {
  if (!desk.growth) {
    root.append(el("p", "empty", "成長の一覧は、まだ用意されていません。データベースの準備と、夜の更新が終わると出ます。"));
    return undefined;
  }
  const { fit, over } = growthPicks(desk.growth, (s) => (s.close > 0
    ? sizeTrade({ price: s.close, stop: Math.ceil(s.stop || stopPrice(s.close, desk.settings.stop_pct)), ledger: desk.ledger, budget: desk.budget, mode: pickState.mode }) : null));
  const day = desk.growth[0]?.run_date;
  if (day && day !== desk.contextDate) root.append(el("p", "alert", `${fmtDay(day)} の判定です。新しい判定がまだ届いていません。`));
  const sec = block("いまの資金で買える成長の銘柄", `${Math.min(fit.length, PICK_SHOW)} / ${desk.growth.length} 銘柄`);
  if (!fit.length) sec.append(el("p", "empty", desk.ledger.paused ? "一時停止の線まで減っているため、候補を出していません。" : "条件を満たした銘柄のうち、いまの資金で100株買えて、流れが下降でないものはありません。"));
  for (const { row, plan } of fit.slice(0, PICK_SHOW)) {
    const s = row.summary;
    const word = checkWord(s, plan);
    const card = el("a", "card compact pick");
    card.href = `#/check/${encodeURIComponent(row.ticker)}`;
    const head = el("div", "position-head");
    const label = el("div", "position-name");
    label.append(el("span", "ticker", row.ticker), el("strong", null, s.name || ""));
    const price = el("div", "position-pnl mono");
    price.append(el("strong", null, yen(s.close)), el("span", tone(s.chg1), pct(s.chg1)));
    head.append(label, price);
    const line = el("p", "pick-line mono");
    line.append(el("span", null, `${plan.shares}株 ${yen(plan.amount)}`), el("span", "down", `損切りで −${yen(plan.loss)}`));
    const chips = el("div", "chips");
    chips.append(el("span", word.key === "ready" ? "chip gold" : "chip", word.key === "ready" ? s.form : word.label), el("span", "chip", `売上 ${pct(s.sales, 0)}`), el("span", "chip", `営業利益 ${pct(s.op, 0)}`), el("span", "chip", sectorName(s.sector) || "業種不明"));
    for (const c of [...s.notes.map((k) => NOTE_CHIPS[k]).filter(Boolean), ...cautions({ ticker: row.ticker }, desk.stocks[row.ticker] || {}, desk)]) chips.append(el("span", "chip warn", c));
    card.append(head, line, chips);
    sec.append(card);
  }
  root.append(sec);
  if (over.length) {
    root.append(tableView(`いまは出していない成長の銘柄（${over.length}）`, ["銘柄", "終値", "理由"],
      over.map(({ row, plan }) => [`${row.ticker} ${row.summary.name || ""}`, yen(row.summary.close), checkWord(row.summary, plan).reason || "終値が無い"])));
  }
  root.append(el("p", "disclaimer", "直近の2つの四半期とも売上が15%以上伸び、利益も伸びている黒字の会社です。このあと上がりやすいかは、まだ確かめられていません。記録をためて、2027年の秋ごろに Hermes の平均・1306 と比べます。"));
  return undefined;
}

// ── 注文の準備 ──────────────────────────────────────────────────────────────

export function renderPlan(root, desk, row, ticker, sectorName, reload, sheet = null) {
  root.textContent = "";
  if (!desk.ready) return notReady(root);
  const stock = desk.stocks[ticker] || {};
  const head = el("div", "plan-head");
  head.append(el("span", "ticker", ticker), el("h2", null, row?.name || stock.name || "銘柄"));
  head.append(el("p", "note", [row ? `Hermes ${row.rank}位` : null, sectorName(row?.sector || stock.sector), stock.close ? `終値 ${yen(stock.close)}` : null].filter(Boolean).join(" ・ ")));
  root.append(head);

  if (sheet?.summary) root.append(button("成長とチャートを見る", "ghost", () => { location.hash = `#/check/${encodeURIComponent(ticker)}`; }));

  const form = el("div", "card compact form");
  const priceF = field("買う値段（円）", { type: "number", inputmode: "decimal", min: "1", step: "any", value: stock.close || "" });
  const stopF = field("損切りの値（円）", { type: "number", inputmode: "decimal", min: "1", step: "any", value: stock.close ? stopPrice(stock.close, desk.settings.stop_pct) : "" });
  // 損切りの決め方：決めた幅（−8%）か、チャートの案（直近の安値の少し下）。値を書き換えたら「自分で入れた値」
  const chartStop = sheet?.summary?.stop && sheet.run_date === desk.contextDate ? Math.ceil(sheet.summary.stop) : null;
  let stopKind = "pct";
  const stopBox = el("div", "form");
  const drawStop = () => {
    stopBox.textContent = "";
    if (sheet?.failed) stopBox.append(el("p", "note", `チャートの案を読み込めませんでした（${sheet.failed}）。`));
    if (!chartStop) return;
    stopBox.append(segmented([["pct", `決めた幅 −${desk.settings.stop_pct}%`], ["chart", `チャートの案 ${yen(chartStop)}`]], stopKind, pickStop, "損切りの決め方"));
    if (stopKind === "chart") stopBox.append(el("p", "note", `直近の安値の少し下です（終値から −${plainPct(sheet.detail.chart.stop_width, 1)}）。近すぎると、ふだんの値動きで売れてしまいます。`));
  };
  const setStop = () => {
    const price = Number(priceF.input.value);
    if (stopKind === "chart") stopF.input.value = chartStop;
    else if (stopKind === "pct" && price > 0) stopF.input.value = stopPrice(price, desk.settings.stop_pct);
  };
  const pickStop = (kind) => { stopKind = kind; setStop(); drawStop(); draw(); };
  const whyF = field("買う理由（あとで見直すため）", { type: "text", maxlength: "200", placeholder: "例：業績の伸びに対して割安" });
  const grid = el("div", "form-grid");
  grid.append(priceF.wrap, stopF.wrap);
  const quick = el("div", "chips");
  for (const text of ["質のある割安", "成長", "高値の更新", "押し目", "業績の修正"]) quick.append(button(text, "chip", () => { whyF.input.value = text; draw(); }));
  form.append(stopBox, grid, whyF.wrap, quick);
  const earningsF = field("決算をまたぐかもしれないと分かっている", { type: "checkbox" });
  earningsF.wrap.className = "check";
  if (stock.earnings) form.append(el("p", "alert", `決算：${stock.earnings}。発表で大きく下げると、損切りの値より安く売れることがあります。`), earningsF.wrap);
  earningsF.input.addEventListener("change", () => draw());
  const out = el("div", "plan-out");
  root.append(form, out);

  const draw = () => {
    out.textContent = "";
    const price = Number(priceF.input.value);
    const stop = Number(stopF.input.value);
    const plan = sizeTrade({ price, stop, ledger: desk.ledger, budget: desk.budget, mode: pickState.mode });
    out.append(segmented([["split", "2銘柄に分ける"], ["single", "1銘柄だけ"]], pickState.mode, (mode) => { pickState.mode = mode; draw(); }, "資金の分け方"));
    if (plan.blocked) {
      out.append(el("p", "alert", plan.blocked));
      if (plan.lotAmount) out.append(facts([["100株の代金", yen(plan.lotAmount)], ["100株の損切りの損失", `−${yen(plan.lotLoss)}`], ["現金", yen(desk.ledger.cash)], ["使える損失の枠", yen(plan.cap)]]));
      return;
    }
    const result = el("article", "hero money");
    result.append(el("span", "hero-label", "買える株数の上限"), el("div", "money-total mono", `${plan.shares}株`));
    result.append(facts([["代金", yen(plan.amount)], ["残る現金", yen(desk.ledger.cash - plan.amount)], ["損切りになったら", `−${yen(plan.loss)}（資金の ${plainPct(plan.loss / desk.ledger.equity, 1)}）`, "down"],
      ["損の2倍の利益になる値段", yen(price + (price - stop) * 2)]]));
    out.append(result);

    const warn = cautions(row || { ticker }, stock, desk);
    if (warn.length) out.append(el("p", "alert", `気をつけること：${warn.join("、")}`));

    const todo = [!whyF.input.value.trim() && "買う理由を入れる（上の言葉を押すだけでも可）", stock.earnings && !earningsF.input.checked && "決算の確認にチェックを入れる"].filter(Boolean);
    if (todo.length) {
      const gate = block("注文の前に");
      const list = el("ul", "todo");
      for (const x of todo) list.append(el("li", null, x));
      gate.append(list, el("p", "note", "そろうと、松井証券に入れる内容が出ます。"));
      out.append(gate);
      return;
    }

    const memo = block("松井証券に入れる内容", "返済予約");
    const width = Math.round((price - stop) * 10) / 10;
    memo.append(facts([
      ["銘柄", `${ticker} ${row?.name || stock.name || ""}`], ["買い", `${plan.shares}株・指値 ${price.toLocaleString()}円`],
      ["返済予約", "損切り（逆指値）"], ["トリガーの値幅", `約定単価から −${width}円`], ["予約値段", "成行"], ["予約の期限", "期間指定（最長で翌月の同じ日）"],
    ]));
    memo.append(el("p", "note", "利益確定の値も、持つ日数も決めません。伸びたら、口座の画面に出る線に合わせて損切りの注文を上げます。大きく下げて始まった日は、決めた値より安く売れることがあります。"));
    const text = `${ticker} ${row?.name || stock.name || ""}\n現物買い ${plan.shares}株 指値${price}円\n返済予約 逆指値：約定単価から−${width}円で成行・期間指定`;
    const copied = el("p", "form-message");
    memo.append(button("内容をコピー", "ghost", async () => {
      try { await navigator.clipboard.writeText(text); copied.className = "form-message up"; copied.textContent = "コピーしました。"; }
      catch { copied.className = "form-message down"; copied.textContent = "コピーできませんでした。画面を見ながら入れてください。"; }
    }), copied);
    out.append(memo);

    const done = el("details", "edit");
    done.append(el("summary", null, "約定したら、ここで記録する"));
    done.addEventListener("toggle", () => {
      if (done.open && done.childElementCount === 1) done.append(manualPanel(desk, reload, { ticker, qty: plan.shares, price, stop, stopKind, reason: whyF.input.value.trim() }));
    });
    out.append(done);
  };
  priceF.input.addEventListener("input", () => { if (stopKind === "pct") setStop(); draw(); });
  stopF.input.addEventListener("input", () => { stopKind = "own"; drawStop(); draw(); });
  whyF.input.addEventListener("input", draw);
  // 形がそろった銘柄は、銘柄チェックの画面と同じ値から始める
  if (chartStop && sheet.summary.state === "ready") stopKind = "chart";
  setStop();
  drawStop();
  draw();
  return undefined;
}

// ── 相場 ────────────────────────────────────────────────────────────────────

const STAGES = {
  0: ["下げではない", "200日平均より上で、最近の高値からの下げも小さい状態です。"],
  1: ["片方だけ下げ", "2つの物差しのうち、片方だけが下げを示しています。"],
  2: ["下げの局面", "200日平均より下で、最近の高値からも5%以上下げています。"],
};
const marketState = { span: "chg20" };

export function renderMarket(root, desk, overview, sectorName) {
  root.textContent = "";
  dateHead(root, desk);
  const c = desk.context;
  if (!desk.contextDate) {
    root.append(el("p", "empty", "相場のデータは、Hermes の夜のバッチが書くとここに出ます。"));
    return;
  }

  if (c.regime?.stage !== undefined && c.regime?.stage !== null) {
    const [title, text] = STAGES[c.regime.stage] || ["—", ""];
    const hero = el("article", `hero stage stage-${c.regime.stage}`);
    hero.append(el("span", "hero-label", `地合いの段階 ${c.regime.stage}`), el("h2", "stage-title", title), el("p", "stage-text", text));
    hero.append(facts([["TOPIX連動ETF（1306）と200日平均の差", pct(c.regime.vs_sma200), tone(c.regime.vs_sma200)], ["最近60日の高値から", pct(c.regime.drawdown60), tone(c.regime.drawdown60)]]));
    root.append(hero);
    if (c.regime.past?.length) {
      const past = tableView("同じ段階だった日の、その後15日", ["期間", "平均", "プラス", "下位5%", "重ならない回数"], c.regime.past.map((r) => [r.label, pct(r.mean), plainPct(r.win_rate), pct(r.p5), `${r.points ?? "—"}`]));
      root.append(past, el("p", "note", "過去の記録です。入る量は自分で選びます。"));
    }
  }

  if (c.indices?.length) {
    const sec = block("主な指標", "前日比 ／ 20日");
    const list = el("div", "rows");
    for (const i of c.indices) {
      const line = el("div", "index-row");
      line.append(el("span", null, i.label), el("span", "mono", i.value), el("span", `mono ${tone(i.chg1)}`, pct(i.chg1)), el("span", `mono ${tone(i.chg20)}`, pct(i.chg20)));
      list.append(line);
    }
    sec.append(list);
    root.append(sec);
  }

  if (c.breadth) {
    const b = c.breadth;
    const sec = block("値上がりと値下がり", `Hermes の ${b.up + b.down + b.flat} 銘柄`);
    const card = el("div", "card compact");
    const bar = el("div", "breadth");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", `値上がり ${b.up}、変わらず ${b.flat}、値下がり ${b.down}`);
    for (const [key, n] of [["up", b.up], ["flat", b.flat], ["down", b.down]]) { const i = el("i", key); i.style.flexGrow = n; bar.append(i); }
    card.append(bar, facts([["値上がり", `${b.up}`, "up"], ["値下がり", `${b.down}`, "down"], ["25日平均より上の銘柄", plainPct(b.above25)]]));
    sec.append(card);
    root.append(sec);
  }

  if (c.sectors?.length) {
    const sec = block("業種の強さ", "平均の騰落率（%）");
    const holder = el("div", "sector-holder");
    const draw = () => {
      holder.textContent = "";
      holder.append(segmented([["chg1", "1日"], ["chg5", "5日"], ["chg20", "20日"]], marketState.span, (k) => { marketState.span = k; draw(); }, "期間"));
      holder.append(divergingBars(c.sectors.slice().sort((a, b) => b[marketState.span] - a[marketState.span])
        .map((s) => ({ label: sectorName(s.key), sub: `${s.n}銘柄`, value: Math.round(s[marketState.span] * 1000) / 10 }))));
    };
    draw();
    sec.append(holder, el("p", "note", "いままで強かった業種です。このあとも強いとは確かめていません。"));
    root.append(sec);
  }

  const counts = new Map();
  for (const r of overview.rows.slice(0, PICK_TOP)) if (r.sector) counts.set(r.sector, (counts.get(r.sector) || 0) + 1);
  if (counts.size) {
    const sec = block(`Hermes の上位 ${PICK_TOP} に多い業種`, "銘柄数");
    sec.append(barList([...counts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => ({ label: sectorName(k), value: n, display: `${n}` }))));
    root.append(sec);
  }

  if (c.events?.length) {
    const sec = block("これからの予定");
    const list = el("div", "rows");
    for (const e of c.events) { const line = el("div", "event-row"); line.append(el("span", "mono", fmtDay(e.date)), el("span", null, e.label)); list.append(line); }
    sec.append(list);
    root.append(sec);
  }
}

// ── その他 ──────────────────────────────────────────────────────────────────

export function renderMore(root) {
  root.textContent = "";
  const list = el("div", "rows");
  for (const [href, title, text] of [
    ["#/check", "銘柄チェック", "成長の条件・チャートの形・損切りの案"], ["#/ranking", "今日の採点", "1位・上位10・点数の分布・ウォッチリスト"], ["#/all", "全銘柄", "検索と並べ替え"], ["#/article", "記事", "その日の note 記事"],
    ["#/weekly", "週次", "今週の候補TOP5と点数の変動"], ["#/chat", "質問", "Hermes に聞く"], ["#/settings", "設定", "通知とログイン"],
  ]) {
    const a = el("a", "more-row");
    a.href = href;
    a.append(el("strong", null, title), el("span", null, text));
    list.append(a);
  }
  root.append(list);
}
