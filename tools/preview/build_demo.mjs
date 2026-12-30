// node tools/preview/build_demo.mjs <出力.html>   （esbuild が要る。アプリの配布には使わない）
import fs from "node:fs";
import { createRequire } from "node:module";
const { buildSync } = createRequire(process.env.ESBUILD_FROM || import.meta.url)("esbuild");
const root = new URL("../../", import.meta.url).pathname;
const js = buildSync({ entryPoints: [`${root}tools/preview/demo_entry.js`], bundle: true, format: "esm", write: false, minify: false, charset: "utf8", target: "es2022" }).outputFiles[0].text.replace(/<\/script/g, "<\\/script");
let html = fs.readFileSync(`${root}index.html`, "utf8");
html = html.replace(/<link rel="(manifest|icon|apple-touch-icon)"[^>]*>\n/g, "")
  .replace('<link rel="stylesheet" href="./styles.css">', () => `<style>${fs.readFileSync(`${root}styles.css`, "utf8")}\n.demo-bar{max-width:460px;margin:0 auto 12px;font-size:12.5px;color:var(--gold)}</style>`)
  .replace("<title>Hermes</title>", `<title>Hermes 売買アプリの見本</title>\n<meta name="claude:search" content="日本株の売買を管理するスマホアプリの見本。口座の資産と損益、いまの資金で買える割安・成長の候補、銘柄ごとのローソク足と成長の条件、注文の準備、相場と業種の強さを見る暗い色の画面。数字はすべて作り物。">`)
  .replace('<main class="app">', '<p class="demo-bar">見本です。銘柄・株価・損益はすべて作り物で、入力は保存されません。</p>\n<main class="app">')
  .replace('<script type="module" src="./app.js"></script>', () => `<script type="module">${js}</script>`);
fs.writeFileSync(process.argv[2], html);
