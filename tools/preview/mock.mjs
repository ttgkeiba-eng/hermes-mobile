// Hermes Mobile / 見本データ（画面の確認用）
//
// 本物の Supabase の代わりに Playwright が返す応答を作る。数字はすべて作り物で、
// 実在の銘柄・実際のスコアとは関係ない。形だけ本物（screening_results /
// scoring_breakdown / daily_articles / diff_reports）に合わせている。

import { SHEETS } from "./sheets.mjs";

const SECTORS = [
  "Industrials", "Consumer Cyclical", "Technology", "Basic Materials", "Real Estate",
  "Financial Services", "Consumer Defensive", "Healthcare", "Communication Services",
  "Utilities", "Energy",
];

// 乱数は種を固定（毎回同じ見本になるように）
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const rand = rng(20261027);
const gauss = () => {
  const u = rand() || 1e-9;
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

const KANA = ["サンプル", "見本", "架空", "テスト", "モデル", "例示"];
const KIND = ["工業", "化学", "商事", "電機", "建設", "不動産", "食品", "精機", "製作所", "ホールディングス"];

// 取引日（土日を除く）を新しい順に 70 日
function sessions(endIso, n) {
  const out = [];
  const d = new Date(`${endIso}T00:00:00Z`);
  while (out.length < n) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out;
}
export const DATES = sessions("2026-12-23", 70); // [0] が最新

const STOCKS = Array.from({ length: 347 }, (_, i) => {
  const code = String(1300 + Math.floor(rand() * 8600)).padStart(4, "0");
  return {
    ticker: `${code}`,
    name: `${KANA[i % KANA.length]}${KIND[Math.floor(rand() * KIND.length)]}${i}`,
    sector: SECTORS[Math.floor(rand() ** 1.6 * SECTORS.length)],
    level: 44 + gauss() * 9,
    drift: gauss() * 0.08,
  };
});
// コードの重複を避ける
const seen = new Set();
for (const s of STOCKS) {
  while (seen.has(s.ticker)) s.ticker = String(Number(s.ticker) + 1);
  seen.add(s.ticker);
}

// 日付ごとのスコアと順位
export const SCREENING = new Map(); // date -> rows（rank 順）
DATES.slice().reverse().forEach((date, dayIndex) => {
  const rows = STOCKS.map((s) => {
    const v = s.level + s.drift * dayIndex + gauss() * 1.8;
    return { run_date: date, ticker: s.ticker, name: s.name, total_score: Math.round(v * 2) / 2 };
  });
  rows.sort((a, b) => b.total_score - a.total_score);
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });
  SCREENING.set(date, rows);
});

function breakdownFor(stock, total) {
  const tech = Math.round((total * 0.32 + gauss() * 2) * 2) / 2;
  const fund = Math.round((total * 0.18 + gauss() * 1.5) * 2) / 2;
  const base = Math.round((total - tech - fund) * 2) / 2;
  return {
    name: stock.name,
    sector: stock.sector,
    total_score: total,
    watch_entry: rand() < 0.2,
    base_score: { floor: 10, per: 4, pbr: 6, roe: 3, price: 2, sector: 1, disclosure: -2, subtotal: base },
    technical_score: { macd: 4, ichimoku: 6, vwap: 2, fibonacci: -2, subtotal: tech },
    fundamental_score: { cashflow: 5, dividend: 3, subtotal: fund },
  };
}

export const WATCH = STOCKS.slice(40, 44).map((s) => ({ ticker: s.ticker, name: s.name }));
WATCH.push({ ticker: "9999", name: "圏外の見本" });

const ARTICLE = `# 2026/10/26 AIスクリーニング — 見本の記事

> Hermes は約350銘柄から割安・値動きの安定した銘柄群を毎日**絞り込む**ツールです。順位は「どれが上がるか」を当てるものではなく、検討する母集団を狭めるためのものです。

## 📊 今日のトップ3

| 順位 | 銘柄 | スコア |
|------|------|------|
| 1 | 見本工業（0000） | 72 |
| 2 | 見本化学（0001） | 69 |
| 3 | 見本商事（0002） | 68 |

これは画面の確認用の見本です。本物の記事は 18:00 のバッチが書きます。

## 📈 先週のトップ10 答え合わせ

| 順位 | 銘柄 | 騰落率 | 判定 |
|------|------|--------|------|
| 1 | 見本電機（0003） | +3.5% | ✅+1%以上 |
| 2 | 見本建設（0004） | -2.0% | ❌-2%以下 |

**勝率:** 1 / 2（50%）

> **勝率をどう受け取るか**
> ・この勝率は「Hermes が絞り込んだ銘柄群が、この期間どうだったか」の記録です。
`;

export const ARTICLES = DATES.slice(0, 8).map((d) => ({
  run_date: d,
  title: `${d.replaceAll("-", "/")} AIスクリーニング — 見本`,
  body: ARTICLE,
  created_at: `${d}T09:10:00Z`,
}));

function diffReport() {
  const first = SCREENING.get(DATES[4]);
  const last = SCREENING.get(DATES[0]);
  const lastBy = new Map(last.map((r) => [r.ticker, r]));
  const stocks = first.slice(0, 40).map((r) => {
    const l = lastBy.get(r.ticker);
    return {
      code: r.ticker,
      name: r.name,
      first_total: r.total_score,
      last_total: l.total_score,
      delta: Math.round((l.total_score - r.total_score) * 2) / 2,
    };
  });
  return {
    report_date: "2026-10-23",
    summary: "見本の週次サマリーです。上位 40 銘柄のうち、上昇と下降がほぼ半々でした。",
    payload: {
      days: 5,
      period_start: DATES[4],
      period_end: DATES[0],
      risers: stocks.filter((s) => s.delta > 0).length,
      fallers: stocks.filter((s) => s.delta < 0).length,
      flat: stocks.filter((s) => s.delta === 0).length,
      stocks,
    },
  };
}

const CHAT = [
  { role: "user", content: "今日の1位はなぜ高いの？", created_at: "2026-10-26T10:00:00Z" },
  {
    role: "assistant",
    content: "見本の回答です。**テクニカル**の小計が高く、MACD と一目均衡表が加点になっています。\n\n- 割安度（PBR）も加点\n- フィボナッチが -2",
    created_at: "2026-10-26T10:00:05Z",
  },
];

// ── 相場と口座（売買の画面）。数字はすべて作り物 ─────────────────────────

const round = (v, d = 4) => Number(v.toFixed(d));
const TREND = new Map(SECTORS.map((k) => [k, gauss() * 0.03]));
const CONTEXT_STOCKS = Object.fromEntries(STOCKS.map((s, i) => [s.ticker, {
  name: s.name, sector: s.sector, close: Math.round(260 + rand() ** 1.5 * 1700),
  chg1: round(gauss() * 0.014), chg5: round(gauss() * 0.03 + TREND.get(s.sector) / 3), chg20: round(gauss() * 0.06 + TREND.get(s.sector)),
  sigma20: round(0.012 + rand() ** 3 * 0.05), earnings: i % 9 === 0 ? "1月下旬の見込み" : null,
}]));
const all = Object.values(CONTEXT_STOCKS);
const avg = (rows, k) => round(rows.reduce((t, r) => t + r[k], 0) / rows.length);
const CONTEXT = {
  regime: { stage: 1, vs_sma200: 0.012, drawdown60: -0.058, past: [
    { label: "見本の期間A", mean: 0.007, win_rate: 0.5, p5: -0.14 }, { label: "見本の期間B", mean: 0.012, win_rate: 0.52, p5: -0.15 }] },
  indices: [
    { label: "TOPIX連動（1306）", value: "400.0", chg1: 0.004, chg20: -0.021 }, { label: "日経平均", value: "50,000", chg1: 0.006, chg20: -0.018 },
    { label: "ドル円", value: "150.0", chg1: -0.002, chg20: 0.011 }, { label: "米国 S&P500", value: "7,000", chg1: 0.003, chg20: 0.009 }],
  breadth: { up: all.filter((s) => s.chg1 > 0).length, down: all.filter((s) => s.chg1 < 0).length, flat: all.filter((s) => s.chg1 === 0).length, above25: 0.46 },
  sectors: SECTORS.map((key) => { const rows = all.filter((s) => s.sector === key); return { key, n: rows.length, chg1: avg(rows, "chg1"), chg5: avg(rows, "chg5"), chg20: avg(rows, "chg20") }; }),
  events: [{ date: "2026-12-30", label: "大納会（見本）" }, { date: "2027-01-04", label: "大発会（見本）" }],
  stocks: CONTEXT_STOCKS, news_through: "2026-12-22", others: {},
};
const trade = (trade_date, stock, side, price, qty = 100) => ({ trade_date, ticker: stock.ticker, name: stock.name, side, qty, price, fee: 0, source: "csv", dedupe_key: [trade_date, stock.ticker, side, qty, price, 1].join("|") });
const [A, B, C, D, HELD] = STOCKS.slice(60, 65);
CONTEXT_STOCKS[HELD.ticker].close = 748;
export const TABLES = {
  account_settings: [{ base_capital: 160000, risk_limit_pct: 8, stop_pct: 8, trail_pct: 10, pause_pct: 20 }],
  account_trades: [
    trade("2026-11-04", A, "buy", 720), { ...trade("2026-11-13", A, "sell", 781), exit_reason: "early" }, trade("2026-11-10", B, "buy", 540), { ...trade("2026-11-18", B, "sell", 497), exit_reason: "stop" },
    trade("2026-11-24", C, "buy", 455), { ...trade("2026-12-08", C, "sell", 498), exit_reason: "trail" }, trade("2026-12-02", D, "buy", 688), trade("2026-12-11", D, "sell", 633),
    trade("2026-12-15", HELD, "buy", 640),
  ],
  account_plans: [{ ticker: HELD.ticker, stop_price: 589, updated_at: "2026-12-15T10:00:00Z", reason: "業績の伸びに対して割安（見本）" }],
};
TABLES.account_cash = [];
// 成長とチャートの判定（1銘柄1行）。終値は相場の写しにも合わせる
const SHEET_STOCKS = STOCKS.slice(80, 80 + SHEETS.length);
TABLES.stock_sheet = SHEETS.map((x, i) => {
  const s = SHEET_STOCKS[i];
  Object.assign(CONTEXT_STOCKS[s.ticker], { close: x.summary.close, chg1: x.summary.chg1, sigma20: 0.024 });
  return { ...x, ticker: s.ticker, summary: { ...x.summary, name: s.name, sector: s.sector } };
});
// 終値の列（作り物）。約定の値段を通るように、日ごとにまっすぐ結んで少し揺らす
const weekdays = (from, to) => { const out = []; for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) if (d.getUTCDay() % 6) out.push(d.toISOString().slice(0, 10)); return out; };
const path = (ticker, from, to, a, b, bump) => { const days = weekdays(from, to); return days.map((run_date, i) => { const x = i / (days.length - 1); return { ticker, run_date, close: Math.round(a + (b - a) * x + a * bump * Math.sin(Math.PI * x)) }; }); };
TABLES.daily_closes = [
  ...path("1306", "2026-11-04", "2026-12-22", 4100, 4000, 0.02), ...path(A.ticker, "2026-11-04", "2026-11-30", 720, 860, 0.05), ...path(B.ticker, "2026-11-10", "2026-11-18", 540, 497, 0.02),
  ...path(C.ticker, "2026-11-24", "2026-12-08", 455, 498, 0.12), ...path(D.ticker, "2026-12-02", "2026-12-11", 688, 633, 0.01), ...path(HELD.ticker, "2026-12-15", "2026-12-22", 645, 748, 0.02),
];
const CONFLICT = { account_cash: (r) => r, account_settings: () => "me", account_trades: (r) => r.dedupe_key, account_plans: (r) => r.ticker };
/** 口座の表への書き込み（見本のメモリの中だけ）。 */
export function write(table, rows, ignore) {
  if (!TABLES[table]) return false;
  const key = CONFLICT[table];
  for (const row of rows) {
    const at = TABLES[table].findIndex((r) => key(r) === key(row));
    if (at < 0) TABLES[table].push(row);
    else if (!ignore) TABLES[table][at] = { ...TABLES[table][at], ...row };
  }
  return true;
}

/** 1行の一部だけを書き換える（PATCH の写し）。 */
export function patch(table, dedupeKey, values) {
  const row = TABLES[table]?.find((r) => r.dedupe_key === dedupeKey);
  if (row) Object.assign(row, values);
  return Boolean(row);
}

// ── PostgREST のクエリを最低限だけ読む ─────────────────────────────────────

function param(url, key) {
  return url.searchParams.get(key);
}
function eq(url, key) {
  const v = param(url, key);
  return v && v.startsWith("eq.") ? v.slice(3) : null;
}
function inValues(url, key) {
  const v = param(url, key);
  if (!v || !v.startsWith("in.(")) return null;
  return v
    .slice(4, -1)
    .split(",")
    .map((s) => s.replace(/^"|"$/g, ""));
}

/** テーブル名と URL から JSON を返す。知らない問い合わせは null。 */
function weeklyCandidates() {
  const earn = [
    { level: "none", label: "" },
    { level: "in_week", label: "今週決算の見込み" },
    { level: "none", label: "" },
    { level: "near", label: "決算が近い見込み" },
    { level: "none", label: "" },
  ];
  const picks = STOCKS.slice(0, 5).map((s, i) => ({
    rank: i + 1, code: s.ticker, name: s.name, sector: s.sector, total_score: 88 - i,
    fundamental: 3, earnings: earn[i],
  }));
  return {
    week_start: "2026-11-09",
    judge_date: "2026-11-06",
    summary: "11/09 の週の候補",
    payload: {
      week_start: "2026-11-09", entry_date: "2026-11-09", exit_date: "2026-11-13",
      judge_date: "2026-11-06", oos: true, population: 412, picks,
      last_week: {
        week_start: "2026-11-02", return_top: 0.0123, return_universe: 0.0041, excess: 0.0082,
        names: picks.map((p, i) => ({ code: p.code, name: p.name, return: 0.03 - i * 0.012 })),
      },
      record: { points: 1, target: 20, mean_excess: 0.0082, positive_weeks: 1, series: [] },
      checkpoint: null,
      note: "調べる入り口として5銘柄に絞ったものです。上がると見込んだ銘柄ではなく、買い推奨でもありません。売買の判断はご自身で行ってください。",
    },
  };
}

export function answer(table, url) {
  if (table === "daily_closes") {
    const tickers = inValues(url, "ticker");
    const from = param(url, "run_date").slice(4);
    const offset = Number(param(url, "offset") || 0);
    return TABLES.daily_closes.filter((r) => tickers.includes(r.ticker) && r.run_date >= from).slice(offset, offset + Number(param(url, "limit")));
  }
  if (table === "daily_context" && param(url, "run_date")) return weekdays("2026-11-04", "2026-12-22").map((run_date) => ({ run_date, stage: run_date >= "2026-12-21" ? 1 : 0 }));
  if (table === "daily_context") return [{ run_date: DATES[0], payload: CONTEXT }];
  if (table === "stock_sheet") {
    const ticker = eq(url, "ticker");
    const growth = eq(url, "growth");
    const columns = param(url, "select").split(",");
    return TABLES.stock_sheet.filter((r) => (!ticker || r.ticker === ticker) && (!growth || r.growth === growth))
      .map((r) => Object.fromEntries(columns.map((k) => [k, r[k]])));
  }
  if (TABLES[table]) return TABLES[table].slice().sort((a, b) => (a.trade_date || "").localeCompare(b.trade_date || ""));
  if (table === "screening_results") {
    const select = param(url, "select");
    const limit = Number(param(url, "limit") || 0);
    const lt = param(url, "run_date")?.startsWith("lt.") ? param(url, "run_date").slice(3) : null;
    if (select === "run_date") {
      const dates = lt ? DATES.filter((d) => d < lt) : DATES;
      return dates.slice(0, limit || 1).map((d) => ({ run_date: d }));
    }
    const ticker = eq(url, "ticker");
    if (ticker) {
      const rows = DATES.map((d) => SCREENING.get(d).find((r) => r.ticker === ticker)).filter(Boolean);
      return rows.slice(0, limit || rows.length);
    }
    const tickers = inValues(url, "ticker");
    if (tickers) {
      const dates = inValues(url, "run_date") || [DATES[0]];
      return dates.flatMap((d) => (SCREENING.get(d) || []).filter((r) => tickers.includes(r.ticker)));
    }
    const date = eq(url, "run_date");
    if (date) return SCREENING.get(date) || [];
  }
  if (table === "scoring_breakdown") {
    const date = eq(url, "run_date");
    const ticker = eq(url, "ticker");
    if (ticker) {
      const stock = STOCKS.find((s) => s.ticker === ticker);
      const row = SCREENING.get(DATES[0]).find((r) => r.ticker === ticker);
      if (!stock || !row) return [];
      return [{ run_date: DATES[0], breakdown: breakdownFor(stock, row.total_score) }];
    }
    if (date) return STOCKS.map((s) => ({ ticker: s.ticker, sector: s.sector }));
  }
  if (table === "watchlist") return WATCH;
  if (table === "daily_articles") {
    const date = eq(url, "run_date");
    const rows = date ? ARTICLES.filter((a) => a.run_date === date) : ARTICLES;
    return rows.slice(0, Number(param(url, "limit") || rows.length));
  }
  if (table === "diff_reports") return [diffReport()];
  if (table === "weekly_candidates") return [weeklyCandidates()];
  if (table === "chat_messages") return CHAT.slice().reverse();
  return null;
}
