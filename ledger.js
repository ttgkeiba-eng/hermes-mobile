// Hermes Mobile / 口座の計算（画面を持たない純粋な関数だけ）
//
//   - 松井証券の取引履歴 CSV を読む（端末の中だけで読む。ファイルは送らない）
//   - 約定の一覧から、保有・確定損益・現金・成績を出す
//   - 買える株数と、損切りになったときの損失額を出す
//
// 読めなかった行を黙って捨てない。理由つきで必ず返す（silent failure 禁止）。
// CSV の見出しは決め打ちせず、別名の表で探す（証券会社側の変更に気づけるようにする）。

export const LOT = 100;
export const HIGH_SIGMA = 0.05; // 1日 5% 超は往復コストが数% になりやすい（P6）
export const DEFAULT_SETTINGS = {
  base_capital: 160000, // 記録を始めたときの資金
  risk_limit_pct: 8, // 持っている株が全部損切りになったときの損失の上限（資金比 %）
  stop_pct: 8, // 1銘柄の損切り幅の標準（買値比 %）
  trail_pct: 10, // 買ってからの一番高い終値から、何 % 下に売る線を置くか（線は上げるだけ）
  pause_pct: 20, // 資金がここまで減ったら新しく買わない（%）
};
export const BENCH = "1306"; // 比べる相手（TOPIX連動ETF）

// 売った理由。rule が true なら、決めた通りの売り。
export const EXIT_REASONS = {
  stop: { label: "最初の損切りの線に届いた", rule: true },
  trail: { label: "上げた線に届いた", rule: true },
  regime: { label: "地合いの段階が悪くなった", rule: true },
  thesis: { label: "買った理由が崩れた", rule: true },
  stalled: { label: "伸びないので入れ替えた", rule: true },
  early: { label: "線に届く前に利益を確定した", rule: false },
  late: { label: "線を割ったのに、すぐ売らなかった", rule: false },
  other: { label: "決めていなかった売り", rule: false },
};

// 買った時に、損切りの値をどう決めたか（あとで成績を比べるための印）
export const STOP_KINDS = { pct: "決めた幅", chart: "チャートの案", own: "自分で入れた値" };

// ── CSV ─────────────────────────────────────────────────────────────────────

/** UTF-8 として読めなければ Shift_JIS として読む。 */
export function decodeCsv(buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer).replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("shift_jis").decode(buffer);
  }
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell); cell = "";
      if (row.some((v) => v.trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((v) => v.trim())) rows.push(row);
  return rows;
}

const COLUMNS = {
  date: ["約定日", "取引日", "約定日時"],
  settle: ["受渡日"],
  code: ["銘柄コード", "コード", "証券コード"],
  name: ["銘柄名", "銘柄"],
  side: ["取引区分", "売買区分", "売買", "取引種類", "取引", "取引種別"],
  qty: ["約定数量", "約定株数", "株数", "数量"],
  price: ["約定単価", "約定価格", "約定値段", "単価"],
  fee: ["手数料", "手数料等", "手数料(税込)"],
};
const REQUIRED = { date: "約定日", code: "銘柄コード", side: "売買", qty: "株数", price: "約定単価" };

const clean = (v) => String(v ?? "").normalize("NFKC").trim();
const toNumber = (v) => {
  const s = clean(v).replace(/[,円株¥\s]/g, "");
  return s === "" || !/^-?\d+(\.\d+)?$/.test(s) ? NaN : Number(s);
};
function toDate(v) {
  const m = clean(v).match(/^(\d{4})[/\-.年](\d{1,2})[/\-.月](\d{1,2})/) || clean(v).match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}

function findHeader(rows) {
  let best = null;
  rows.slice(0, 30).forEach((row, index) => {
    const cells = row.map((c) => clean(c).replace(/\s/g, ""));
    const map = {};
    for (const [key, names] of Object.entries(COLUMNS)) {
      for (const name of names) {
        const at = cells.indexOf(name.normalize("NFKC"));
        if (at >= 0) { map[key] = at; break; }
      }
    }
    const hits = Object.keys(map).length;
    if (hits >= 3 && (!best || hits > best.hits)) best = { index, map, hits, cells };
  });
  return best;
}

/** 同じ日の同じ約定を二度入れないための鍵。同じ内容が複数あれば番号で分ける。 */
export function withKeys(trades) {
  const seen = new Map();
  return trades.map((t) => {
    const base = [t.trade_date, t.ticker, t.side, t.qty, Number(t.price)].join("|");
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return { ...t, dedupe_key: `${base}|${n}` };
  });
}

/** @returns {{trades: object[], skipped: {line:number, reason:string, text:string}[], error: string|null}} */
export function readTradeCsv(text) {
  const rows = parseCsv(text);
  const header = findHeader(rows);
  if (!header) return { trades: [], skipped: [], error: "見出しの行が見つかりません。松井証券の「取引履歴」の CSV か確かめてください。" };
  const missing = Object.keys(REQUIRED).filter((k) => header.map[k] === undefined);
  if (missing.length) {
    return { trades: [], skipped: [], error: `必要な列が見つかりません（${missing.map((k) => REQUIRED[k]).join("・")}）。見出し: ${header.cells.join(" / ")}` };
  }
  const get = (row, key) => (header.map[key] === undefined ? "" : row[header.map[key]]);
  const trades = [];
  const skipped = [];
  rows.slice(header.index + 1).forEach((row, i) => {
    const skip = (reason) => skipped.push({ line: header.index + 2 + i, reason, text: row.map(clean).filter(Boolean).slice(0, 5).join(" ") });
    const side = clean(get(row, "side"));
    if (/信用|返済|新規|建/.test(side)) return skip("信用取引は未対応");
    const buy = /買/.test(side);
    const sell = /売/.test(side);
    if (buy === sell) return skip(`売買の区分ではない（${side || "空"}）`);
    const trade = {
      trade_date: toDate(get(row, "date")),
      ticker: clean(get(row, "code")).toUpperCase(),
      name: clean(get(row, "name")),
      side: buy ? "buy" : "sell",
      qty: toNumber(get(row, "qty")),
      price: toNumber(get(row, "price")),
      fee: 0,
    };
    if (!trade.trade_date) return skip("約定日を読めない");
    if (!/^[0-9][0-9A-Z]{3}$/.test(trade.ticker)) return skip(`銘柄コードを読めない（${trade.ticker || "空"}）`);
    if (!(trade.qty > 0)) return skip("株数を読めない");
    if (!(trade.price > 0)) return skip("約定単価を読めない");
    const fee = clean(get(row, "fee"));
    if (fee && fee !== "-" && fee !== "--") {
      trade.fee = toNumber(fee);
      if (!Number.isFinite(trade.fee)) return skip("手数料を読めない");
    }
    trades.push(trade);
    return undefined;
  });
  return { trades: withKeys(trades), skipped, error: null };
}

// ── 保有・損益 ──────────────────────────────────────────────────────────────

/** その期間（両端を含む）の終値の最高と最安。終値が1つも無ければ null。 */
export function closeRange(series, from, to = "9999-12-31") {
  const rows = Object.entries(series || {}).map(([d, v]) => [d, Number(v)]).filter(([d, v]) => d >= from && d <= to && v > 0).sort(([a], [b]) => a.localeCompare(b));
  if (!rows.length) return null;
  const values = rows.map(([, v]) => v);
  const peak = Math.max(...values);
  // idle：最後に一番高い終値を付けてから、何取引日たったか
  return { peak, trough: Math.min(...values), idle: rows.length - 1 - values.lastIndexOf(peak) };
}

/**
 * 1306 の終値を、分割の前後で比べられるようにそろえる（一番新しい値の単位に合わせる）。
 * 指数に連動する ETF が前の終値から 1.8 倍以上・1/1.8 以下になることは無いので、分割・併合とみなす。
 */
export function alignSplits(series) {
  const rows = Object.entries(series || {}).map(([d, v]) => [d, Number(v)]).filter(([, v]) => v > 0).sort(([a], [b]) => a.localeCompare(b));
  const out = {};
  let factor = 1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const next = rows[i + 1]?.[1];
    if (next) {
      const ratio = rows[i][1] / next;
      if (ratio >= 1.8) factor /= Math.round(ratio);
      else if (ratio <= 1 / 1.8) factor *= Math.round(1 / ratio);
    }
    out[rows[i][0]] = rows[i][1] * factor;
  }
  return out;
}

/** 相場の写しに無い銘柄（母集団から外れた・当日の値が無い）は、届いている一番新しい終値を使う。 */
function lastClose(series) {
  const day = Object.keys(series || {}).filter((d) => Number(series[d]) > 0).sort().at(-1);
  return day ? { close: Number(series[day]), day } : null;
}

/**
 * 約定の一覧から口座の状態を出す。平均取得単価は移動平均。取引の損益は税引き前。
 * 買いの記録が無い売りは、損益を出さずに problems へ入れる。
 * closes は {銘柄: {日付: 終値}}。1306 を同じ日に同じ金額だけ買った場合との比較と、途中の最高・最安に使う。
 * cashMoves は入出金・税金・配当など。入出金（transfer）だけは元手に足し、損益に数えない。
 */
export function buildLedger(trades, settings, quotes = {}, { closes = {}, cashMoves = [] } = {}) {
  const bench = alignSplits(closes[BENCH]);
  const benchDays = Object.keys(bench).sort();
  const benchLast = Number(bench[benchDays.at(-1)]) || null;
  // 同じ日は買いを先に数える（約定の時刻が CSV に無いため）
  const ordered = trades.slice().sort((a, b) =>
    a.trade_date.localeCompare(b.trade_date) || (a.side === b.side ? 0 : a.side === "buy" ? -1 : 1));
  const open = new Map();
  const closed = [];
  const problems = [];
  const capital = Number(settings.base_capital) + cashMoves.filter((m) => m.kind === "transfer").reduce((sum, m) => sum + Number(m.amount), 0);
  let cash = Number(settings.base_capital) + cashMoves.reduce((sum, m) => sum + Number(m.amount), 0);
  for (const raw of ordered) {
    const t = { ...raw, qty: Number(raw.qty), price: Number(raw.price), fee: Number(raw.fee || 0) };
    const pos = open.get(t.ticker) || { ticker: t.ticker, name: t.name, qty: 0, cost: 0, units: 0, since: t.trade_date };
    if (t.side === "buy") {
      if (!pos.qty) pos.since = t.trade_date;
      pos.qty += t.qty;
      pos.cost += t.qty * t.price + t.fee;
      // 1306 の終値が無い日の買いが混ざったら、その銘柄は比べない（null のまま）
      pos.units = pos.units !== null && bench[t.trade_date] > 0 ? pos.units + (t.qty * t.price + t.fee) / Number(bench[t.trade_date]) : null;
      if (t.name) pos.name = t.name;
      if (t.stop_kind) pos.stopKind = t.stop_kind;
      cash -= t.qty * t.price + t.fee;
      open.set(t.ticker, pos);
      continue;
    }
    if (pos.qty < t.qty) {
      problems.push(`${t.trade_date} ${t.ticker} の売り ${t.qty}株は、買いの記録が足りません。成績と現金に入れていません。`);
      continue;
    }
    cash += t.qty * t.price - t.fee;
    const avg = pos.cost / pos.qty;
    const cost = avg * t.qty;
    const pnl = t.qty * t.price - t.fee - cost;
    const units = pos.units === null ? null : pos.units * (t.qty / pos.qty);
    const range = closeRange(closes[t.ticker], pos.since, t.trade_date);
    closed.push({
      ticker: t.ticker, name: t.name || pos.name, qty: t.qty, buy: avg, sell: t.price, since: pos.since, date: t.trade_date, pnl, rate: pnl / cost,
      key: t.dedupe_key, exitReason: t.exit_reason || null, stopKind: pos.stopKind || null,
      benchPnl: units !== null && bench[t.trade_date] > 0 ? units * Number(bench[t.trade_date]) - cost : null,
      best: range ? range.peak / avg - 1 : null, worst: range ? range.trough / avg - 1 : null,
    });
    if (units !== null) pos.units -= units;
    pos.qty -= t.qty;
    pos.cost -= cost;
    if (!pos.qty) open.delete(t.ticker);
  }
  const positions = [...open.values()].map((p) => {
    const quote = quotes[p.ticker];
    const avg = p.cost / p.qty;
    const late = Number(quote?.close) > 0 ? null : lastClose(closes[p.ticker]);
    const close = late ? late.close : Number(quote?.close);
    const known = close > 0;
    const range = closeRange(closes[p.ticker], p.since);
    return { ...p, peak: range?.peak ?? null, idle: range?.idle ?? null, best: range ? range.peak / avg - 1 : null, worst: range ? range.trough / avg - 1 : null,
      benchPnl: p.units !== null && benchLast ? p.units * benchLast - p.cost : null, avg, close: known ? close : null, closeDay: late?.day || null, value: known ? close * p.qty : p.cost, pnl: known ? close * p.qty - p.cost : null, rate: known ? close / avg - 1 : null, sector: quote?.sector || null };
  });
  const value = positions.reduce((s, p) => s + p.value, 0);
  const equity = cash + value;
  return {
    positions, closed, problems, cash, value, equity, capital, change: equity - capital, changeRate: equity / capital - 1,
    paused: equity <= capital * (1 - settings.pause_pct / 100), stats: tradeStats(closed), versus: versusBench([...closed, ...positions]),
  };
}

/** 1306 と比べられる取引だけを、両方とも同じ組で合計する。比べられない数も返す。 */
export function versusBench(items) {
  const both = items.filter((x) => x.pnl !== null && x.benchPnl !== null);
  const sum = (key) => both.reduce((s, x) => s + x[key], 0);
  return { n: both.length, missing: items.length - both.length, mine: sum("pnl"), bench: sum("benchPnl"), diff: sum("pnl") - sum("benchPnl") };
}

export function tradeStats(closed) {
  if (!closed.length) return null;
  const wins = closed.filter((c) => c.pnl > 0);
  const losses = closed.filter((c) => c.pnl < 0);
  const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  const avgWin = mean(wins.map((c) => c.pnl));
  const avgLoss = mean(losses.map((c) => c.pnl));
  const payoff = wins.length && losses.length ? avgWin / -avgLoss : null;
  const group = (rows) => (rows.length ? { n: rows.length, total: rows.reduce((s, c) => s + c.pnl, 0), mean: mean(rows.map((c) => c.pnl)) } : null);
  return {
    n: closed.length, wins: wins.length, winRate: wins.length / closed.length,
    total: closed.reduce((s, c) => s + c.pnl, 0), expectancy: mean(closed.map((c) => c.pnl)),
    avgWin, avgLoss, payoff, needRate: payoff === null ? null : 1 / (1 + payoff),
    kept: group(closed.filter((c) => EXIT_REASONS[c.exitReason]?.rule === true)),
    broke: group(closed.filter((c) => EXIT_REASONS[c.exitReason]?.rule === false)),
    unlabeled: closed.filter((c) => !EXIT_REASONS[c.exitReason]).length,
  };
}

// ── 損失の枠と、買える量 ────────────────────────────────────────────────────

/** 損切りの値。買値から stopPct% 下を、円の単位に切り上げる（損失が枠を超えない側）。 */
export function stopPrice(price, stopPct) {
  return Math.ceil(Number((price * (1 - stopPct / 100)).toFixed(6)));
}

/** その保有に効いている登録。前に持っていた時の古い登録は使わない。 */
export function planFor(position, plans = {}) {
  const plan = plans[position.ticker];
  if (!plan) return null;
  return plan.updated_at && jstDay(plan.updated_at) < position.since ? null : plan;
}
export const jstDay = (stamp) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(stamp));

/**
 * 売る線。now は今の線（登録が無ければ標準の損切り）。
 * next は、買ってからの一番高い終値から trail_pct 下げた値。**今の線より上のときだけ**返す（下げる案は出さない）。
 */
export function sellLine(position, settings, plans = {}) {
  const now = Number(planFor(position, plans)?.stop_price) || stopPrice(position.avg, settings.stop_pct);
  const raised = position.peak ? stopPrice(position.peak, settings.trail_pct) : 0;
  return { now, next: raised > now ? raised : null };
}

/**
 * 持っている間に、地合いの段階が悪くなった一番新しい日。確認済み（ack の日まで）なら null。
 * history は [{date, stage}]。買う時に分かっていたのは前の取引日の段階なので、それを起点に、買った日から後で数字が増えた日を見る。
 */
export function stageWorsened(history, since, ack = null) {
  const days = (history || []).filter((h) => h.stage !== null && h.stage !== undefined).map((h) => ({ date: h.date, stage: Number(h.stage) })).sort((a, b) => a.date.localeCompare(b.date));
  let hit = null;
  for (let i = 1; i < days.length; i += 1) if (days[i].date >= since && days[i].stage > days[i - 1].stage) hit = { date: days[i].date, from: days[i - 1].stage, to: days[i].stage };
  // そのあと元の段階まで戻っていれば、もう知らせない
  if (!hit || days.at(-1).stage <= hit.from || (ack && ack >= hit.date)) return null;
  return hit;
}

/**
 * 銘柄チェックの言葉。形と流れに、いまの資金で100株買えるかを足して決める。
 * 「買い」とは言わない。plan は sizeTrade の結果（損切りの案が無ければ null）。
 */
export function checkWord(summary, plan) {
  if (!summary.state) return { key: "none", label: "判定できない", reason: null };
  if (summary.state === "skip") return { key: "skip", label: "見送り", reason: "流れが下降です。" };
  if (plan && !plan.shares) return { key: "skip", label: "見送り", reason: plan.blocked };
  return summary.state === "ready" ? { key: "ready", label: "形がそろった", reason: null } : { key: "wait", label: "待ち", reason: null };
}

/**
 * 成長の候補。いまの資金で買えるものだけ、形がそろった銘柄を先に、その中は売買代金の多い順。
 * rows は stock_sheet の行。sizeOf(summary) は sizeTrade の結果か null を返す。
 */
export function growthPicks(rows, sizeOf) {
  const all = rows.map((row) => ({ row, plan: sizeOf(row.summary) }));
  const fit = all.filter((x) => x.plan?.shares && x.row.summary.state !== "skip")
    .sort((a, b) => (b.row.summary.state === "ready") - (a.row.summary.state === "ready") || b.row.summary.turnover - a.row.summary.turnover);
  return { fit, over: all.filter((x) => !fit.includes(x)) };
}

/** 損失の枠：上限・いま使っている分・残り。損切りの値が未登録の保有は標準の幅で数える。 */
export function riskBudget(ledger, settings, plans = {}) {
  const limit = ledger.equity * (settings.risk_limit_pct / 100);
  const used = ledger.positions.reduce((sum, p) => {
    return sum + Math.max(0, p.avg - sellLine(p, settings, plans).now) * p.qty;
  }, 0);
  return { limit, used, left: Math.max(0, limit - used) };
}

/**
 * 1銘柄の売買の案。mode が split なら損失の枠を2銘柄で分ける。
 * lots が 0 のとき blocked に理由が入る。
 */
export function sizeTrade({ price, stop, ledger, budget, mode = "split" }) {
  const per = price - stop;
  if (!(price > 0) || !(stop > 0) || !(per > 0)) return { shares: 0, blocked: "損切りの値は、買値より下にしてください。" };
  const cap = mode === "split" ? Math.min(budget.left, budget.limit / 2) : budget.left;
  const byCash = Math.floor((ledger.cash + 1e-6) / (price * LOT));
  const byRisk = Math.floor((cap + 1e-6) / (per * LOT));
  const lots = Math.max(0, Math.min(byCash, byRisk));
  const base = { shares: lots * LOT, amount: lots * LOT * price, loss: lots * LOT * per, lotAmount: price * LOT, lotLoss: per * LOT, cap };
  if (ledger.paused) return { ...base, shares: 0, amount: 0, loss: 0, blocked: "一時停止の線まで減っています。新しく買わずに振り返る決まりです。" };
  if (lots) return { ...base, blocked: null };
  if (!byCash) return { ...base, blocked: "現金が足りません。" };
  return { ...base, blocked: "100株でも、損失の枠を超えます。" };
}
