// 触れる見本。本物のアプリのコードを、見本データ（mock.mjs）だけで動かす。どこにも通信しない。
import { answer, patch, write } from "./mock.mjs";
import { SUPABASE_URL } from "../../config.js";

const json = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
window.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  if (!String(url).startsWith(SUPABASE_URL)) throw new TypeError("見本では通信しません");
  if (url.pathname.startsWith("/functions/")) return json({ error: "見本では質問を送れません" }, 503);
  if (!url.pathname.startsWith("/rest/v1/")) return json({ error: "見本" }, 400);
  const table = url.pathname.split("/").pop();
  if (options.method === "POST") {
    const ok = write(table, [JSON.parse(options.body)].flat(), String(options.headers?.prefer).includes("ignore-duplicates"));
    return ok ? json(null, 201) : json({ message: "見本では保存しません" }, 400);
  }
  if (options.method === "PATCH") return patch(table, url.searchParams.get("dedupe_key").slice(3), JSON.parse(options.body)) ? json(null, 204) : json({ message: "見つかりません" }, 404);
  const rows = answer(table, url);
  return rows ? json(rows) : json([], 404);
};
const store = new Map([["hermes.session", JSON.stringify({ access_token: "demo", refresh_token: "demo", expires_at: Date.now() + 9e10, email: "見本" })]]);
Object.defineProperty(window, "localStorage", { value: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) } });
await import("../../app.js");
