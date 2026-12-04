// 新しいプロファイルと公開用の架空の文章だけで掲載素材を作る。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { generateIcons } from './icons.mjs';
import { fileURLToPath } from 'node:url';
import { launch, enableModelCache, message, tabIdOf, sleep } from './lib/browser.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const images = path.join(root, 'store/images');
fs.mkdirSync(images, { recursive: true });
const svg = fs.readFileSync(path.join(root, 'artwork/icon.svg'), 'utf8');
const iconDataUri = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;

// 01: 記事ページ（対訳表示の撮影用・架空コンテンツ）
const articleHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Field Notes · A quieter way to travel</title><style>
  body { margin: 0; color: #243345; background: #faf9f6; font: 17px/1.7 Georgia, serif; }
  header { padding: 18px 64px; border-bottom: 1px solid #dadbd7; letter-spacing: 3px; font: 13px sans-serif; color: #4d5c6e; }
  main { max-width: 860px; margin: 36px auto; padding: 0 32px; }
  h1 { font-size: 36px; line-height: 1.22; margin: 8px 0 18px; }
  p { max-width: 800px; margin: 0 0 16px; }
  small { font: 12px sans-serif; color: #687668; letter-spacing: 1px; }
</style>
<header>FIELD NOTES / WEEKEND JOURNEYS</header>
<main>
  <small>TRAVEL · LOCAL STORIES</small>
  <h1>A quieter way to explore a new city</h1>
  <p>Start your morning with a walk through the old town. The streets are quiet before the shops open, and you can enjoy the architecture at your own pace.</p>
  <p>Visit the local market for fresh fruit and a cup of coffee. Ask the shopkeepers about their favorite places nearby.</p>
  <p>In the afternoon, follow the river to the public garden. Bring a book, find a shady bench, and leave some time without a plan.</p>
</main></html>`;

// 02: OpenCode リファレンスのような等幅ドキュメントサイト（DotGothic16 でターミナル感を維持）
const terminalHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Kestrel Docs · CLI Reference</title><style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: #101218;
    color: #d6dbe6;
    font-family: "JetBrains Mono", "Cascadia Mono", Consolas, "Courier New", monospace;
    font-size: 13.5px;
    line-height: 1.7;
  }
  .site-header {
    height: 46px;
    padding: 0 22px;
    border-bottom: 1px solid #242936;
    background: #141720;
    display: flex;
    align-items: center;
    gap: 24px;
    font-size: 12.5px;
  }
  .brand { font-weight: 700; color: #f5f7fc; letter-spacing: 0.04em; }
  .brand span { color: #7fe0c8; }
  .nav-links { display: flex; gap: 18px; color: #8c96ab; }
  .nav-links .on { color: #f5f7fc; }
  .layout { display: flex; min-height: calc(100vh - 46px); }
  .sidebar {
    width: 172px;
    flex: none;
    padding: 20px 14px;
    border-right: 1px solid #242936;
    font-size: 12px;
    color: #8c96ab;
  }
  .side-group { font-size: 10.5px; letter-spacing: 0.1em; color: #5f6a82; margin: 12px 0 6px; }
  .side-group:first-child { margin-top: 0; }
  .side-item { padding: 3px 8px; border-radius: 4px; }
  .side-item.active { background: #1c2230; color: #7fe0c8; font-weight: 700; }
  main { flex: 1; padding: 22px 26px 28px; min-width: 0; }
  .crumb { font-size: 11.5px; color: #7fe0c8; margin-bottom: 8px; letter-spacing: 0.05em; }
  h1 { margin: 0 0 12px; font-size: 23px; line-height: 1.35; color: #f5f7fc; font-weight: 700; }
  p { margin: 0 0 14px; color: #c8d0e0; }
  pre {
    margin: 14px 0 18px;
    padding: 12px 14px;
    background: #0b0d12;
    border: 1px solid #242936;
    border-radius: 6px;
    color: #a9b8ff;
    font-size: 12.5px;
    line-height: 1.6;
  }
  .prompt { color: #ff8a65; }
  .ok { color: #7fe0c8; }
  h2 {
    margin: 16px 0 8px;
    padding-bottom: 5px;
    border-bottom: 1px solid #242936;
    font-size: 15px;
    color: #f5f7fc;
  }
  ul { margin: 0; padding-left: 18px; color: #c8d0e0; }
  li { margin: 7px 0; }
  code {
    background: #1b202e;
    color: #ff8a65;
    padding: 1px 5px;
    border-radius: 4px;
    font-family: inherit;
    font-size: 12.5px;
  }
</style>
<header class="site-header">
  <div class="brand">kestrel<span>.docs</span></div>
  <div class="nav-links">
    <span>Guides</span>
    <span class="on">CLI Reference</span>
    <span>Config</span>
  </div>
</header>
<div class="layout">
  <nav class="sidebar">
    <div class="side-group">GETTING STARTED</div>
    <div class="side-item">Overview</div>
    <div class="side-item">Installation</div>
    <div class="side-group">COMMANDS</div>
    <div class="side-item active">check</div>
    <div class="side-item">build</div>
    <div class="side-item">watch</div>
    <div class="side-group">CONFIGURATION</div>
    <div class="side-item">Workspace Rules</div>
  </nav>
  <main>
    <div class="crumb">DOCS / CLI REFERENCE / CHECK</div>
    <h1>Run local checks before shipping</h1>
    <p>Kestrel runs your build and test pipeline directly on your workstation. Every step prints structured logs so you can inspect failures without leaving your editor.</p>
    <pre><span class="prompt">$</span> kestrel check --offline --watch
<span class="ok">[ok]</span> 42 unit tests passed in 0.8s
<span class="ok">[ok]</span> release archive verified (sha256)</pre>
    <h2>Configuration options</h2>
    <ul>
      <li>Use <code>--offline</code> to block external network requests during verification.</li>
      <li>Enable <code>--watch</code> to re-run affected targets automatically when files change.</li>
      <li>Export a JSON report to share build timing and artifact hashes with your team.</li>
    </ul>
  </main>
</div>
</html>`;

// 03: PDF翻訳用の架空技術シート（1カラム＋仕様表＋注記リンクを Page.printToPDF で本物のPDFへ変換）
const pdfSourceHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Solar Sensor Quick Guide</title><style>
  @page { size: A4; margin: 16mm 18mm; }
  body { margin: 0; font-family: "Segoe UI", Arial, sans-serif; color: #1f2937; font-size: 11.5pt; line-height: 1.65; }
  .banner { background: #141a30; color: #f8fafc; padding: 16px 22px; border-radius: 8px; margin-bottom: 18px; }
  .banner small { display: block; color: #7fe0c8; font-size: 9pt; letter-spacing: 1.4px; margin-bottom: 4px; }
  .banner h1 { margin: 0; font-size: 19pt; line-height: 1.25; }
  h2 { font-size: 13pt; color: #c23b22; border-bottom: 1.5px solid #e5e7eb; padding-bottom: 4px; margin: 18px 0 8px; }
  p { margin: 0 0 10px; }
  table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 10.5pt; }
  th, td { border: 1px solid #cbd5e1; padding: 8px 12px; text-align: left; }
  th { background: #f1f5f9; color: #0f172a; }
  .note { margin-top: 18px; padding: 12px 16px; background: #fbf7f0; border-left: 4px solid #3e6b5a; border-radius: 4px; font-size: 10.5pt; }
</style>
<div class="banner">
  <small>TECHNICAL BRIEF · MODEL S-240</small>
  <h1>Outdoor Weather Station Setup Guide</h1>
</div>
<h2>1. Site Selection and Mounting</h2>
<p>Mount the sensor mast in an open area away from tall walls and roof vents. Direct sunlight improves solar charging throughout winter months, and a vertical pole keeps rainfall measurements accurate during strong gusts.</p>
<h2>2. Operating Specifications</h2>
<table>
  <tr><th>Parameter</th><th>Operating Range</th><th>Notes</th></tr>
  <tr><td>Temperature</td><td>-20 C to +60 C</td><td>Factory calibrated before shipment</td></tr>
  <tr><td>Battery Reserve</td><td>Up to 14 days</td><td>Continuous logging without sunlight</td></tr>
  <tr><td>Storage Capacity</td><td>120,000 records</td><td>Automatic ring buffer when full</td></tr>
</table>
<div class="note">
  For firmware release notes and wiring diagrams, visit <a href="https://example.org/s240-manual">example.org/s240-manual</a> before replacing the battery pack.
</div>
</html>`;

// 5枚のスクリーンショットを共通の「夜の鳥」スライド形式（1280×800）で統一合成する。
function buildSlideHtml({ step, category, accent, title, desc, pills, bodyHtml }) {
  const pillItems = pills
    .map((p) => `<span class="pill"><span class="dot" style="background:${p.color}"></span>${p.label}</span>`)
    .join('');
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      width: 1280px;
      height: 800px;
      overflow: hidden;
      background: #141a30;
      color: #e8eaf6;
      font-family: "Segoe UI", "BIZ UDPGothic", "Yu Gothic UI", "Meiryo", sans-serif;
      position: relative;
    }
    .bg {
      position: absolute;
      inset: 0;
      background:
        radial-gradient(circle at 10% 10%, rgba(255, 138, 101, 0.18), transparent 42%),
        radial-gradient(circle at 90% 90%, rgba(127, 224, 200, 0.14), transparent 44%),
        radial-gradient(circle at 72% 8%, rgba(169, 184, 255, 0.14), transparent 38%),
        linear-gradient(135deg, #0f1527 0%, #161f3b 55%, #11182c 100%);
    }
    .grid {
      position: absolute;
      inset: 0;
      background-image:
        linear-gradient(rgba(169, 184, 255, 0.045) 1px, transparent 1px),
        linear-gradient(90deg, rgba(169, 184, 255, 0.045) 1px, transparent 1px);
      background-size: 36px 36px;
    }
    .wrap {
      position: relative;
      z-index: 1;
      width: 100%;
      height: 100%;
      padding: 24px 44px 28px;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    .head {
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      gap: 24px;
      min-height: 94px;
    }
    .head-left { min-width: 0; }
    .meta {
      display: inline-flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 6px;
    }
    .cat {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 3px 11px;
      border-radius: 999px;
      background: rgba(44, 52, 88, 0.85);
      border: 1px solid rgba(169, 184, 255, 0.28);
      font-size: 12px;
      font-weight: 700;
      color: #e8eaf6;
    }
    .cat .dot { width: 7px; height: 7px; border-radius: 50%; background: ${accent}; }
    .mini-brand {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 700;
      color: #c2cae6;
    }
    .mini-brand img { width: 20px; height: 20px; border-radius: 5px; display: block; }
    .mini-brand .w { color: #ff8a65; }
    h1 {
      font-size: 28px;
      font-weight: 800;
      line-height: 1.24;
      color: #f4f6ff;
      letter-spacing: -0.015em;
    }
    .desc {
      margin-top: 4px;
      font-size: 14.5px;
      color: #c2cae6;
      line-height: 1.45;
    }
    .pills {
      display: flex;
      gap: 10px;
      flex: none;
      padding-bottom: 4px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 7px 14px;
      border-radius: 999px;
      background: rgba(44, 52, 88, 0.78);
      border: 1px solid rgba(169, 184, 255, 0.26);
      font-size: 13px;
      font-weight: 700;
      color: #e8eaf6;
      white-space: nowrap;
    }
    .pill .dot { width: 8px; height: 8px; border-radius: 50%; }
    .stage {
      width: 1192px;
      height: 636px;
      border-radius: 14px;
      overflow: hidden;
      border: 1px solid rgba(169, 184, 255, 0.3);
      box-shadow: 0 22px 54px rgba(4, 7, 18, 0.58);
      background: #101524;
      position: relative;
    }
    .stage > img.full {
      width: 100%;
      height: 100%;
      display: block;
    }
    .split {
      display: flex;
      width: 100%;
      height: 100%;
    }
    .split-main {
      width: 872px;
      height: 636px;
      flex: none;
      border-right: 1px solid rgba(169, 184, 255, 0.22);
    }
    .split-main img { width: 100%; height: 100%; display: block; }
    .split-side {
      flex: 1;
      padding: 24px 22px;
      background: linear-gradient(170deg, #1b2340 0%, #141a30 100%);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .side-title { font-size: 17px; font-weight: 800; color: #ffffff; margin-bottom: 8px; line-height: 1.4; }
    .side-note { font-size: 12.5px; color: #c2cae6; line-height: 1.6; margin-bottom: 14px; }
    .font-list { display: grid; gap: 9px; }
    .font-row {
      padding: 10px 12px;
      border-radius: 10px;
      background: rgba(44, 52, 88, 0.65);
      border: 1px solid rgba(169, 184, 255, 0.2);
    }
    .font-row.hi {
      background: rgba(127, 224, 200, 0.13);
      border-color: rgba(127, 224, 200, 0.5);
    }
    .font-cat { font-size: 11.5px; color: #b8c2e0; margin-bottom: 2px; }
    .font-row.hi .font-cat { color: #7fe0c8; font-weight: 700; }
    .font-name { font-size: 14px; font-weight: 700; color: #ffffff; }
    .side-foot {
      padding-top: 12px;
      border-top: 1px solid rgba(169, 184, 255, 0.2);
      font-size: 12px;
      line-height: 1.55;
      color: #a9b8ff;
    }
    .dual-stage {
      width: 100%;
      height: 100%;
      position: relative;
      background:
        radial-gradient(circle at 22% 24%, rgba(255, 138, 101, 0.14), transparent 46%),
        radial-gradient(circle at 80% 78%, rgba(127, 224, 200, 0.14), transparent 46%),
        #12182b;
    }
    .shot-card {
      position: absolute;
      width: 790px;
      height: 456px;
      border-radius: 12px;
      overflow: hidden;
      border: 1px solid rgba(169, 184, 255, 0.34);
      box-shadow: 0 20px 46px rgba(0, 0, 0, 0.55);
    }
    .shot-card img { width: 100%; height: 100%; display: block; }
    .shot-light { top: 24px; left: 28px; }
    .shot-dark { bottom: 24px; right: 28px; border-color: rgba(127, 224, 200, 0.45); }
    .theme-tag {
      position: absolute;
      padding: 5px 12px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
    }
    .tag-light { top: 24px; left: 834px; background: #fbf7f0; color: #c23b22; border: 1px solid #d9cbb8; }
    .tag-dark { bottom: 28px; left: 28px; background: #1b2340; color: #7fe0c8; border: 1px solid rgba(127, 224, 200, 0.55); }
  </style>
  <body>
    <div class="bg"></div>
    <div class="grid"></div>
    <div class="wrap">
      <div class="head">
        <div class="head-left">
          <div class="meta">
            <span class="cat"><span class="dot"></span>${step} · ${category}</span>
            <span class="mini-brand"><img src="${iconDataUri}" alt=""><span>Mocking<span class="w">word</span></span></span>
          </div>
          <h1>${title}</h1>
          <div class="desc">${desc}</div>
        </div>
        <div class="pills">${pillItems}</div>
      </div>
      <div class="stage">${bodyHtml}</div>
    </div>
  </body></html>`;
}

const promoHtml = `<!doctype html><html lang="ja"><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 440px;
    height: 280px;
    overflow: hidden;
    background: #141a30;
    color: #e8eaf6;
    font-family: "Segoe UI", "BIZ UDPGothic", "Yu Gothic UI", "Meiryo", sans-serif;
    position: relative;
  }
  .bg {
    position: absolute;
    inset: 0;
    background:
      radial-gradient(circle at 14% 18%, rgba(255, 138, 101, 0.22), transparent 52%),
      radial-gradient(circle at 88% 86%, rgba(127, 224, 200, 0.18), transparent 52%),
      radial-gradient(circle at 82% 16%, rgba(169, 184, 255, 0.14), transparent 46%),
      linear-gradient(145deg, #101629 0%, #161e38 55%, #121a30 100%);
  }
  .grid {
    position: absolute;
    inset: 0;
    background-image: radial-gradient(rgba(169, 184, 255, 0.14) 1px, transparent 1px);
    background-size: 20px 20px;
    opacity: 0.55;
  }
  .waves {
    position: absolute;
    right: -14px;
    top: 26px;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 8px;
    opacity: 0.22;
  }
  .waves span { display: block; height: 4px; border-radius: 999px; background: #7fe0c8; }
  .frame {
    position: relative;
    z-index: 1;
    width: 100%;
    height: 100%;
    padding: 30px 28px 26px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .hero { display: flex; align-items: center; gap: 18px; margin-top: 8px; }
  .icon-wrap {
    width: 88px;
    height: 88px;
    flex: none;
    border-radius: 22px;
    padding: 4px;
    background: linear-gradient(135deg, rgba(255, 138, 101, 0.55), rgba(127, 224, 200, 0.35));
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.42);
  }
  .icon-inner {
    width: 100%;
    height: 100%;
    border-radius: 18px;
    background: #141a30;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .icon-inner img { width: 96px; height: 96px; display: block; }
  .wordmark { font-size: 35px; font-weight: 800; letter-spacing: -0.03em; line-height: 1.08; }
  .wordmark .accent { color: #ff8a65; }
  .subtitle { margin-top: 8px; font-size: 16px; font-weight: 700; color: #7fe0c8; letter-spacing: 0.02em; }
  .desc { margin-top: 4px; font-size: 12.5px; color: #c2cae6; line-height: 1.45; }
  .divider { height: 1px; background: linear-gradient(90deg, rgba(255, 138, 101, 0.5), rgba(127, 224, 200, 0.35), transparent); margin: 4px 0; }
  .chips { display: flex; gap: 8px; flex-wrap: nowrap; }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 11px;
    border-radius: 999px;
    background: rgba(44, 52, 88, 0.72);
    border: 1px solid rgba(169, 184, 255, 0.25);
    font-size: 12px;
    font-weight: 700;
    color: #e8eaf6;
    white-space: nowrap;
  }
  .chip .dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
</style>
<body>
  <div class="bg"></div>
  <div class="grid"></div>
  <div class="waves">
    <span style="width:92px;background:#ff8a65"></span>
    <span style="width:68px"></span>
    <span style="width:82px"></span>
    <span style="width:52px"></span>
  </div>
  <div class="frame">
    <div class="hero">
      <div class="icon-wrap"><div class="icon-inner"><img src="${iconDataUri}" alt=""></div></div>
      <div>
        <div class="wordmark">Mocking<span class="accent">word</span></div>
        <div class="subtitle">ローカルAI翻訳拡張</div>
        <div class="desc">Webページ・PDF・選択文をPC内で翻訳</div>
      </div>
    </div>
    <div class="divider"></div>
    <div class="chips">
      <span class="chip"><span class="dot" style="background:#ff8a65"></span>外部送信なし</span>
      <span class="chip"><span class="dot" style="background:#7fe0c8"></span>対訳・書体維持</span>
      <span class="chip"><span class="dot" style="background:#a9b8ff"></span>PDF対応</span>
    </div>
  </div>
</body></html>`;

const marqueeHtml = `<!doctype html><html lang="ja"><meta charset="utf-8"><style>
  @font-face {
    font-family: "DotGothic16Marquee";
    src: url("https://cdn.jsdelivr.net/fontsource/fonts/dotgothic16@latest/japanese-400-normal.woff2") format("woff2");
    font-weight: 400;
    font-style: normal;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1400px;
    height: 560px;
    overflow: hidden;
    background: #141a30;
    color: #e8eaf6;
    font-family: "Segoe UI", "BIZ UDPGothic", "Yu Gothic UI", "Meiryo", sans-serif;
    position: relative;
  }
  .bg {
    position: absolute;
    inset: 0;
    background:
      radial-gradient(circle at 12% 20%, rgba(255, 138, 101, 0.2), transparent 44%),
      radial-gradient(circle at 82% 78%, rgba(127, 224, 200, 0.18), transparent 46%),
      radial-gradient(circle at 58% 12%, rgba(169, 184, 255, 0.16), transparent 42%),
      linear-gradient(130deg, #0f1527 0%, #161f3b 52%, #11182c 100%);
  }
  .grid {
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(rgba(169, 184, 255, 0.05) 1px, transparent 1px),
      linear-gradient(90deg, rgba(169, 184, 255, 0.05) 1px, transparent 1px);
    background-size: 36px 36px;
  }
  .layout {
    position: relative;
    z-index: 1;
    width: 100%;
    height: 100%;
    padding: 54px 72px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 52px;
  }
  .left { width: 640px; display: flex; flex-direction: column; gap: 22px; }
  .brand { display: flex; align-items: center; gap: 16px; }
  .brand-icon {
    width: 68px;
    height: 68px;
    border-radius: 17px;
    padding: 3px;
    background: linear-gradient(135deg, rgba(255, 138, 101, 0.65), rgba(127, 224, 200, 0.4));
    box-shadow: 0 10px 26px rgba(0, 0, 0, 0.4);
  }
  .brand-icon-inner {
    width: 100%;
    height: 100%;
    border-radius: 14px;
    background: #141a30;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .brand-icon-inner img { width: 74px; height: 74px; display: block; }
  .wordmark { font-size: 40px; font-weight: 800; letter-spacing: -0.03em; line-height: 1; }
  .wordmark .accent { color: #ff8a65; }
  .headline { font-size: 48px; font-weight: 800; line-height: 1.24; letter-spacing: -0.02em; color: #f4f6ff; }
  .headline .mint { color: #7fe0c8; }
  .sub { font-size: 19px; line-height: 1.65; color: #c2cae6; }
  .pills { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 4px; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 9px;
    padding: 10px 18px;
    border-radius: 999px;
    background: rgba(44, 52, 88, 0.78);
    border: 1px solid rgba(169, 184, 255, 0.28);
    font-size: 15px;
    font-weight: 700;
    color: #e8eaf6;
  }
  .pill .dot { width: 9px; height: 9px; border-radius: 50%; }
  .right { width: 564px; height: 440px; position: relative; }
  .card {
    position: absolute;
    border-radius: 18px;
    background: rgba(24, 31, 56, 0.94);
    border: 1px solid rgba(169, 184, 255, 0.24);
    box-shadow: 0 24px 54px rgba(4, 7, 18, 0.55);
    overflow: hidden;
  }
  .card-term {
    top: 8px;
    right: 0;
    width: 492px;
    padding: 20px 24px 24px;
    background: #101524;
    border-color: rgba(127, 224, 200, 0.34);
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 14px;
    font-size: 12px;
    color: #9ba8cc;
    font-family: Consolas, monospace;
  }
  .dots { display: flex; gap: 6px; }
  .dots span { width: 9px; height: 9px; border-radius: 50%; display: block; }
  .tag-mono {
    padding: 3px 10px;
    border-radius: 999px;
    background: rgba(24, 88, 103, 0.75);
    border: 1px solid rgba(127, 224, 200, 0.45);
    color: #7fe0c8;
    font-family: "Segoe UI", "BIZ UDPGothic", sans-serif;
    font-weight: 700;
    font-size: 12px;
  }
  .term-cmd { font-family: Consolas, monospace; font-size: 14px; color: #ff8a65; margin-bottom: 8px; }
  .term-en { font-family: Consolas, monospace; font-size: 14px; color: #9aa7c9; margin-bottom: 10px; }
  .term-ja {
    padding-left: 14px;
    border-left: 3px solid #7fe0c8;
    font-family: "DotGothic16Marquee", Consolas, monospace;
    font-size: 18px;
    line-height: 1.55;
    color: #e8f7f3;
  }
  .card-bilingual {
    bottom: 6px;
    left: 0;
    width: 500px;
    padding: 22px 26px;
    background: linear-gradient(160deg, rgba(35, 44, 78, 0.96), rgba(24, 31, 56, 0.96));
    border-color: rgba(255, 138, 101, 0.36);
  }
  .bi-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
  .bi-modes {
    display: inline-flex;
    border-radius: 8px;
    overflow: hidden;
    border: 1px solid rgba(169, 184, 255, 0.25);
    font-size: 12px;
    font-weight: 700;
  }
  .bi-modes span { padding: 4px 11px; color: #b8c0e0; background: rgba(20, 26, 48, 0.7); }
  .bi-modes .active { background: #ff8a65; color: #141a30; }
  .bi-badge { font-size: 12px; font-weight: 700; color: #a9b8ff; }
  .bi-src {
    padding-left: 14px;
    border-left: 3px solid #ff8a65;
    font-size: 15px;
    color: #d6dcf5;
    line-height: 1.55;
    margin-bottom: 12px;
  }
  .bi-dst {
    padding-left: 14px;
    border-left: 3px solid #7fe0c8;
    font-size: 17px;
    font-weight: 700;
    color: #ffffff;
    line-height: 1.6;
  }
</style>
<body>
  <div class="bg"></div>
  <div class="grid"></div>
  <div class="layout">
    <div class="left">
      <div class="brand">
        <div class="brand-icon"><div class="brand-icon-inner"><img src="${iconDataUri}" alt=""></div></div>
        <div class="wordmark">Mocking<span class="accent">word</span></div>
      </div>
      <h1 class="headline">Webページ・PDFを<br><span class="mint">PC内で日本語に翻訳</span></h1>
      <p class="sub">翻訳モデルを端末内で実行。ページ翻訳・対訳表示・PDF翻訳・選択範囲の翻訳を、外部サーバーへ文章を送らずに行えます。</p>
      <div class="pills">
        <span class="pill"><span class="dot" style="background:#ff8a65"></span>外部送信なし</span>
        <span class="pill"><span class="dot" style="background:#7fe0c8"></span>元の書体を維持</span>
        <span class="pill"><span class="dot" style="background:#a9b8ff"></span>WebGPU / Windows高速化</span>
      </div>
    </div>
    <div class="right">
      <div class="card card-term">
        <div class="card-head">
          <div class="dots">
            <span style="background:#ff8a65"></span>
            <span style="background:#7fe0c8"></span>
            <span style="background:#a9b8ff"></span>
          </div>
          <span class="tag-mono">等幅 → DotGothic16 自動適用</span>
        </div>
        <div class="term-cmd">$ kestrel check --offline</div>
        <div class="term-en">Run local checks without leaving the terminal.</div>
        <div class="term-ja">ターミナルを離れずにローカル検証を実行します。</div>
      </div>
      <div class="card card-bilingual">
        <div class="bi-head">
          <div class="bi-modes">
            <span>訳文</span><span>原文</span><span class="active">対訳</span>
          </div>
          <span class="bi-badge">0.8B / 2B モデル切替</span>
        </div>
        <div class="bi-src">PDF documents keep their original layout, links, and bookmarks after translation.</div>
        <div class="bi-dst">PDFはレイアウト・リンク・しおりを残したまま翻訳・保存できます。</div>
      </div>
    </div>
  </div>
</body></html>`;

let b;
let samplePdfBuffer = null;
const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/sample-guide.pdf')) {
    if (!samplePdfBuffer) {
      res.writeHead(404);
      res.end('PDF not ready');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': samplePdfBuffer.length });
    res.end(samplePdfBuffer);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(req.url?.startsWith('/terminal') ? terminalHtml : articleHtml);
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const sampleUrl = `${baseUrl}/`;
const terminalUrl = `${baseUrl}/terminal`;
const samplePdfUrl = `${baseUrl}/sample-guide.pdf`;

async function viewport(session, { width = 1280, height = 800, scheme = 'light' } = {}) {
  await b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, session);
  await b.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: scheme },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ],
  }, session);
}

async function captureBase64(session) {
  const { data } = await b.send('Page.captureScreenshot', { format: 'png' }, session);
  return `data:image/png;base64,${data}`;
}

async function renderHtmlShot(artSession, artTargetId, html, outName, { width = 1280, height = 800, waitFont = null } = {}) {
  await b.send('Target.activateTarget', { targetId: artTargetId });
  await b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, artSession);
  await b.eval(artSession, `document.open();document.write(${JSON.stringify(html)});document.close();`);
  if (waitFont) {
    await b.waitFor(
      () => b.eval(artSession, `document.fonts.ready.then(() => [...document.fonts].some(f => f.family.includes(${JSON.stringify(waitFont)}) && f.status === 'loaded'))`),
      10000,
      200,
    );
  }
  await b.eval(artSession, `Promise.all([...document.images].map(i => i.complete ? null : new Promise(r => { i.onload = i.onerror = r; })))`);
  await sleep(250);
  await b.screenshot(artSession, path.join(images, outName));
}

try {
  // 古い連番スクリーンショットを片付けて、常に5枚構成を保つ。
  for (const old of fs.readdirSync(images)) {
    if (/^0\d-.*\.png$/.test(old)) fs.unlinkSync(path.join(images, old));
  }

  b = await launch({ port: 9352, width: 1440, height: 900 });
  const art = await b.open('about:blank', 100);
  await generateIcons(b, art.session);
  await enableModelCache(b, { models: ['0.8B'] });
  await b.eval(b.ext, `chrome.storage.sync.set({debugLog:false,mode:'both',theme:'light',pageFonts:{enabled:true,sans:'noto-sans-jp',mono:'dotgothic16',serif:'noto-serif-jp',rounded:'line-seed-jp'}})`);
  console.log('Preparing model');
  const warm = await message(b, { type: 'translate-one', text: 'Welcome to the city.' });
  if (!warm?.ok) throw new Error(JSON.stringify(warm));
  b.modelCache.assertUsed();

  // 架空PDFを生成（Page.printToPDF で本物のレイアウト・リンク付きPDFを作成）
  await b.eval(art.session, `document.open();document.write(${JSON.stringify(pdfSourceHtml)});document.close();`);
  await sleep(200);
  const { data: pdfB64 } = await b.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true }, art.session);
  samplePdfBuffer = Buffer.from(pdfB64, 'base64');

  // ---- 01: ページ翻訳・対訳表示 ----
  const page = await b.open(sampleUrl);
  await viewport(page.session, { width: 1192, height: 636, scheme: 'light' });
  const pageTabId = await tabIdOf(b, page.targetId);
  await message(b, { type: 'page-action', tabId: pageTabId, action: 'both' });
  if (!await b.waitFor(() => b.eval(page.session, `document.querySelectorAll('.plamo-tr').length>=4`), 90000)) {
    throw new Error('Page translation did not complete');
  }
  await sleep(1000);
  const pageShot = await captureBase64(page.session);
  await renderHtmlShot(
    art.session,
    art.targetId,
    buildSlideHtml({
      step: '01',
      category: 'ページ翻訳',
      accent: '#ff8a65',
      title: 'Webページをローカル翻訳、対訳・原文を即切替',
      desc: '見えている範囲から順に翻訳。文章を選択して吹き出し翻訳・右クリック翻訳もできます。',
      pills: [
        { color: '#ff8a65', label: '外部送信なし' },
        { color: '#7fe0c8', label: '選択翻訳にも対応' },
      ],
      bodyHtml: `<img class="full" src="${pageShot}" alt="">`,
    }),
    '01-page-translation.png',
  );

  // ---- 02: 日本語フォント自動切替（ターミナル感を維持） ----
  const term = await b.open(terminalUrl);
  await viewport(term.session, { width: 872, height: 636, scheme: 'dark' });
  const termTabId = await tabIdOf(b, term.targetId);
  await message(b, { type: 'page-action', tabId: termTabId, action: 'trans' });
  if (!await b.waitFor(() => b.eval(term.session, `document.querySelectorAll('.plamo-tr').length>=5 && document.querySelectorAll('[data-plamo-orig="done"]').length>=5`), 90000)) {
    throw new Error('Terminal page translation did not complete');
  }
  const monoFontLoaded = await b.waitFor(() => b.eval(term.session, `[...document.fonts].some(f => f.family.includes('MockingwordFont-mono') && f.status === 'loaded')`), 15000, 250);
  console.log('Terminal mono font loaded:', monoFontLoaded);
  await sleep(1000);
  const termShot = await captureBase64(term.session);
  await renderHtmlShot(
    art.session,
    art.targetId,
    buildSlideHtml({
      step: '02',
      category: '日本語フォント自動切替',
      accent: '#7fe0c8',
      title: '元の書体に合わせてターミナル感をそのまま維持',
      desc: 'ページの書体を4系統に自動分類し、日本語文字だけに指定フォントを適用。英数字やコマンドは元の欧文フォントのまま残ります。',
      pills: [
        { color: '#7fe0c8', label: '4系統を自動分類' },
        { color: '#a9b8ff', label: '好みの書体へ変更可' },
      ],
      bodyHtml: `<div class="split">
        <div class="split-main"><img src="${termShot}" alt=""></div>
        <div class="split-side">
          <div>
            <div class="side-title">系統ごとのフォント設定</div>
            <div class="side-note">サイトの雰囲気を崩さず日本語化できます。設定の「見た目・フォント」から変更可能です。</div>
            <div class="font-list">
              <div class="font-row hi">
                <div class="font-cat">等幅（ターミナル・コード）</div>
                <div class="font-name">DotGothic16</div>
              </div>
              <div class="font-row">
                <div class="font-cat">サンセリフ（一般・UI）</div>
                <div class="font-name">Noto Sans JP</div>
              </div>
              <div class="font-row">
                <div class="font-cat">明朝（記事・セリフ）</div>
                <div class="font-name">Noto Serif JP</div>
              </div>
              <div class="font-row">
                <div class="font-cat">丸ゴシック（柔らかい書体）</div>
                <div class="font-name">LINE Seed JP</div>
              </div>
            </div>
          </div>
          <div class="side-foot">等幅には DotGothic16 のほか、マルモニカ・M PLUS 1 Code なども選べます。</div>
        </div>
      </div>`,
    }),
    '02-page-fonts.png',
  );

  // ---- 03: PDF翻訳（レイアウト・リンク維持＆保存） ----
  const pdfPage = await b.open(`chrome-extension://${b.extensionId}/ui/pdf.html?src=${encodeURIComponent(samplePdfUrl)}`);
  await viewport(pdfPage.session, { width: 1192, height: 636, scheme: 'light' });
  if (!await b.waitFor(() => b.eval(pdfPage.session, `Boolean(document.querySelector('#start') && !document.querySelector('#start').disabled)`), 30000, 200)) {
    throw new Error('PDF viewer did not become ready');
  }
  // 見出しサイドバーを閉じて、PDFページ本体を中央に広く見せる
  await b.eval(pdfPage.session, `if (!document.querySelector('#outline')?.hidden) document.querySelector('#outline-toggle')?.click()`);
  await b.eval(pdfPage.session, `document.querySelector('#start').click()`);
  if (!await b.waitFor(() => b.eval(pdfPage.session, `Boolean(document.querySelector('#save') && !document.querySelector('#save').hidden && document.querySelector('#stop')?.hidden)`), 120000, 400)) {
    const st = await b.eval(pdfPage.session, `document.querySelector('#status')?.textContent`);
    throw new Error(`PDF translation did not complete (status=${st})`);
  }
  await sleep(1000);
  const pdfShot = await captureBase64(pdfPage.session);
  await renderHtmlShot(
    art.session,
    art.targetId,
    buildSlideHtml({
      step: '03',
      category: 'PDF翻訳',
      accent: '#a9b8ff',
      title: 'PDFのレイアウト・リンクを残したまま翻訳して保存',
      desc: 'ブラウザーで開いたPDFも手元のPDFもPC内で翻訳。訳し終えたPDFはそのまま保存できます。',
      pills: [
        { color: '#a9b8ff', label: 'レイアウト維持' },
        { color: '#7fe0c8', label: 'PDF保存に対応' },
      ],
      bodyHtml: `<img class="full" src="${pdfShot}" alt="">`,
    }),
    '03-pdf-translation.png',
  );

  // ---- 04: テキスト翻訳（53言語・ライト＆ダーク両対応） ----
  const text = await b.open(`chrome-extension://${b.extensionId}/ui/translate.html`);
  await viewport(text.session, { width: 920, height: 530, scheme: 'light' });
  await b.eval(text.session, `document.querySelector('#input').value=${JSON.stringify('The library opens at nine in the morning.\nPlease return your books before the end of the week.\nIf you need more time, you can renew them online.')};document.querySelector('#input').dispatchEvent(new Event('input'));document.querySelector('#translate').click()`);
  if (!await b.waitFor(() => b.eval(text.session, `!document.querySelector('#output').classList.contains('placeholder')&&!document.querySelector('#foot').textContent.includes('翻訳中')`), 90000)) {
    throw new Error('Text translation did not complete');
  }
  await b.eval(text.session, `document.activeElement?.blur()`);
  await sleep(300);
  const textLightShot = await captureBase64(text.session);

  // ---- 05: 設定画面（ライト）を先に撮影（ネイティブ実行・折りたたみセクションまで1画面に収める） ----
  const settings = await b.open(`chrome-extension://${b.extensionId}/ui/options.html`);
  await viewport(settings.session, { width: 1192, height: 636, scheme: 'light' });
  await b.eval(settings.session, `window.scrollTo(0, 320)`);
  await sleep(300);
  const settingsShot = await captureBase64(settings.session);

  // テーマをダークへ切り替えてテキスト翻訳（ダーク）を撮影
  await b.eval(settings.session, `(()=>{const s=document.querySelector('#theme');s.value='dark';s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  if (!await b.waitFor(() => b.eval(text.session, `document.documentElement.dataset.mwTheme==='dark'`), 5000, 100)) {
    throw new Error('Theme did not update');
  }
  await b.send('Target.activateTarget', { targetId: text.targetId });
  await sleep(300);
  const textDarkShot = await captureBase64(text.session);

  await renderHtmlShot(
    art.session,
    art.targetId,
    buildSlideHtml({
      step: '04',
      category: 'テキスト翻訳とテーマ',
      accent: '#ff8a65',
      title: '53言語のテキスト翻訳、ライト・ダーク両対応',
      desc: '貼り付けた文章をPC内で翻訳。文体（です・ます／だ・である）と2つの画面テーマを切り替えられます。',
      pills: [
        { color: '#ff8a65', label: '53言語に対応' },
        { color: '#7fe0c8', label: '文体・テーマ切替' },
      ],
      bodyHtml: `<div class="dual-stage">
        <span class="theme-tag tag-light">ライト（さえずりの紙）</span>
        <span class="theme-tag tag-dark">ダーク（夜の鳥）</span>
        <div class="shot-card shot-light"><img src="${textLightShot}" alt=""></div>
        <div class="shot-card shot-dark"><img src="${textDarkShot}" alt=""></div>
      </div>`,
    }),
    '04-text-translation.png',
  );

  await renderHtmlShot(
    art.session,
    art.targetId,
    buildSlideHtml({
      step: '05',
      category: '設定と高速化',
      accent: '#7fe0c8',
      title: '用途に合わせてモデル切替、Windowsネイティブ高速化',
      desc: '0.8B / 2Bモデルの切り替えや、Windows向けヘルパーによる高速化に対応。未導入時はブラウザー内で自動翻訳します。',
      pills: [
        { color: '#ff8a65', label: '0.8B / 2B 切替' },
        { color: '#a9b8ff', label: 'WebGPU / Windows高速化' },
      ],
      bodyHtml: `<img class="full" src="${settingsShot}" alt="">`,
    }),
    '05-settings-native.png',
  );

  // 小さいプロモーションタイル（440×280）
  await renderHtmlShot(art.session, art.targetId, promoHtml, 'promo-440x280.png', { width: 440, height: 280 });

  // マーキープロモーションタイル（1400×560）
  await renderHtmlShot(art.session, art.targetId, marqueeHtml, 'marquee-1400x560.png', {
    width: 1400,
    height: 560,
    waitFont: 'DotGothic16Marquee',
  });

  fs.copyFileSync(path.join(root, 'extension/icons/icon128.png'), path.join(images, 'store-icon-128.png'));
  const version = await b.send('Browser.getVersion');
  console.log(JSON.stringify({ browser: version.product, extension: b.extensionId, shots: images, monoFontLoaded }));
} finally {
  if (b) {
    await b.send('Browser.close').catch(() => {});
    await b.close();
  }
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
