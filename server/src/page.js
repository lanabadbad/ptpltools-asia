// Local dashboard / map page for the relay.
//
//   GET  /                     dashboard (radar, creature list, auto capture / auto eat)
//   GET  /ui/<asset>           local UI art downloaded from mumu-petitplanet.com
//   GET  /api/state            counters + creatures + radar + auto state (JSON)
//   POST /api/auto-capture     { enabled, intervalMs? } -> { autoCapture }
//   POST /api/auto-eat         { enabled } -> { autoEat }
//   POST /api/auto-cook        { enabled?, intervalMs?, forget? } -> { autoCook }
//
// Served on http://127.0.0.1:<httpPort>/ (loopback only).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize } from './proto.js';

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'ui');
const UI_MIME = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const PAGE = `<!doctype html>
<html lang='en'>
<head>
<meta charset='utf-8'>
<meta name='viewport' content='width=device-width, initial-scale=1'>
<title>Petit Planet · Local Relay</title>
<link rel='icon' type='image/png' href='/ui/app-192.png'>
<style>
  :root {
    color-scheme: light;
    --ink: #4a3a2a;
    --ink-soft: #7c6a55;
    --paper: #f4ead8;
    --paper-2: #fffaf0;
    --paper-3: #f3e7d0;
    --brown: #5e4a32;
    --line: #d8c6a4;
    --teal: #25695c;
    --mint: #8fd0c4;
    --coral: #f29c8b;
    --yellow: #f5c451;
    --lav: #b0a8e6;
    --shadow: #cdb992;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    color: var(--ink);
    font: 14px/1.45 "Segoe UI", system-ui, -apple-system, sans-serif;
    background-color: #e7d8b8;
    background-image:
      radial-gradient(circle at 1px 1px, rgba(94, 74, 50, .11) 1px, transparent 1.5px),
      linear-gradient(180deg, #f8f0e2 0%, #eee1c8 65%, #e7d8b8 100%);
    background-size: 19px 19px, 100% 100%;
  }
  .topbar {
    max-width: 1460px;
    margin: 0 auto;
    padding: 18px 20px 0;
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
    background: var(--paper-2);
    border: 2px solid var(--brown);
    border-radius: 20px;
    padding: 8px 18px 8px 10px;
    box-shadow: 4px 4px 0 var(--shadow);
    transform: rotate(-.45deg);
  }
  .brand img {
    width: 54px;
    height: 54px;
    border-radius: 14px;
    border: 2px solid var(--brown);
    box-shadow: 2px 2px 0 var(--shadow);
    background: var(--lav);
    display: block;
  }
  .brand h1 {
    margin: 0;
    font-size: 21px;
    line-height: 1.1;
    font-weight: 800;
    letter-spacing: .01em;
    color: var(--brown);
  }
  .brand .tagline {
    margin-top: 3px;
    font-size: 11px;
    letter-spacing: .09em;
    text-transform: uppercase;
    color: var(--ink-soft);
    font-weight: 700;
  }
  .top-right {
    margin-left: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  #uid { display: none; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 700;
    border: 2px solid #9bc8b9;
    background: #e9f5ef;
    color: var(--teal);
    box-shadow: 2px 2px 0 rgba(94, 74, 50, .13);
  }
  .pill.uid {
    border-color: #d8c6a4;
    background: #fff6e3;
    color: var(--ink-soft);
  }
  .pill.err {
    border-color: #e4a69b;
    background: #fdeae5;
    color: #a04433;
  }
  .pill .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    box-shadow: 0 0 0 3px rgba(37, 105, 92, .13);
  }
  .postcard {
    display: none;
    height: 76px;
    border: 2px solid var(--brown);
    border-radius: 12px;
    object-fit: cover;
    box-shadow: 3px 3px 0 var(--shadow);
    transform: rotate(1.1deg);
    background: var(--paper-3);
  }
  main {
    max-width: 1460px;
    margin: 0 auto;
    padding: 18px 20px 32px;
    display: grid;
    grid-template-columns: minmax(350px, 470px) minmax(0, 1fr);
    gap: 18px;
    align-items: start;
  }
  .col { min-width: 0; }
  .card {
    background: var(--paper-2);
    border: 2px solid var(--brown);
    border-radius: 20px;
    padding: 14px 16px 15px;
    box-shadow: 4px 4px 0 var(--shadow);
  }
  .card + .card { margin-top: 18px; }
  .card-head {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 11px;
  }
  .card-head img {
    width: 36px;
    height: 36px;
    border-radius: 11px;
    border: 2px solid var(--brown);
    box-shadow: 2px 2px 0 var(--shadow);
    background: var(--paper-3);
    flex: none;
  }
  .card-head h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 800;
    letter-spacing: .02em;
    color: var(--brown);
  }
  .card-head .sub { margin-left: auto; }
  .sub {
    font-size: 11.5px;
    color: var(--ink-soft);
    line-height: 1.4;
    word-break: break-word;
  }
  .empty { color: #9b886c; font-size: 12px; padding: 10px 0; text-align: center; }
  .err { color: #b04b36; }
  .radar-shell {
    background: #173c3a;
    border: 2px solid var(--brown);
    border-radius: 16px;
    padding: 7px;
    box-shadow: inset 0 0 0 2px rgba(143, 208, 196, .18);
  }
  #radar {
    display: block;
    width: 100%;
    max-width: 460px;
    aspect-ratio: 1;
    margin: 0 auto;
    border-radius: 11px;
    background: #173c3a;
  }
  .radar-note { margin-top: 8px; text-align: center; }
  .capture-scroll { max-height: 520px; }
  .cap-badge {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 800;
    white-space: nowrap;
  }
  .cap-ok { color: #1f5f52; background: #d9f0e6; border: 1px solid #a5d8c5; }
  .cap-fail { color: #8d3320; background: #f8ddd4; border: 1px solid #e6b3a2; }
  .cap-line { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .cap-icon {
    width: 26px;
    height: 26px;
    object-fit: contain;
    flex: none;
    image-rendering: auto;
  }
  .cap-text { font-weight: 600; }
  .cap-shiny {
    color: #e6ad00;
    text-shadow: 0 0 5px rgba(255, 216, 64, .85), 0 0 12px rgba(255, 200, 0, .45);
    animation: cap-glitter 1.6s ease-in-out infinite alternate;
  }
  @keyframes cap-glitter {
    from { filter: brightness(1); }
    to { filter: brightness(1.35); }
  }
  .inline-icon {
    width: 22px;
    height: 22px;
    object-fit: contain;
    vertical-align: -6px;
    margin: 0 3px;
  }
  .tool {
    background: #fcf5e7;
    border: 2px solid #e0cfaf;
    border-radius: 15px;
    padding: 10px 12px 11px;
  }
  .tool + .tool { margin-top: 10px; }
  .tool-head { display: flex; align-items: center; gap: 10px; }
  .tool-head img {
    width: 42px;
    height: 42px;
    border-radius: 12px;
    border: 2px solid var(--brown);
    box-shadow: 2px 2px 0 var(--shadow);
    background: var(--paper-3);
    flex: none;
  }
  .tool-title { flex: 1; min-width: 0; }
  .tool-title strong {
    display: block;
    font-size: 13.5px;
    font-weight: 800;
    color: var(--brown);
  }
  .tool-title span {
    display: block;
    font-size: 11px;
    color: var(--ink-soft);
    line-height: 1.3;
    margin-top: 1px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 9px;
  }
  .field {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    font-weight: 700;
    color: var(--ink-soft);
  }
  .chk {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11.5px;
    font-weight: 700;
    color: var(--ink-soft);
    background: #fffdf6;
    border: 2px solid #d4c19c;
    border-radius: 10px;
    padding: 4px 8px;
    cursor: pointer;
  }
  .chk input { margin: 0; }
  input[type=number], select {
    background: #fffdf6;
    color: var(--ink);
    border: 2px solid #d4c19c;
    border-radius: 10px;
    padding: 5px 8px;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    outline: none;
  }
  input[type=number] { width: 86px; }
  select { max-width: 170px; }
  input[type=number]:focus, select:focus {
    border-color: #8a7357;
    box-shadow: 0 0 0 3px rgba(143, 208, 196, .38);
  }
  .btn {
    background: var(--mint);
    color: #1f3f39;
    border: 2px solid var(--brown);
    border-radius: 12px;
    padding: 6px 12px;
    font: inherit;
    font-size: 12px;
    font-weight: 800;
    cursor: pointer;
    box-shadow: 0 3px 0 #b7a27b;
    transition: transform .08s ease, box-shadow .08s ease, filter .08s ease;
  }
  .btn:hover { filter: brightness(1.04); }
  .btn:active { transform: translateY(2px); box-shadow: 0 1px 0 #b7a27b; }
  .btn.coral { background: var(--coral); color: #4b2a22; }
  .btn.cream { background: #fff1cf; color: var(--brown); }
  .btn.on { background: #8fc47a; color: #24351c; }
  .switch {
    position: relative;
    width: 46px;
    height: 25px;
    flex: none;
    display: inline-block;
  }
  .switch input { opacity: 0; width: 0; height: 0; position: absolute; }
  .slider {
    position: absolute;
    inset: 0;
    background: #e3d3b0;
    border: 2px solid #b9a57f;
    border-radius: 999px;
    cursor: pointer;
    transition: .15s;
    box-shadow: inset 0 2px 0 rgba(94, 74, 50, .08);
  }
  .slider:before {
    content: '';
    position: absolute;
    width: 17px;
    height: 17px;
    left: 2px;
    top: 2px;
    background: #fffaf0;
    border-radius: 50%;
    box-shadow: 1px 1px 0 #b7a27b;
    transition: .15s;
  }
  .switch input:checked + .slider { background: var(--mint); border-color: #5e8f85; }
  .switch input:checked + .slider:before { transform: translateX(21px); }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .stat {
    background: #f7edd9;
    border: 2px solid #e2d1b0;
    border-radius: 13px;
    padding: 8px 10px;
    min-width: 0;
  }
  .stat .k {
    font-size: 10px;
    letter-spacing: .06em;
    text-transform: uppercase;
    color: #8d7a63;
    font-weight: 700;
  }
  .stat .v {
    font-size: 17px;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
    color: var(--brown);
    overflow-wrap: anywhere;
  }
  .stat .v.on { color: var(--teal); }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td {
    text-align: left;
    padding: 5px 7px;
    vertical-align: top;
  }
  th {
    color: #8d7a63;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: .06em;
    font-weight: 800;
    border-bottom: 2px solid #e1d0ae;
    position: sticky;
    top: 0;
    background: var(--paper-2);
    z-index: 1;
  }
  td { border-bottom: 1px dashed #e5d7bc; color: var(--ink); }
  tbody tr:hover td { background: #fbf1dd; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  code {
    color: #7a4f35;
    background: #f3e6cc;
    border: 1px solid #e0cfae;
    border-radius: 6px;
    padding: 1px 6px;
    font-size: 11px;
  }
  .frames, .scroll { overflow: auto; scrollbar-color: #cdb992 transparent; }
  .frames { max-height: 40vh; font-family: "Cascadia Mono", Consolas, monospace; font-size: 11px; }
  .scroll { max-height: 44vh; }
  .scroll.short { max-height: 22vh; }
  .ft-list { overflow: visible; }
  .ft-list table { width: 100%; }
  .kind-fish { color: #2f879b; font-weight: 700; }
  .kind-insect { color: #b27812; font-weight: 700; }
  .kind-shore { color: #c2623a; font-weight: 700; }
  .kind-shell { color: #6d61b8; font-weight: 700; }
.kind-archpor { color: #25695c; font-weight: 700; }
.rarity-1 { color: #8a7a66; font-weight: 700; }
.rarity-2 { color: #7a5bc7; font-weight: 700; }
.rarity-3 { color: #c79316; font-weight: 700; }
.btn.row-btn { padding: 3px 8px; font-size: 12px; border-radius: 7px; width: auto; }
  @media (max-width: 980px) {
    main { grid-template-columns: 1fr; }
    .postcard { display: none; }
    .top-right { margin-left: 0; }
  }
  @media (max-width: 560px) {
    .topbar, main { padding-left: 12px; padding-right: 12px; }
    .brand h1 { font-size: 18px; }
    .grid { grid-template-columns: 1fr 1fr; }
  }
</style>
<body>
<header class='topbar'>
  <div class='brand'>
    <img src='/ui/menu-planet.webp' alt=''>
    <div>
      <h1>Petit Planet</h1>
      <div class='tagline'>Local Relay · Live Packet Radar</div>
    </div>
  </div>
  <div class='top-right'>
    <span class='pill' id='conn'><span class='dot'></span><span id='connText'>Connecting...</span></span>
    <span class='pill uid' id='uid'>UID -</span>
    <img class='postcard' src='/ui/x-starry.webp' alt=''>
  </div>
</header>
<main>
  <div class='col'>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-automation.png' alt=''>
        <h2>Automation</h2>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-creature.webp' alt=''>
          <div class='tool-title'>
            <strong>Auto Capture</strong>
            <span>Captures nearby creatures in a pipeline and automatically probes the server's maximum safe rate</span>
          </div>
          <label class='switch'><input type='checkbox' id='autoCapture'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>Initial interval (ms)
            <input type='number' id='autoInterval' min='10' max='1500' step='5' value='45'>
          </label>
          <label class='field'>Pipeline concurrency
            <input type='number' id='autoDepth' min='1' max='3' step='1' value='2'>
          </label>
          <label class='field' style='flex-direction:row;align-items:center;gap:8px'>
            <input type='checkbox' id='autoSkipOneStar'> <span>Skip 1-star creatures</span>
          </label>
        </div>
        <div class='sub' id='autoCaptureState'>Disabled</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-island.webp' alt=''>
          <div class='tool-title'>
            <strong>Auto Chop Trees</strong>
            <span>Automatically teleport near targets (2 m stand-off, 350 ms settling), chop nearby targets within 6.5 m, collect wood, and restore your position when finished</span>
          </div>
        </div>
        <div class='row'>
          <label class='field'>Max. trees (0 = all)
            <input type='number' id='chopMaxTrees' min='0' max='10000' step='1' value='0'>
          </label>
          <label class='field'>Max. hits per tree
            <input type='number' id='chopMaxHits' min='1' max='30' step='1' value='4'>
          </label>
          <label class='field'>Search radius (m)
            <input type='number' id='chopRangeM' min='5' max='500' step='5' value='120' style='width:76px'>
          </label>
          <label class='field'>Direct gather range (m)
            <input type='number' id='chopGatherRangeM' min='1' max='30' step='0.5' value='6.5' style='width:66px'>
          </label>
          <label class='field' style='flex-direction:row;align-items:center;gap:4px'>
            <input type='checkbox' id='chopTeleport' checked> <span>Teleport to gather</span>
          </label>
          <button class='btn' id='chopStartBtn'>Start Chopping</button>
          <button class='btn cream' id='chopStopBtn'>Stop</button>
        </div>
        <div class='sub' id='chopState'>Idle</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-travel.png' alt=''>
          <div class='tool-title'>
            <strong>Auto Mining</strong>
            <span>Uses a pickaxe for regular ore and automatically switches to a shovel for meteorite ore (39009); supports teleporting near deposits and direct gathering, then restores your position</span>
          </div>
        </div>
        <div class='row'>
          <label class='field'>Max. deposits (0 = all)
            <input type='number' id='mineMaxOres' min='0' max='10000' step='1' value='0'>
          </label>
          <label class='field'>Max. hits per deposit
            <input type='number' id='mineMaxHits' min='1' max='30' step='1' value='6'>
          </label>
          <label class='field'>Search radius (m)
            <input type='number' id='mineRangeM' min='5' max='500' step='5' value='120' style='width:76px'>
          </label>
          <label class='field'>Direct gather range (m)
            <input type='number' id='mineGatherRangeM' min='1' max='30' step='0.5' value='6.5' style='width:66px'>
          </label>
          <label class='field' style='flex-direction:row;align-items:center;gap:4px'>
            <input type='checkbox' id='mineTeleport' checked> <span>Teleport to gather</span>
          </label>
          <label class='field' style='flex-direction:row;align-items:center;gap:4px'>
            <input type='checkbox' id='mineOnlyMeteorite'> <span>Meteorite ore only</span>
          </label>
          <button class='btn' id='mineStartBtn'>Start Mining</button>
          <button class='btn cream' id='mineStopBtn'>Stop</button>
        </div>
        <div class='sub' id='mineState'>Idle</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-automation.png' alt=''>
          <div class='tool-title'>
            <strong>Meteor Events</strong>
            <span>Flying stars = catch with a bug net (net 236) · Drifting stars = pick up from the ground (0x03af)</span>
          </div>
        </div>
        <div class='row' style='flex-direction:column;align-items:flex-start;gap:6px'>
          <label style='display:inline-flex;align-items:center;gap:8px;font-size:13px'>
            <input type='checkbox' id='starCatchFlying'> <span>Catch flying stars</span>
          </label>
          <label style='display:inline-flex;align-items:center;gap:8px;font-size:13px'>
            <input type='checkbox' id='starPickDrifting'> <span>Pick up drifting stars</span>
          </label>
          <label class='field' style='margin-top:4px'>Effect radius (m, max. 500)
            <input type='number' id='starRangeM' min='1' max='500' step='1' value='120' style='width:90px'>
          </label>
        </div>
        <div class='sub' id='starEventsStateText'>Disabled</div>
      </div>
      <div class='tool' style='display:none'>
        <div class='tool-head'>
          <img src='/ui/app-season.webp' alt=''>
          <div class='tool-title'>
            <strong>Auto Refresh Scene</strong>
            <span>Reload the current scene in place using cmd 5026 (without a loading screen), or switch to and from helper scene 10030</span>
          </div>
          <label class='switch'><input type='checkbox' id='autoRefresh'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>Mode
            <select id='refreshMode'>
              <option value='resync'>Resync current scene in place</option>
              <option value='switch'>Switch to/from scene 10030</option>
            </select>
          </label>
          <label class='field'>Empty-scene delay (ms)
            <input type='number' id='refreshDelay' min='500' max='15000' step='100' value='2000'>
          </label>
        </div>
        <div class='row'>
          <button class='btn' id='refreshNow'>Refresh Scene Now</button>
          <button class='btn coral' id='resyncNow'>Resync Now</button>
        </div>
        <div class='sub' id='autoRefreshState'>Disabled</div>
      </div>
      <div class='tool' style='display:none'>
        <div class='tool-head'>
          <img src='/ui/app-island.webp' alt=''>
          <div class='tool-title'>
            <strong>Fast 5001 Sync</strong>
            <span>Retrigger 5001 in the current scene via cmd 5026 and hide loading packets from the game; capture immediately when creatures spawn or the list arrives</span>
          </div>
          <label class='switch'><input type='checkbox' id='rapidSync'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>Interval (ms)
            <input type='number' id='rapidInterval' min='0' max='5000' step='10' value='0'>
          </label>
          <button class='btn coral' id='rapidNow'>Trigger 5001 Now</button>
        </div>
        <div class='sub' id='rapidSyncState'>Disabled</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-cook.webp' alt=''>
          <div class='tool-title'>
            <strong>Auto Cooking</strong>
            <span>Automatically maintains cooked-food stock; auto-eat prioritizes portable meal slots 0–2 (or bag food), with stamina recovery confirmation and circuit-breaker protection</span>
          </div>
        </div>
        <div class='row' style='justify-content:space-between;align-items:center'>
          <strong>Auto Cook</strong>
          <label class='switch'><input type='checkbox' id='autoCook'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>Interval (ms)
            <input type='number' id='autoCookInterval' min='200' max='15000' step='100' value='1200'>
          </label>
          <button class='btn' id='autoCookForget'>Clear Learned Recipes</button>
        </div>
        <div class='sub' id='autoCookState'>Disabled</div>
        <div class='row' style='justify-content:space-between;align-items:center;margin-top:10px;padding-top:10px;border-top:1px dashed #cdb992'>
          <strong>Auto Eat</strong>
          <label class='switch'><input type='checkbox' id='autoEat'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>Stamina ≤
            <input type='number' id='autoEatThreshold' min='0' max='50' step='1' value='5'>
          </label>
          <span class='sub' style='margin:0'>to eat</span>
        </div>
        <div class='sub' id='autoEatState'>Disabled</div>
      </div>
    </section>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-season.webp' alt=''>
        <h2>Daily Rewards</h2>
        <span class='sub' id='dailyStateText'>Ready</span>
      </div>
      <div class='sub'>Daily rewards from 12 Photon sources. Sends only packets that can be constructed, verifies each response, waits 0.35 s between requests and 1.2 s between modules. Checked modules have been verified in-game; unchecked modules learn their templates after you claim one reward manually in-game.</div>
      <div class='grid' style='margin-top:8px'>
          <div><label class='chk'><input type='checkbox' id='dly_act'> <span>Events Center</span></label><div class='sub' id='dly_hint_act'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_lomi' checked> <span>Lomi's Footprints</span></label><div class='sub' id='dly_hint_lomi'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_market' checked> <span>Starlight Market</span></label><div class='sub' id='dly_hint_market'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_chef' checked> <span>Cooking Skill Level</span></label><div class='sub' id='dly_hint_chef'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_hab'> <span>Planet Development</span></label><div class='sub' id='dly_hint_hab'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_wheel'> <span>Lucky Wheel</span></label><div class='sub' id='dly_hint_wheel'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_codex' checked> <span>World Collection</span></label><div class='sub' id='dly_hint_codex'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_mail' checked> <span>Mailbox</span></label><div class='sub' id='dly_hint_mail'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_season'> <span>Seasonal Daily Tasks</span></label><div class='sub' id='dly_hint_season'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_tree'> <span>Planet Tree</span></label><div class='sub' id='dly_hint_tree'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_express' checked> <span>Star Orders</span></label><div class='sub' id='dly_hint_express'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_stall'> <span>Stall Payments</span></label><div class='sub' id='dly_hint_stall'></div></div>
      </div>
      <div class='row'>
        <button class='btn' id='dailyStartBtn'>Claim Selected</button>
        <button class='btn cream' id='dailyStopBtn'>Stop</button>
        <button class='btn cream' id='dailyForgetBtn'>Clear Learned Samples</button>
      </div>
      <div class='sub' id='dailyResults' style='margin-top:8px'></div>
    </section>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-island.webp' alt=''>
        <h2>Auto Sell</h2>
        <span class='sub' id='autoSellState'>Ready</span>
      </div>
      <div class='sub'>Sells all sellable creatures in your bag (fish, shore creatures, shells, and insects), up to 99 per batch. Keeps crops, cooked food, and tools. Includes shiny creatures.</div>
      <div class='row'>
        <button class='btn coral' id='autoSellAllBtn'>Sell All Creatures (99 per batch)</button>
      </div>
      <div class='row' style='align-items:center;gap:8px;flex-wrap:wrap'>
        <label style='display:inline-flex;align-items:center;gap:6px;font-size:13px'><input type='checkbox' id='autoSellPeriodic'> Auto-sell every</label>
        <select id='autoSellPeriodicHours' style='padding:4px 6px;border:2px solid #d4c19c;border-radius:8px;background:#fffdf6;color:var(--ink);font:inherit;font-size:13px'>
          <option value='1'>1</option><option value='2'>2</option><option value='3'>3</option><option value='4'>4</option><option value='5'>5</option>
          <option value='6'>6</option><option value='7'>7</option><option value='8'>8</option><option value='9'>9</option><option value='10'>10</option>
        </select>
        <span class='sub' style='margin:0'>hours</span>
      </div>
      <div class='sub' id='autoSellPeriodicState'></div>
      <div class='sub' id='autoSellDetail'></div>
    </section>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-travel.png' alt=''>
        <h2>Fast Travel</h2>
        <span class='sub' id='fastTravelCount'></span>
      </div>
      <div class='sub'>Travel to a map or scene point in-game once to record it here. Rename it to enable one-click travel.</div>
      <div class='ft-list'>
        <table><thead><tr><th>Name</th><th class='num'>Point</th><th class='num'>Scene</th><th class='num'>Uses</th><th></th></tr></thead><tbody id='fastTravel'></tbody></table>
      </div>
      <div class='sub' id='fastTravelNote'></div>
    </section>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-session.png' alt=''>
        <h2>Session Status</h2>
        <span class='sub' id='keySourceText'>Key: -</span>
      </div>
      <div class='grid' id='stats'></div>
      <div class='row' style='margin-top:10px;align-items:center;gap:8px;flex-wrap:wrap'>
        <button class='btn' id='keyReloadBtn'>Reload Key File</button>
        <label class='field' style='flex-direction:row;align-items:center;gap:4px'>
          <input type='checkbox' id='keyManualLock'> <span>Lock Manual Key</span>
        </label>
      </div>
      <div class='row' style='margin-top:6px;align-items:center;gap:8px;flex-wrap:wrap'>
        <input type='file' id='keyImportFile' accept='.bin,.json,.txt,.hex,.b64,*/*' style='font-size:11.5px;max-width:230px'>
        <button class='btn' id='keyImportBtn'>Import Key</button>
      </div>
      <div class='sub' id='keyReloadState'>Supports raw .bin bytes, hex, base64, and read-key JSON. Imported keys take effect immediately and enable manual lock automatically (automatic K0 derivation and proxy updates cannot overwrite a locked key).</div>
    </section>
  </div>
  <div class='col'>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-creature.webp' alt=''>
        <h2>Live Creatures</h2>
        <span class='sub' id='creatureCount'></span>
      </div>
      <div class='row' style='align-items:center;gap:8px;flex-wrap:wrap'>
        <label class='field' style='flex-direction:row;align-items:center;gap:8px'>Rarity
          <select id='creatureRarityFilter'>
            <option value='all'>All</option>
            <option value='1'>★ (1 star)</option>
            <option value='2'>★★ (2 stars)</option>
            <option value='3'>★★★ (3 stars)</option>
            <option value='unknown'>Unknown</option>
          </select>
        </label>
        <span class='sub' id='creatureActionState'></span>
      </div>
      <div class='scroll'>
        <table>
          <thead><tr><th>Name</th><th>Category</th><th>Rarity</th><th class='num'>Config</th><th class='num'>Distance</th><th class='num'>X</th><th class='num'>Z</th><th></th></tr></thead>
          <tbody id='creatures'></tbody>
        </table>
      </div>
    </section>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-island.webp' alt=''>
        <h2>Capture Log</h2>
        <span class='sub' id='captureLogCount'></span>
      </div>
      <div class='scroll capture-scroll'>
        <table>
          <thead><tr><th>Time</th><th>Result</th><th>Creature</th><th class='num'>Config</th><th>Details</th></tr></thead>
          <tbody id='captureLog'></tbody>
        </table>
      </div>
    </section>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-debug.png' alt=''>
        <h2>Debug Mode</h2>
        <label class='switch' style='margin-left:auto'><input type='checkbox' id='debugMode'><span class='slider'></span></label>
      </div>
      <div class='sub' style='margin-bottom:10px'>Detailed logging of sync/refresh decisions, scene handshakes, packet injection and hiding, and diagnostic messages</div>
      <div class='row'>
        <label class='field' style='flex-direction:row;align-items:center;gap:8px'>
          <input type='checkbox' id='debugTrace'> <span>Trace All Packets</span>
        </label>
        <button class='btn' id='debugCopy'>Copy Debug Log</button>
        <button class='btn' id='debugClear'>Clear Logs</button>
      </div>
      <div class='sub' id='debugState'>Disabled</div>
      <div class='sub' id='debugDiagnostics'></div>
      <div class='scroll short'><table><thead><tr><th>Time</th><th>Category</th><th>Message</th></tr></thead><tbody id='debugLogs'></tbody></table></div>
    </section>
  </div>
</main>
<script>
const $ = (id) => document.getElementById(id);
const CMD_NAMES = {};
fetch('/api/cmd-names').then((r) => r.json()).then((m) => Object.assign(CMD_NAMES, m)).catch(() => {});
const STAT_KEYS = [
  ['flows', 'Flows'], ['gameFrames', 'Game Packets'], ['kcpPackets', 'KCP Packets'],
  ['kcpMessages', 'KCP Messages'], ['kcpPending', 'Pending'], ['kcpResyncs', 'Resyncs'],
  ['creatures', 'Creatures'], ['sceneEntities', 'Scene Entities'],
  ['playerName', 'Player'], ['playerUid', 'UID'], ['region', 'Region'], ['server', 'Server'], ['sceneId', 'Current Scene'],
  ['decodeErrors', 'Decode Errors'], ['opaqueSync', 'Opaque Sync'],
  ['staminaPoints', 'Stamina'], ['staminaLimit', 'Stamina Limit'], ['keySource', 'Key Source'],
];
const KEY_SOURCE_EN = { option: 'CLI option', file: 'File', traffic: 'Traffic-derived K0', manual: 'Manual Import', live: 'Live Push', none: 'No Key' };
let busyKeyMode = false;
const KIND_EN = { fish: 'Fish', insect: 'Insects', shore: 'Shore Creatures', shell: 'Shells', archpor: 'Archpor' };
const LEVEL_EN = { error: 'Error', warn: 'Warning' };
const CAT_EN = {
  tick: 'Tick', sync: 'Sync', session: 'Session', travel: 'Travel', capture: 'Capture', refresh: 'Refresh',
  scene: 'Scene', cook: 'Cooking', sell: 'Sell', water: 'Water', eat: 'Eating', gather: 'Gather',
  inject: 'Inject', frame: 'Packet', debug: 'Debug', relay: 'Relay', attack: 'Attack', key: 'Key', star: 'Star', chop: 'Chop', mine: 'Mine', job: 'Job',
};
const PHASE_EN = { next: 'Finding target', swing: 'Swinging', wait: 'Waiting', collect: 'Collecting drops', done: 'Done', idle: 'Idle' };
const REASON_EN = { done: 'Done', cancelled: 'Stopped manually', 'no-injector': 'No injector', 'no-stamina': 'Out of stamina' };
const CAP_STATUS_EN = { success: 'Captured', rejected: 'Rejected', 'stamina-empty': 'Out of stamina', timeout: 'Timed out', evicted: 'Gone', failed: 'Failed' };
const MSG_EN = {
  'disabled': 'Disabled', 'enabled': 'Enabled', 'idle': 'Idle', 'done': 'Done', 'off': 'Disabled', 'on': 'Enabled',
  'cancelled': 'Stopped manually', 'no-stamina': 'Out of stamina', 'no-injector': 'No injector', 'no such job running': 'No matching job is running',
  'stamina is 0 (retcode 145) - Auto capture disabled': 'Stamina is 0 (retcode 145); auto capture disabled',
  'attack rejected retcode 145 (stamina is 0) - Auto capture disabled': 'Attack rejected: stamina is 0 (retcode 145); auto capture disabled',
  'attack rejected retcode 145': 'Attack rejected (retcode 145: insufficient stamina)',
  'no PlayEateReq seen yet (eat a food item once)': 'No eating request template learned yet (eat one food manually first)',
  'no eat template learned yet': 'No eating packet template learned yet',
  'ingredient list unknown for this recipe (cook it once manually to learn it)': 'Ingredients for this recipe are unknown (cook it manually once to learn them)',
  'cook result timeout': 'Cooking result timed out', 'eat result timeout': 'Eating result timed out',
  'waiting for current scene': 'Waiting for current scene information', 'scene is loading, try again in a moment': 'Scene is loading; try again shortly',
  'scene is still loading': 'Scene is still loading', 'scene refresh busy': 'Scene refresh is busy', 'no injector': 'No injector',
  'cooldown': 'Cooling down', 'scene loading': 'Scene is loading', 'waiting for stamina packet': 'Waiting for stamina packet',
  'unknown point': 'Unknown point', 'unknown fast-travel point': 'Unknown fast-travel point',
  'enabled must be boolean': 'enabled must be a boolean', 'decoder not ready': 'Decoder is not ready',
  'guid must be numeric': 'guid must be numeric', 'hours must be between 1 and 10': 'hours must be between 1 and 10',
  'mode must be resync or switch': 'mode must be resync or switch', 'skipOneStar must be boolean': 'skipOneStar must be a boolean',
  'pointId required': 'pointId is required', 'capture failed': 'Capture failed', 'could not start chop job': 'Could not start chopping job',
  'could not start mining job': 'Could not start mining job', 'no decoder': 'No decoder',
  'unknown creature guid': 'Unknown creature guid', 'capture already in flight for this creature': 'A capture request is already in progress for this creature',
  'no valid capture template (catch one creature manually first)': 'No valid capture template (catch one creature manually first)',
  'capture cooldown (500ms)': 'Capture cooldown (500 ms)', 'could not send capture request': 'Could not send capture request',
  'quantity must be an integer between 1 and 50': 'Quantity must be an integer between 1 and 50', 'pick a food first': 'Select a food first',
  'unknown food recipe': 'Unknown recipe', 'already cooking': 'Already cooking', 'recipe id unknown': 'Recipe ID is unknown',
  'no stove found; cook one dish manually once so the tool learns your stove': 'No stove found (cook one dish manually so the tool can learn its location)',
  'invalid stove guid': 'Invalid stove guid', 'auto sell already running': 'Auto-sell is already running',
  'another tree/mining job is already running': 'Another chopping/mining job is already running', 'no player GUID/position yet; enter the world first': 'Player GUID/position is not available yet; enter the game world first',
  'no trees in the current scene': 'No trees in the current scene', 'no ore deposits in the current scene': 'No ore deposits in the current scene',
  'unknown fast-travel point': 'Unknown fast-travel point', 'unknown learn category': 'Unknown gathering-learning category', 'scene not known yet': 'Current scene is not known yet',
  'no return request for scene': 'No scene return request learned yet', 'no scene refresh request learned yet': 'No scene refresh request learned yet',
  'eat rejected (601): re-setting the food slot': 'Eating rejected (601): resetting the food slot',
  'auto eat paused for 60s after 2 unconfirmed eats': 'Auto-eat paused for 60 seconds after two unconfirmed meals',
  'eat did not raise stamina (+3 within 3s); trying another food': 'Eating did not restore stamina (+3 within 3 seconds); trying another food',
  'account changed - cleared cached bag': 'Account changed; cached bag cleared',
  'bag is empty (waiting for bag sync)': 'Bag is empty (waiting for bag sync)',
  'no shop NPC known yet; visit a shop/market or sell one item manually once so the tool learns the NPC': 'No shop NPC recorded yet; visit a shop or sell one item manually to teach the tool the NPC',
  'stamina is 0 (retcode 145) - flying-star catch disabled': 'Stamina is 0 (retcode 145); flying-star capture disabled',
};
function enMsg(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  const s = String(raw);
  if (MSG_EN[s]) return MSG_EN[s];
  const chineseFallbacks = [
    ['尚无玩家坐标，请先进入游戏世界', 'Player position is not available yet; enter the game world first'],
    ['已有砍树/挖矿任务正在运行', 'Another chopping or mining job is already running'],
    ['领取请求超时', 'Reward claim request timed out'],
    ['飞件箱暂无待领附件（可能已全部领取）', 'No unclaimed mailbox attachments (they may all have been claimed)'],
    ['获取星订单数据超时', 'Timed out while retrieving Star Orders data'],
    ['暂无可领收藏奖励', 'No collection rewards are available to claim'],
    ['未收到万象收藏状态（请先打开一次万象收藏页）', 'Collection status not received (open the collection page once first)'],
    ['未学到模板（请在游戏里手动领一次该模块奖励，自动记录后即可回放）', 'No template learned yet (claim this module reward manually once in-game)'],
    ['已取消', 'Cancelled'], ['完成', 'Done'], ['失败', 'Failed']
  ];
  for (const [zh, en] of chineseFallbacks) if (s.includes(zh)) return s.replace(zh, en);

  if (REASON_EN[s]) return REASON_EN[s];
  let t = s;
  let m;
  if ((m = t.match(/^missing ingredient (.+) for portion ([0-9]+)$/))) return 'Portion ' + m[2] + '  is missing ingredient ' + enIngredient(m[1]);
  if ((m = t.match(/^missing ingredient config ([0-9]+) x([0-9]+) for portion ([0-9]+)$/))) return 'Portion ' + m[3] + '  is missing ingredient config ' + m[1] + ' x' + m[2];
  if ((m = t.match(/^eat retcode ([0-9]+)$/))) return 'Eating rejected (error code ' + m[1] + ')';
  if ((m = t.match(/^quickbar set rejected retcode ([0-9]+)$/))) return 'Quickbar update rejected (error code ' + m[1] + ')';
  if ((m = t.match(/^attack rejected retcode ([0-9]+) (.+)$/))) return 'Capture attack rejected (error code ' + m[1] + '): ' + enMsg(m[2]);
  if ((m = t.match(/^attack rejected retcode ([0-9]+)$/))) return 'Capture attack rejected (error code ' + m[1] + ')';
  if ((m = t.match(/^rate-limited retcode ([0-9]+) [(]cmd ([0-9]+)[)]; backoff ([0-9]+)ms$/))) return 'Rate limited (error code ' + m[1] + ', cmd ' + m[2] + '); backing off for ' + m[3] + 'ms';
  if ((m = t.match(/^no reward packet after ([0-9]+)ms [(]attack accepted[)]$/))) return 'No reward packet received ' + m[1] + ' ms after the attack was accepted';
  if ((m = t.match(/^no reward packet after ([0-9]+)ms$/))) return 'No reward packet received ' + m[1] + ' ms after sending';
  if ((m = t.match(/^removed after ([0-9]+) unanswered attempts .*$/))) return 'Removed after ' + m[1] + ' unanswered attempts (entity no longer exists on server)';
  if ((m = t.match(/^config ([0-9]+) · rpc (.*)$/))) return 'Config ' + m[1] + ' · rpc ' + m[2];
  if ((m = t.match(/^rate-limited [(]retcode ([0-9]+)[)]; governor now ([0-9]+)ms, depth ([0-9]+)$/))) return 'Rate limited (retcode ' + m[1] + '); current interval ' + m[2] + ' ms, concurrency ' + m[3];
  if ((m = t.match(/^sell rate-limited [(]retcode ([0-9]+), cmd ([0-9]+)[)]$/))) return 'Sell rate limited (retcode ' + m[1] + ', cmd ' + m[2] + ')';
  if ((m = t.match(/^(?:flying-star catch|drifting-star pickup) rejected retcode ([0-9]+)$/))) return 'Meteor event request rejected (retcode ' + m[1] + ')';
  if ((m = t.match(/^item rejected retcode ([0-9]+) [(](.+)[)]$/))) return 'Item rejected (retcode ' + m[1] + '): ' + m[2];
  if ((m = t.match(/^sell rejected retcode ([0-9]+) [(](.+)[)]$/))) return 'Sell rejected (retcode ' + m[1] + '): ' + m[2];
  if ((m = t.match(/^sell response timeout [(](.+)[)]$/))) return 'Sell response timed out: ' + m[1];
  if (t.indexOf('unknown fast-travel point ') === 0) return 'Unknown fast-travel point ' + t.slice(25);
  if (t.indexOf('unknown creature guid ') === 0) return 'Unknown creature guid ' + t.slice(21);
  t = t.replace('stamina is 0 (retcode 145)', 'Stamina is 0 (retcode 145)');
  t = t.replace(' - Auto capture disabled', '; auto capture disabled');
  t = t.replace('sell response timeout', 'Sell response timed out');
  t = t.replace('stopped after ', 'Stopped after repeated failures: ');
  t = t.replace(' failures: ', ' failures: ');
  t = t.replace('retcode', 'retcode');
  return t;
}
const ING_SLOT_EN = { 'fish': 'Fish', 'freshwater fish': 'Freshwater Fish', 'saltwater fish': 'Saltwater Fish', 'shellfish': 'Shellfish', 'shell': 'Shellfish', 'seafood': 'Seafood', 'shrimp': 'Shrimp', 'crab': 'Crab', 'lobster': 'Lobster', 'sea urchin': 'Sea Urchin', 'insect': 'Insects', 'mushroom': 'Mushrooms', 'mushrooms': 'Mushrooms', 'vegetable': 'Vegetables', 'vegetables': 'Vegetables', 'fruit': 'Fruit', 'fruits': 'Fruit', 'flower': 'Flowers', 'flowers': 'Flowers', 'meat': 'Meat', 'egg': 'Egg', 'eggs': 'Egg', 'milk': 'Milk', 'grains': 'Grains', 'grain': 'Grains', 'wheat': 'Wheat', 'rice': 'Rice', 'meat dish': 'Meat Dish', 'vegetable meat dish': 'Vegetable/Meat Dish', 'apple': 'Apple', 'avocado': 'Avocado', 'bamboo shoot': 'Bamboo Shoot', 'blue fruit': 'Blue Fruit', 'blueberry': 'Blueberry', 'cabbage': 'Cabbage', 'cactus fruit': 'Cactus Fruit', 'carrot': 'Carrot', 'corn': 'Corn', 'cucumber': 'Cucumber', 'dragon fruit': 'Dragon Fruit', 'eggplant': 'Eggplant', 'garlic': 'Garlic', 'green fruit': 'Green Fruit', 'green vegetable': 'Green Vegetables', 'mango': 'Mango', 'melon': 'Melon', 'passion fruit': 'Passion Fruit', 'pepper': 'Pepper', 'pineapple': 'Pineapple', 'plum': 'Plum', 'potato': 'Potato', 'red fruit': 'Red Fruit', 'red vegetable': 'Red Vegetables', 'strawberry': 'Strawberry', 'tomato': 'Tomato', 'yellow fruit': 'Yellow Fruit', 'yellow vegetable': 'Yellow Vegetables', 'herb': 'Herbs', 'herbs': 'Herbs', 'starch': 'Starches', 'seaweed': 'Seaweed' };
function enIngredient(label) {
  let s = String(label || '');
  s = s.replace('(Rare)', ' (Rare)').replace('(Stellar)', ' (Stellar)').replace('(Uncommon)', ' (Uncommon)');
  const parts = s.split(' + ').map((part) => {
    const alts = part.split(' / ').map((a) => { const k = a.trim().toLowerCase(); return ING_SLOT_EN[k] || a.trim(); });
    return alts.join(' / ');
  });
  return parts.join(' + ');
}
function onOff(v) { return v ? 'Enabled' : 'Disabled'; }
let busyCapture = false, busyEat = false, busyCook = false, busyRefresh = false, busyRapid = false, busyDebug = false, busyGather = false, busyWater = false, busyLearn = false, busyAutoSell = false, busyAutoSellPeriodic = false, lastState = null;
let audioCtx = null;
let captureLogSeen = false;
const shinyLogKeys = new Set();
function ensureAudioCtx() {
  try {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    if (!audioCtx) audioCtx = new Ctor();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  } catch { return null; }
}
function playShineSound() {
  const ctx = ensureAudioCtx();
  if (!ctx) return;
  try {
    const t0 = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.value = 0.035;
    master.connect(ctx.destination);
    const notes = [[1568, 0, 0.45], [2093, 0.07, 0.5], [2637, 0.14, 0.55], [3136, 0.22, 0.42]];
    for (const [freq, delay, dur] of notes) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t0 + delay);
      g.gain.setValueAtTime(0.0001, t0 + delay);
      g.gain.exponentialRampToValueAtTime(0.75, t0 + delay + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + dur);
      osc.connect(g);
      g.connect(master);
      osc.start(t0 + delay);
      osc.stop(t0 + delay + dur + 0.03);
    }
  } catch { /* audio unavailable */ }
}
window.addEventListener('pointerdown', () => { ensureAudioCtx(); }, { passive: true });
window.addEventListener('keydown', () => { ensureAudioCtx(); }, { passive: true });
function fmt(v) { return v === null || v === undefined ? '-' : String(v); }
function escHtml(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function rarityStars(n) {
  const k = Number(n);
  if (!Number.isFinite(k) || k <= 0) return '';
  return '★'.repeat(Math.max(1, Math.min(5, Math.round(k))));
}
function foodChipHtml(info, configId) {
  if (info && (info.name || info.nameZh)) {
    const icon = info.icon ? '<img class="inline-icon" src="/ui/food/' + encodeURIComponent(info.icon) + '" alt="">' : '';
    return icon + '<strong>' + escHtml(info.name || info.nameZh) + '</strong>';
  }
  return configId !== null && configId !== undefined ? escHtml(configId) : '';
}
function render(st) {
  const stats = $('stats');
  stats.innerHTML = '';
  if ($('keySourceText')) {
    const ksrc = st.counters.keySource || 'none';
    const klen = Number(st.counters.keyLength) || 0;
    $('keySourceText').textContent = 'Key: ' + (KEY_SOURCE_EN[ksrc] || ksrc) + (klen ? ' (' + klen + 'B)' : '') + (st.counters.manualKeyLock ? ' · Locked' : '');
  }
  if (!busyKeyMode && $('keyManualLock')) $('keyManualLock').checked = st.counters.manualKeyLock === true;
  for (const [key, label] of STAT_KEYS) {
    const value = key === 'keySource' ? (KEY_SOURCE_EN[st.counters[key]] || st.counters[key] || 'No Key') : st.counters[key];
    const div = document.createElement('div');
    div.className = 'stat';
    div.innerHTML = '<div class="k"></div><div class="v"></div>';
    div.firstChild.textContent = label;
    div.lastChild.textContent = fmt(value);
    if (value === true || (typeof value === 'number' && value > 0)) div.lastChild.classList.add('on');
    stats.appendChild(div);
  }
  renderCreatures(st.creatures || []);
  renderAuto(st);
  renderChopState(st.autoChop || {});
  renderMiningState(st.autoMining || {});
  renderStarEvents(st.starEvents || {});
  renderCaptureLog(st.captureLog || []);
  renderFastTravel(st.fastTravel || { points: [] });
  renderDailyClaim(st.dailyClaim);
}
const DAILY_KEYS = ['act', 'lomi', 'market', 'chef', 'hab', 'wheel', 'codex', 'mail', 'season', 'tree', 'express', 'stall'];
function renderDailyClaim(d) {
  if (!d) return;
  let st = 'Ready';
  if (d.finishedAt) st = 'Last completed at ' + new Date(d.finishedAt).toLocaleTimeString();
  if (d.running) st = 'Running: ' + (d.currentLabel || d.current || '');
  $('dailyStateText').textContent = st;
  if ($('dailyStartBtn')) $('dailyStartBtn').disabled = d.running === true;
  if ($('dailyStopBtn')) $('dailyStopBtn').disabled = d.running !== true;
  if (Array.isArray(d.sources)) {
    for (const src of d.sources) {
      const hint = $('dly_hint_' + src.key);
      if (hint) {
        if (src.builtin) hint.textContent = 'Built-in verified';
        else hint.textContent = src.learnedSamples > 0 ? ('Learned samples: ' + src.learnedSamples + '') : 'Claim once manually to learn';
      }
    }
  }
  const box = $('dailyResults');
  if (box) {
    box.innerHTML = '';
    if (Array.isArray(d.sources)) {
      const withRes = d.sources.filter((src) => src.result);
      for (const src of withRes) {
        const div = document.createElement('div');
        const r = src.result;
        div.textContent = '· ' + src.label + ': ' + (r.note || (r.ok ? 'Done' : '-')) + (r.status === 'running' ? ' (running)' : '');
        box.appendChild(div);
      }
    }
  }
}
async function runDailyClaimRequest(body) {
  try {
    const data = await post('/api/daily-claim', body);
    if (data && data.dailyClaim) {
      if (lastState) lastState.dailyClaim = data.dailyClaim;
      renderDailyClaim(data.dailyClaim);
    }
  } catch (e) {
    $('dailyStateText').textContent = 'Error: ' + e.message;
  }
}
if ($('dailyStartBtn')) $('dailyStartBtn').addEventListener('click', () => {
  const keys = DAILY_KEYS.filter((k) => { const el = $('dly_' + k); return el && el.checked; });
  runDailyClaimRequest({ start: true, sources: keys });
});
if ($('dailyStopBtn')) $('dailyStopBtn').addEventListener('click', () => { runDailyClaimRequest({ stop: true }); });
if ($('dailyForgetBtn')) $('dailyForgetBtn').addEventListener('click', () => { runDailyClaimRequest({ forgetSamples: true }); });
function renderFastTravel(ft) {
  const tb = $('fastTravel');
  if (!tb) return;
  tb.innerHTML = '';
  const points = ft.points || [];
  $('fastTravelCount').textContent = points.length ? (points.length + ' saved point(s)') : '';
  if (!points.length) {
    tb.innerHTML = '<tr><td colspan="5" class="empty">No fast-travel points recorded yet. Travel once in-game to save a point</td></tr>';
    return;
  }
  for (const p of points) {
    const labelText = p.label || ('Point ' + p.pointId);
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td class="num"></td><td class="num"></td><td class="num"></td><td class="row"></td>';
    tr.children[0].textContent = labelText;
    tr.children[1].textContent = String(p.pointId);
    tr.children[2].textContent = p.sceneId !== null && p.sceneId !== undefined ? String(p.sceneId) : '?';
    tr.children[3].textContent = String(p.count || 0);
    const actions = tr.children[4];
    const go = document.createElement('button');
    go.className = 'btn';
    go.textContent = 'Travel';
    go.addEventListener('click', async () => {
      const note = $('fastTravelNote');
      if (note) note.textContent = 'Traveling to ' + labelText + '...';
      try {
        await post('/api/fast-travel', { pointId: p.pointId });
        if (note) note.textContent = 'Traveled to ' + labelText;
      } catch (err) {
        if (note) note.textContent = 'Travel failed: ' + enMsg(err.message);
      }
    });
    actions.appendChild(go);
    const rename = document.createElement('button');
    rename.className = 'btn';
    rename.textContent = 'Rename';
    rename.addEventListener('click', async () => {
      const label = prompt('Point ' + p.pointId + (p.sceneId !== null && p.sceneId !== undefined ? ' (Scene ' + p.sceneId + ')' : '') + ' name', p.label || '');
      if (label === null) return;
      try { await post('/api/fast-travel-label', { pointId: p.pointId, label }); } catch { /* ignore */ }
    });
    actions.appendChild(rename);
    const del = document.createElement('button');
    del.className = 'btn';
    del.textContent = 'Delete';
    del.addEventListener('click', async () => {
      if (!confirm('Delete fast-travel point "' + labelText + '"?')) return;
      try {
        const data = await post('/api/fast-travel-delete', { pointId: p.pointId });
        const note = $('fastTravelNote');
        if (note) note.textContent = 'Deleted ' + labelText;
        if (lastState && data && data.fastTravel) lastState.fastTravel = data.fastTravel;
        renderFastTravel(data.fastTravel || { points: [] });
      } catch (err) {
        const note = $('fastTravelNote');
        if (note) note.textContent = 'Delete failed: ' + enMsg(err.message);
      }
    });
    actions.appendChild(del);
    tb.appendChild(tr);
  }
}
let lastCreaturesDomKey = '';
function renderCreatures(list) {
  list = Array.isArray(list) ? list : [];
  const filterEl = $('creatureRarityFilter');
  const filter = filterEl ? filterEl.value : 'all';
  const filtered = filter === 'all' ? list : list.filter((c) => {
    const r = c.rarity === null || c.rarity === undefined ? null : Number(c.rarity);
    if (filter === 'unknown') return r === null;
    return r === Number(filter);
  });
  let countText = '';
  if (filtered.length === list.length) { if (list.length) countText = '(' + list.length + ')'; }
  else countText = '(' + filtered.length + '/' + list.length + ')';
  $('creatureCount').textContent = countText;
  const tb = $('creatures');
  // G.4 cache exception / F.2: skip rebuilding up to 120 rows when inputs unchanged.
  let domKey = filter + '|' + list.length + '|' + filtered.length + ':';
  for (const c of filtered.slice(0, 120)) {
    domKey += c.guid + ':' + (c.name || c.nameZh) + ':' + c.rarity + ':' + c.kind + ':' + c.configId + ':' + (c.distance === null || c.distance === undefined ? '-' : c.distance.toFixed(1)) + ':' + (c.x === null ? '-' : c.x) + ':' + (c.z === null ? '-' : c.z) + ',';
  }
  if (domKey === lastCreaturesDomKey) return;
  lastCreaturesDomKey = domKey;
  tb.innerHTML = '';
  if (!list.length) {
    tb.innerHTML = '<tr><td colspan="8" class="empty">No creature data yet (SelfEnterSceneNotify / cmd 5001 has not been received)</td></tr>';
    return;
  }
  if (!filtered.length) {
    tb.innerHTML = '<tr><td colspan="8" class="empty">No creatures match this rarity filter</td></tr>';
    return;
  }
  for (const c of filtered.slice(0, 120)) {
    const dispName = c.name || c.nameZh || ('#' + c.guid);
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td></td><td></td><td class="num"></td><td class="num"></td><td class="num"></td><td class="num"></td><td></td>';
    tr.children[0].textContent = dispName;
    tr.children[1].textContent = KIND_EN[c.kind] || c.kind || '';
    tr.children[1].className = 'kind-' + (c.kind || 'unknown');
    tr.children[2].textContent = rarityStars(c.rarity) || '-';
    tr.children[2].className = 'rarity-' + (c.rarity || 'unknown');
    tr.children[3].textContent = String(c.configId);
    tr.children[4].textContent = c.distance === null || c.distance === undefined ? '-' : c.distance.toFixed(1);
    tr.children[5].textContent = c.x === null ? '-' : Number(c.x).toFixed(1);
    tr.children[6].textContent = c.z === null ? '-' : Number(c.z).toFixed(1);
    const btn = document.createElement('button');
    btn.className = 'btn row-btn';
    btn.textContent = 'Capture';
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      $('creatureActionState').textContent = 'Capturing ' + dispName + '...';
      try {
        const data = await post('/api/capture', { guid: c.guid });
        const cap = data && data.capture ? data.capture : {};
        const capName = c.name || cap.name || c.nameZh || dispName;
        $('creatureActionState').textContent = 'Capture request sent: ' + capName + (cap.rpcId !== null && cap.rpcId !== undefined ? ' (rpc ' + cap.rpcId + ')' : '');
      } catch (e) {
        $('creatureActionState').textContent = 'Capture failed: ' + enMsg(e.message);
        btn.disabled = false;
      }
    });
    tr.children[7].appendChild(btn);
    tb.appendChild(tr);
  }
}
function renderChopState(j) {
  if (!$('chopState')) return;
  const parts = [];
  if (j.active) {
    const tName = j.target ? (j.target.name || j.target.nameZh || ('#' + j.target.guid)) : '';
    parts.push('Running: ' + (PHASE_EN[j.phase] || j.phase || '') + (tName ? ' · ' + tName : ''));
  } else if (j.lastRun) {
    parts.push('Last: ' + (REASON_EN[j.lastRun.reason] || j.lastRun.reason || '') + ' · Completed ' + (j.trees || 0) + '/' + (j.planned || 0) + ' trees');
  } else parts.push('Idle');
  parts.push('Hits: ' + (j.hits || 0));
  if (j.picks) parts.push('Picked up: ' + j.picks);
  if (j.refused) parts.push('Rejected: ' + j.refused);
  if (j.skippedFar) parts.push('Skipped (out of range): ' + j.skippedFar);
  if (j.teleports) parts.push('Teleport reports: ' + j.teleports);
  const rangeLabel = j.teleport ? 'Within search range ' : 'Nearby ';
  let rangeVal = j.inRange || 0;
  if (j.teleport && j.inSeek !== undefined) rangeVal = j.inSeek;
  else if (!j.teleport && j.inGather !== undefined) rangeVal = j.inGather;
  parts.push(rangeLabel + rangeVal + ' / Total ' + (j.treesLive || 0) + ' trees');
  if (j.templateF2) parts.push('Template f2=' + j.templateF2 + (j.templateLearned ? ' (learned)' : ' (default)'));
  if (j.lastError) parts.push(enMsg(j.lastError));
  $('chopState').textContent = parts.join(' · ');
  $('chopStartBtn').disabled = j.active === true;
  $('chopStopBtn').disabled = j.active !== true;
}
function renderMiningState(j) {
  if (!$('mineState')) return;
  const parts = [];
  if (j.active) {
    const t = j.target;
    let toolLabel = '';
    if (t) toolLabel = t.tool === 5628 ? 'Shovel' : 'Pickaxe';
    parts.push('Running: ' + (PHASE_EN[j.phase] || j.phase || '') + (t ? ' · ' + (t.name || t.nameZh || ('#' + t.guid)) + ' (' + toolLabel + ')' : ''));
  } else if (j.lastRun) {
    parts.push('Last: ' + (REASON_EN[j.lastRun.reason] || j.lastRun.reason || '') + ' · Mined ' + (j.ores || 0) + '/' + (j.planned || 0));
  } else parts.push('Idle');
  parts.push('Hits: ' + (j.hits || 0));
  if (j.picks) parts.push('Picked up: ' + j.picks);
  if (j.gains) parts.push('Gained directly: ' + j.gains);
  if (j.refused) parts.push('Rejected: ' + j.refused);
  if (j.skippedFar) parts.push('Skipped (out of range): ' + j.skippedFar);
  if (j.teleports) parts.push('Teleport reports: ' + j.teleports);
  const rangeLabel = j.teleport ? 'Within search range ' : 'Nearby ';
  let rangeVal = j.inRange || 0;
  if (j.teleport && j.inSeek !== undefined) rangeVal = j.inSeek;
  else if (!j.teleport && j.inGather !== undefined) rangeVal = j.inGather;
  parts.push(rangeLabel + rangeVal + ' / Total deposits ' + (j.oresLive || 0) + ' deposits (meteorite ore: ' + (j.meteoriteLive || 0) + ')'  + (j.onlyMeteorite ? ' [meteorite only]' : ''));
  if (j.templateF2) parts.push('Template f2=' + j.templateF2 + (j.templateLearned ? ' (learned)' : ' (default)'));
  if (j.lastError) parts.push(enMsg(j.lastError));
  $('mineState').textContent = parts.join(' · ');
  $('mineStartBtn').disabled = j.active === true;
  $('mineStopBtn').disabled = j.active !== true;
}
let busyStarEvents = false;
function renderStarEvents(s) {
  if (!$('starEventsStateText')) return;
  if (!busyStarEvents) {
    $('starCatchFlying').checked = s.catchShootingStar === true;
    $('starPickDrifting').checked = s.pickDriftingStar === true;
    if ($('starRangeM') && s.rangeM !== undefined) $('starRangeM').value = String(s.rangeM);
  }
  const parts = [];
  parts.push('Flying-star capture: ' + onOff(s.catchShootingStar));
  parts.push('Drifting-star pickup: ' + onOff(s.pickDriftingStar));
  parts.push('Stars caught: ' + (s.caught || 0));
  parts.push('Picked up: ' + (s.picked || 0));
  if (s.refused) parts.push('Rejected: ' + s.refused);
  parts.push('Flying stars: ' + (s.flyingStarsLive || 0) + ' · Drifting stars: ' + (s.driftingStarsLive || 0));
  if (s.lastError) parts.push(enMsg(s.lastError));
  $('starEventsStateText').textContent = parts.join(' · ');
}
function renderAuto(st) {
  const ac = st.autoCapture || {};
  const ae = st.autoEat || {};
  const ak = st.autoCook || {};
  if (!busyCapture) {
    $('autoCapture').checked = ac.enabled === true;
    if ($('autoSkipOneStar')) $('autoSkipOneStar').checked = ac.skipOneStar === true;
    if (ac.governorMs) $('autoInterval').value = String(ac.governorMs);
    if (ac.depth) $('autoDepth').value = String(ac.depth);
  }
  const positioned = Array.isArray(st.creatures) ? st.creatures.filter((c) => c.x !== null && c.z !== null).length : 0;
  let s = 'Disabled';
  if (ac.enabled) {
    if (ac.currentTarget) s = 'Capturing ' + (ac.currentTarget.name || ac.currentTarget.nameZh || ac.currentTarget.guid);
    else if (positioned) s = 'Waiting for a target to appear';
    else s = 'Waiting for a target (no creature coordinates yet)';
  }
  s += ' · Captured: ' + (ac.captured || 0);
  if (ac.governorMs) s += ' · Interval ' + ac.governorMs + ' ms · Concurrency ' + (ac.depth || 1) + (ac.inFlight ? ' (in progress: ' + ac.inFlight + ')' : '');
  if (ac.skipOneStar) s += ' · Skip 1-star creatures';
  if (ac.failed) s += ' · Failed: ' + ac.failed;
  if (ac.rateLimited) s += ' · Rate limited: ' + ac.rateLimited;
  if (ac.lastError) s += ' · ' + enMsg(ac.lastError);
  $('autoCaptureState').textContent = s;
  const ar = st.autoRefresh || {};
  if (!busyRefresh) {
    $('autoRefresh').checked = ar.enabled === true;
    if (ar.mode === 'switch' || ar.mode === 'resync') $('refreshMode').value = ar.mode;
    if (ar.delayMs) $('refreshDelay').value = String(ar.delayMs);
  }
  let r = ar.enabled === false ? 'Disabled' : 'Enabled';
  r += ' · ' + (ar.mode === 'resync' ? 'Resync current scene in place' : 'Switch to/from scene 10030');
  if (ar.phase && ar.phase !== 'idle') r += ' · ' + (PHASE_EN[ar.phase] || ar.phase);
  r += ' · Refreshed: ' + (ar.completed || 0);
  if (ar.failures) r += ' · Failed: ' + ar.failures;
  if (ar.targetScene !== null && ar.targetScene !== undefined) r += ' · Scene ' + ar.targetScene;
  if (ar.auxScene !== null && ar.auxScene !== undefined) r += ' / Helper scene ' + ar.auxScene;
  if (ar.mode === 'resync') r += ' · Same-scene sync cmd ' + (ar.syncCmd || 5026);
  if (ar.mode === 'resync' && ar.hasResync === false) r += ' · Waiting for current scene';
  if (ar.lastError) r += ' · ' + enMsg(ar.lastError);
  $('autoRefreshState').textContent = r;
  if (!busyEat) { $('autoEat').checked = ae.enabled === true; if ($('autoEatThreshold') && ae.threshold !== undefined) $('autoEatThreshold').value = String(ae.threshold); }
  let e = ae.enabled ? 'Enabled' : 'Disabled';
  e += ' · Meals eaten: ' + (ae.fed || 0) + ' times';
  if (ae.staminaPoints !== null && ae.staminaPoints !== undefined) e += ' · Stamina ' + ae.staminaPoints + (ae.staminaLimit ? '/' + ae.staminaLimit : '');
  if (ae.food) {
    const foodLabel = foodChipHtml(ae.foodInfo, ae.food.configId);
    e += ' · Food ' + (foodLabel || escHtml(ae.food.guid || ae.food.configId));
  }
  if (ae.knownFoods !== undefined) e += ' · Available foods: ' + ae.knownFoods;
  if (ae.offUntil && ae.offUntil > Date.now()) e += ' · Circuit breaker paused: ' + Math.ceil((ae.offUntil - Date.now()) / 1000) + 's';
  if (ae.lastError) e += ' · ' + escHtml(enMsg(ae.lastError));
  $('autoEatState').innerHTML = e;
  if (!busyCook) {
    $('autoCook').checked = ak.enabled === true;
    if (ak.intervalMs) $('autoCookInterval').value = String(ak.intervalMs);
  }
  let k = ak.enabled ? 'Enabled' : 'Disabled';
  if (ak.learned) {
    const recipeLabel = foodChipHtml(ak.recipeInfo, ak.recipeId) || escHtml(ak.recipeId);
    k += ' · Recipe ' + recipeLabel + ' · cmd ' + escHtml(ak.cmd);
    k += ' · Per cycle: ' + (ak.portionCount || 1) + ' portions';
    k += ' · Ingredients: ' + (ak.ingredientCount || 0) + ' types';
    if (ak.targetFoodConfigId) {
      const mealLabel = foodChipHtml(ak.mealInfo, ak.targetFoodConfigId) || escHtml(ak.targetFoodConfigId);
      k += ' · Dish ' + mealLabel + ' (bag: ' + (ak.bagFoodCount || 0) + ')';
    }
    if (ak.sceneId && ak.currentSceneId && ak.sceneId !== ak.currentSceneId) {
      k += ' · Waiting to enter stove scene ' + escHtml(ak.sceneId);
    } else if (ak.stoveDistance !== null && ak.stoveDistance !== undefined && ak.stoveDistance > 15) {
      k += ' · Move closer to the stove (current distance: ' + ak.stoveDistance + ' m)';
    }
    k += ' · Cooked: ' + (ak.completed || 0);
    if (ak.attempts) k += ' / Attempts: ' + ak.attempts;
    if (ak.pending) k += ' · Cooking: ' + (ak.pendingMs || 0) + 'ms';
    if (ak.failures) k += ' · Failed: ' + ak.failures;
  } else {
    k += ' · Cook once manually to learn the recipe';
  }
  if (ak.lastError) k += ' · ' + escHtml(enMsg(ak.lastError));
  $('autoCookState').innerHTML = k;
  const asl = st.autoSell || {};
  let asTxt = 'Ready';
  if (asl.running) {
    if (asl.current) {
      asTxt = 'Selling ' + escHtml(asl.current.name || asl.current.nameZh) + ' ' + (asl.current.sold || 0) + '/' + (asl.current.total || 0);
      if (asl.queueLength) asTxt += ' · Queue remaining: ' + asl.queueLength;
    } else {
      asTxt = 'Starting...';
    }
    if (asl.soldUnits) asTxt += ' · Sold: ' + asl.soldUnits + ' creatures (' + (asl.batches || 0) + ' batches)';
    if (asl.pending) asTxt += ' · Waiting for server response';
  } else if (asl.last) {
    asTxt = escHtml(enMsg(asl.last.detail || (asl.last.ok ? 'Done' : 'Failed')));
  } else if (asl.hasNpc === false) {
    asTxt = 'No shop NPC recorded yet (visit a shop or sell one item manually)';
  }
  $('autoSellState').innerHTML = asTxt;
  if (!busyAutoSellPeriodic) {
    $('autoSellPeriodic').checked = asl.periodicEnabled === true;
    if (asl.periodicHours) $('autoSellPeriodicHours').value = String(asl.periodicHours);
  }
  let ps = 'Scheduled auto-sell: Disabled';
  if (asl.periodicEnabled) {
    ps = 'Scheduled auto-sell: every ' + (asl.periodicHours || 1) + ' hours';
    if (asl.periodicNextInMs) {
      const mins = Math.max(1, Math.ceil(asl.periodicNextInMs / 60000));
      ps += ' · Next run in ' + (mins >= 60 ? Math.floor(mins / 60) + ' h ' + (mins % 60) + ' min' : mins + ' min');
    }
    if (asl.periodicLastRunAt) ps += ' · Last run: ' + new Date(asl.periodicLastRunAt).toLocaleTimeString();
    if (asl.periodicLastError) ps += ' · ' + escHtml(enMsg(asl.periodicLastError));
  }
  $('autoSellPeriodicState').textContent = ps;
  let asDetail = '';
  if (asl.hasNpc === false) asDetail = 'No shop NPC recorded yet — visit a shop or sell one item manually first';
  else {
    const npcs = asl.sceneNpcs || [];
    if (npcs.length) asDetail += 'Shop: ' + escHtml(npcs[0].name || npcs[0].nameZh || ('#' + npcs[0].npcConfigId)) + ' (' + (npcs[0].itemCount || 0) + ' item configs)';
    else if (asl.learnedNpcConfigId) asDetail += 'Shop: ' + escHtml(asl.learnedNpcNameZh || asl.learnedNpcName || ('#' + asl.learnedNpcConfigId)) + ' (learned)';
    if (asl.skippedUnsellable) asDetail += (asDetail ? ' · ' : '') + 'Skipped ' + asl.skippedUnsellable + ' unsellable/equipped items skipped';
  }
  if (asl.lastError && !(asl.last && !asl.last.ok)) asDetail += (asDetail ? ' · ' : '') + escHtml(enMsg(asl.lastError));
  $('autoSellDetail').innerHTML = asDetail;
  const rs = st.rapidSync || {};
  if (!busyRapid) {
    $('rapidSync').checked = rs.enabled === true;
    if (rs.intervalMs !== undefined) $('rapidInterval').value = String(rs.intervalMs);
  }
  let q = rs.enabled ? 'Enabled' : 'Disabled';
  q += ' · 5001 sent: ' + (rs.sent || 0) + ' · Completed: ' + (rs.completed || 0);
  if (rs.waiting) q += ' · Syncing';
  if (rs.failures) q += ' · Failed: ' + rs.failures;
  if (rs.sceneId !== null && rs.sceneId !== undefined) q += ' · Scene ' + rs.sceneId;
  if (rs.hasSameScene === false) q += ' · Waiting for current scene';
  if (rs.syncCmd) q += ' · Sync cmd ' + rs.syncCmd;
  if (rs.lastError) q += ' · ' + enMsg(rs.lastError);
  $('rapidSyncState').textContent = q;
  const dbg = st.debug || {};
  if (!busyDebug) {
    $('debugMode').checked = dbg.enabled === true;
    $('debugTrace').checked = dbg.tracePackets === true;
  }
  const dg = dbg.diagnostics || {};
  let d = dbg.enabled ? 'Enabled' : 'Disabled';
  if (dbg.enabled || (dbg.logs || []).length) d += ' · ' + ((dbg.logs || []).length) + ' log entries' + (dbg.dropped ? ' (dropped ' + dbg.dropped + ')' : '');
  if (!dbg.enabled && (dbg.logs || []).length) d += ' · Retained (click Clear Logs to remove)';
  $('debugState').textContent = d;
  const diag = $('debugDiagnostics');
  if (dbg.enabled && dg && Array.isArray(dg.issues)) {
    const parts = [];
    if (dg.stealthHide) parts.push('Hiding packets for ' + dg.stealthAgeMs + 'ms');
    if (dg.rapidWaiting) parts.push('Rapid sync waiting for ' + dg.rapidWaitAgeMs + 'ms');
    if (dg.capturePending) parts.push('Capture pending: ' + dg.capturePending.name + ' ' + dg.capturePending.ageMs + 'ms');
    for (const i of dg.issues) parts.push('[' + (LEVEL_EN[i.level] || i.level) + '] ' + enMsg(i.msg));
    diag.textContent = parts.length ? parts.join(' · ') : 'No diagnostic issues';
  } else {
    diag.textContent = ''; 
  }
  const dl = $('debugLogs');
  dl.innerHTML = '';
  const logs = Array.isArray(dbg.logs) ? dbg.logs.slice(-80).reverse() : [];
  if (!logs.length) {
    dl.innerHTML = '<tr><td colspan="3" class="empty">' + (dbg.enabled ? 'No debug logs' : 'Debug mode is disabled. Enable it to record new logs (history is also saved in server/debug.log)') + '</td></tr>';
  } else {
    for (const row of logs) {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td></td><td></td><td></td>';
      tr.children[0].textContent = new Date(row.at).toLocaleTimeString();
      tr.children[1].textContent = CAT_EN[row.cat] || row.cat;
      tr.children[2].textContent = row.msg;
      dl.appendChild(tr);
    }
  }
}
let lastCaptureDomKey = '';
function renderCaptureLog(log) {
  const tb = $('captureLog');
  const chrono = (log || []).slice();
  if (!captureLogSeen) {
    captureLogSeen = true;
    for (const r of chrono) {
      if (r && r.ok && r.shiny) shinyLogKeys.add(r.at + '|' + (r.guid || '') + '|' + (r.rpcId || ''));
    }
  } else {
    let newShiny = 0;
    for (const r of chrono) {
      if (!r || !r.ok || !r.shiny) continue;
      const key = r.at + '|' + (r.guid || '') + '|' + (r.rpcId || '');
      if (shinyLogKeys.has(key)) continue;
      shinyLogKeys.add(key);
      newShiny += 1;
    }
    if (newShiny > 0) playShineSound();
  }
  const rows = chrono.reverse();
  const ok = rows.reduce((n, r) => n + (r.ok ? 1 : 0), 0);
  const fail = rows.length - ok;
  $('captureLogCount').textContent = rows.length ? ('Successful: ' + ok + ' / Failed: ' + fail) : '';
  let domKey = rows.length + ':';
  for (const r of rows.slice(0, 160)) domKey += r.at + ':' + r.ok + ':' + r.status + ':' + (r.name || r.nameZh) + ':' + r.configId + ':' + (r.detail || '') + ',';
  if (domKey === lastCaptureDomKey) return;
  lastCaptureDomKey = domKey;
  tb.innerHTML = '';
  if (!rows.length) {
    tb.innerHTML = '<tr><td colspan="5" class="empty">No capture log entries yet</td></tr>';
    return;
  }
  for (const r of rows.slice(0, 160)) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td><span class="cap-badge"></span></td><td></td><td class="num"></td><td></td>';
    tr.children[0].textContent = new Date(r.at).toLocaleTimeString();
    const badge = tr.children[1].firstChild;
    badge.className = 'cap-badge ' + (r.ok ? 'cap-ok' : 'cap-fail');
    badge.textContent = r.ok ? 'Captured' : (CAP_STATUS_EN[r.status] || r.status || 'Failed');
    const cell = tr.children[2];
    cell.innerHTML = '';
    const line = document.createElement('span');
    line.className = 'cap-line';
    if (r.icon) {
      const img = document.createElement('img');
      img.className = 'cap-icon';
      img.src = '/ui/creatures/' + encodeURIComponent(r.icon);
      img.alt = '';
      img.loading = 'lazy';
      line.appendChild(img);
    }
    const text = document.createElement('span');
    text.className = 'cap-text' + (r.ok && r.shiny ? ' cap-shiny' : '');
    const dispName = r.name || r.nameZh || ('#' + (r.guid || '?'));
    if (r.ok) {
      const stars = rarityStars(r.rarity);
      text.textContent = 'Successfully captured ' + dispName + ' · Rarity ' + (stars || '-') + (r.shiny ? ' · Shiny ✨' : '');
    } else {
      text.textContent = dispName;
    }
    line.appendChild(text);
    cell.appendChild(line);
    tr.children[3].textContent = r.configId === null || r.configId === undefined ? '-' : String(r.configId);
    tr.children[4].textContent = r.detail ? enMsg(r.detail) : '';
    tb.appendChild(tr);
  }
}
async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error(data && data.error ? enMsg(data.error) : ('HTTP ' + res.status));
  return data;
}
async function saveRefreshSettings() {
  if (busyRefresh) return;
  busyRefresh = true;
  try {
    const data = await post('/api/auto-refresh', {
      enabled: $('autoRefresh').checked,
      mode: $('refreshMode').value,
      delayMs: Number($('refreshDelay').value) || 2000,
    });
    if (lastState && data && data.autoRefresh) lastState.autoRefresh = data.autoRefresh;
  } catch (e) { $('autoRefreshState').textContent = 'Error: ' + e.message; }
  busyRefresh = false;
}
$('autoCapture').addEventListener('change', async (ev) => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', {
      enabled: ev.target.checked,
      governorMs: Number($('autoInterval').value) || 45,
      depth: Number($('autoDepth').value) || 2,
    });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = 'Error: ' + e.message; }
  busyCapture = false;
});
$('autoInterval').addEventListener('change', async () => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', { enabled: $('autoCapture').checked, governorMs: Number($('autoInterval').value) || 45 });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = 'Error: ' + e.message; }
  busyCapture = false;
});
$('autoDepth').addEventListener('change', async () => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', { enabled: $('autoCapture').checked, depth: Number($('autoDepth').value) || 2 });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = 'Error: ' + e.message; }
  busyCapture = false;
});
$('autoSkipOneStar').addEventListener('change', async (ev) => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', {
      enabled: $('autoCapture').checked,
      governorMs: Number($('autoInterval').value) || 45,
      depth: Number($('autoDepth').value) || 2,
      skipOneStar: ev.target.checked,
    });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = 'Error: ' + e.message; }
  busyCapture = false;
});
$('creatureRarityFilter').addEventListener('change', () => {
  if (lastState) renderCreatures(lastState.creatures || []);
});
$('chopStartBtn').addEventListener('click', async () => {
  if ($('chopStartBtn').disabled) return;
  try {
    const data = await post('/api/chop/all', { max_trees: Number($('chopMaxTrees').value) || 0, max_hits: Number($('chopMaxHits').value) || 4, rangeM: Number($('chopRangeM').value) || 120, gatherRangeM: Number($('chopGatherRangeM').value) || 6.5, teleport: $('chopTeleport').checked });
    if (lastState && data.chop) { lastState.autoChop = data.chop; renderChopState(data.chop); }
  } catch (e) { $('chopState').textContent = 'Error: ' + e.message; }
});
$('chopStopBtn').addEventListener('click', async () => {
  try {
    const data = await post('/api/chop/stop', {});
    if (lastState && data.chop) { lastState.autoChop = data.chop; renderChopState(data.chop); }
  } catch (e) { $('chopState').textContent = 'Error: ' + e.message; }
});
$('mineStartBtn').addEventListener('click', async () => {
  if ($('mineStartBtn').disabled) return;
  try {
    const data = await post('/api/mining/all', { max_ores: Number($('mineMaxOres').value) || 0, max_hits: Number($('mineMaxHits').value) || 6, rangeM: Number($('mineRangeM').value) || 120, gatherRangeM: Number($('mineGatherRangeM').value) || 6.5, teleport: $('mineTeleport').checked, onlyMeteorite: $('mineOnlyMeteorite').checked });
    if (lastState && data.mining) { lastState.autoMining = data.mining; renderMiningState(data.mining); }
  } catch (e) { $('mineState').textContent = 'Error: ' + e.message; }
});
$('mineStopBtn').addEventListener('click', async () => {
  try {
    const data = await post('/api/mining/stop', {});
    if (lastState && data.mining) { lastState.autoMining = data.mining; renderMiningState(data.mining); }
  } catch (e) { $('mineState').textContent = 'Error: ' + e.message; }
});
$('starCatchFlying').addEventListener('change', async (ev) => {
  if (busyStarEvents) return;
  busyStarEvents = true;
  try {
    const data = await post('/api/star-events', { catchShootingStar: ev.target.checked, rangeM: Number($('starRangeM').value) || 120 });
    if (lastState && data.starEvents) { lastState.starEvents = data.starEvents; renderStarEvents(data.starEvents); }
  } catch (e) { $('starEventsStateText').textContent = 'Error: ' + e.message; }
  busyStarEvents = false;
});
$('starPickDrifting').addEventListener('change', async (ev) => {
  if (busyStarEvents) return;
  busyStarEvents = true;
  try {
    const data = await post('/api/star-events', { pickDriftingStar: ev.target.checked, rangeM: Number($('starRangeM').value) || 120 });
    if (lastState && data.starEvents) { lastState.starEvents = data.starEvents; renderStarEvents(data.starEvents); }
  } catch (e) { $('starEventsStateText').textContent = 'Error: ' + e.message; }
  busyStarEvents = false;
});
$('starRangeM').addEventListener('change', async () => {
  if (busyStarEvents) return;
  busyStarEvents = true;
  try {
    const data = await post('/api/star-events', { catchShootingStar: $('starCatchFlying').checked, pickDriftingStar: $('starPickDrifting').checked, rangeM: Number($('starRangeM').value) || 120 });
    if (lastState && data.starEvents) { lastState.starEvents = data.starEvents; renderStarEvents(data.starEvents); }
  } catch (e) { $('starEventsStateText').textContent = 'Error: ' + e.message; }
  busyStarEvents = false;
});
async function saveRapidSettings() {
  if (busyRapid) return;
  busyRapid = true;
  try {
    const data = await post('/api/rapid-sync', {
      enabled: $('rapidSync').checked,
      intervalMs: Number($('rapidInterval').value) || 0,
    });
    if (lastState && data && data.rapidSync) lastState.rapidSync = data.rapidSync;
  } catch (e) { $('rapidSyncState').textContent = 'Error: ' + e.message; }
  busyRapid = false;
}
$('rapidSync').addEventListener('change', saveRapidSettings);
$('rapidInterval').addEventListener('change', saveRapidSettings);
$('rapidNow').addEventListener('click', async () => {
  if (busyRapid) return;
  busyRapid = true;
  try {
    const data = await post('/api/rapid-sync', {
      enabled: $('rapidSync').checked,
      intervalMs: Number($('rapidInterval').value) || 0,
      trigger: true,
    });
    if (lastState && data && data.rapidSync) lastState.rapidSync = data.rapidSync;
  } catch (e) { $('rapidSyncState').textContent = 'Error: ' + e.message; }
  busyRapid = false;
});
$('autoRefresh').addEventListener('change', saveRefreshSettings);
$('refreshMode').addEventListener('change', saveRefreshSettings);
$('refreshDelay').addEventListener('change', saveRefreshSettings);
$('refreshNow').addEventListener('click', async () => {
  if (busyRefresh) return;
  busyRefresh = true;
  try {
    const mode = $('refreshMode').value;
    const data = await post('/api/refresh-scene', { mode });
    if (lastState && data && data.autoRefresh) lastState.autoRefresh = data.autoRefresh;
  } catch (e) { $('autoRefreshState').textContent = 'Error: ' + e.message; }
  busyRefresh = false;
});
$('resyncNow').addEventListener('click', async () => {
  if (busyRefresh) return;
  busyRefresh = true;
  try {
    const data = await post('/api/refresh-scene', { mode: 'resync' });
    if (lastState && data && data.autoRefresh) lastState.autoRefresh = data.autoRefresh;
  } catch (e) { $('autoRefreshState').textContent = 'Error: ' + e.message; }
  busyRefresh = false;
});
async function saveDebugSettings() {
  if (busyDebug) return;
  busyDebug = true;
  try {
    const data = await post('/api/debug', {
      enabled: $('debugMode').checked,
      tracePackets: $('debugTrace').checked,
    });
    if (lastState && data && data.debug) lastState.debug = data.debug;
  } catch (e) { $('debugState').textContent = 'Error: ' + e.message; }
  busyDebug = false;
}
$('debugMode').addEventListener('change', saveDebugSettings);
$('debugTrace').addEventListener('change', saveDebugSettings);
$('debugClear').addEventListener('click', async () => {
  if (busyDebug) return;
  busyDebug = true;
  try {
    const data = await post('/api/debug/clear', {});
    if (lastState && data && data.debug) lastState.debug = data.debug;
  } catch (e) { $('debugState').textContent = 'Error: ' + e.message; }
  busyDebug = false;
});
$('debugCopy').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/debug-log', { cache: 'no-store' });
    const text = await res.text();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      $('debugState').textContent = 'Debug log copied (' + text.length + ' characters)';
    } else {
      window.open('/api/debug-log', '_blank');
    }
  } catch (e) { $('debugState').textContent = 'Copy failed: ' + e.message; }
});
async function saveAutoEat() {
  if (busyEat) return;
  busyEat = true;
  try {
    const data = await post('/api/auto-eat', { enabled: $('autoEat').checked, threshold: Number($('autoEatThreshold').value) || 0 });
    if (lastState && data && data.autoEat) lastState.autoEat = data.autoEat;
  } catch (e) { $('autoEatState').textContent = 'Error: ' + e.message; }
  busyEat = false;
}
$('autoEat').addEventListener('change', saveAutoEat);
$('autoEatThreshold').addEventListener('change', saveAutoEat);
async function saveAutoCook() {
  if (busyCook) return;
  busyCook = true;
  try {
    const data = await post('/api/auto-cook', {
      enabled: $('autoCook').checked,
      intervalMs: Number($('autoCookInterval').value) || 1200,
    });
    if (lastState && data && data.autoCook) lastState.autoCook = data.autoCook;
  } catch (e) { $('autoCookState').textContent = 'Error: ' + e.message; }
  busyCook = false;
}
$('autoCook').addEventListener('change', saveAutoCook);
$('autoCookInterval').addEventListener('change', saveAutoCook);
$('autoCookForget').addEventListener('click', async () => {
  if (busyCook) return;
  busyCook = true;
  try {
    const data = await post('/api/auto-cook', { forget: true });
    if (lastState && data && data.autoCook) lastState.autoCook = data.autoCook;
  } catch (e) { $('autoCookState').textContent = 'Error: ' + e.message; }
  busyCook = false;
});
$('autoSellAllBtn').addEventListener('click', async () => {
  if (busyAutoSell) return;
  busyAutoSell = true;
  $('autoSellState').textContent = 'Starting...';
  try {
    const data = await post('/api/auto-sell', {});
    if (lastState && data && data.autoSell) lastState.autoSell = data.autoSell;
  } catch (e) {
    $('autoSellState').textContent = 'Error: ' + e.message;
  }
  busyAutoSell = false;
});
async function saveAutoSellPeriodic() {
  if (busyAutoSellPeriodic) return;
  busyAutoSellPeriodic = true;
  try {
    const data = await post('/api/auto-sell-periodic', {
      enabled: $('autoSellPeriodic').checked,
      hours: Number($('autoSellPeriodicHours').value) || 1,
    });
    if (lastState && data && data.autoSell) lastState.autoSell = data.autoSell;
  } catch (e) {
    $('autoSellPeriodicState').textContent = 'Error: ' + e.message;
  }
  busyAutoSellPeriodic = false;
}
$('autoSellPeriodic').addEventListener('change', saveAutoSellPeriodic);
$('autoSellPeriodicHours').addEventListener('change', saveAutoSellPeriodic);
async function tick() {
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    const st = await res.json();
    lastState = st;
    if (st.uid) $('uid').textContent = 'UID ' + st.uid;
    $('connText').textContent = 'Auto-refreshes every second · ' + new Date().toLocaleTimeString();
    $('conn').className = 'pill';
    render(st);
  } catch (e) {
    $('connText').textContent = 'Cannot connect to local relay';
    $('conn').className = 'pill err';
  }
}
if ($('keyReloadBtn')) $('keyReloadBtn').addEventListener('click', async () => {
  $('keyReloadState').textContent = 'Reloading key file...';
  try {
    const data = await post('/api/key/reload', {});
    $('keyReloadState').textContent = data.message || ('Reloaded ' + data.length + ' bytes');
    if (data.manual !== undefined && $('keyManualLock')) $('keyManualLock').checked = data.manual === true;
  } catch (e) { $('keyReloadState').textContent = 'Reload failed: ' + e.message; }
});
if ($('keyManualLock')) $('keyManualLock').addEventListener('change', async (ev) => {
  if (busyKeyMode) return;
  busyKeyMode = true;
  try {
    const data = await post('/api/key/mode', { manual: ev.target.checked });
    $('keyReloadState').textContent = data.message || ('Manual lock: ' + ev.target.checked);
  } catch (e) { $('keyReloadState').textContent = 'Update failed: ' + e.message; }
  busyKeyMode = false;
});
if ($('keyImportBtn')) $('keyImportBtn').addEventListener('click', async () => {
  const inp = $('keyImportFile');
  if (!inp || !inp.files || !inp.files.length) { $('keyReloadState').textContent = 'Select a key file to import first (.bin / .json / hex / base64 text)'; return; }
  $('keyReloadState').textContent = 'Importing key file...';
  try {
    const buf = await inp.files[0].arrayBuffer();
    const u8 = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < u8.length; i += 32768) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 32768));
    const dataBase64 = btoa(bin);
    const data = await post('/api/key/import', { dataBase64 });
    $('keyReloadState').textContent = data.message || 'Import successful';
    if ($('keyManualLock')) $('keyManualLock').checked = true;
    tick();
  } catch (e) { $('keyReloadState').textContent = 'Import failed: ' + e.message; }
});
tick();
setInterval(tick, 1000);
</script>
</body>
</html>`;

function badRequest(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}
function readJsonBody(req) {
  // Both behaviors are explicit in the contract: an empty body means {} (for
  // parameter-less POST actions); a non-empty body must be a JSON object.
  // Malformed JSON, non-object JSON and oversize bodies reject with statusCode
  // and never silently collapse into {}.
  return new Promise((resolve, reject) => {
    let data = '';
    let tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return;
      data += c;
      if (data.length > 65536) { tooLarge = true; data = ''; }
    });
    req.on('end', () => {
      if (tooLarge) { reject(badRequest('Request body too large (over 64 KB)', 413)); return; }
      if (!data.trim()) { resolve({}); return; }
      let parsed;
      try { parsed = JSON.parse(data); } catch { reject(badRequest('Request body is not valid JSON')); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { reject(badRequest('Request body must be a JSON object')); return; }
      resolve(parsed);
    });
    req.on('error', (err) => reject(badRequest('Failed to read request body: ' + (err && err.message ? err.message : ''), 400)));
  });
}
// Boundary conversion for optional numeric fields from external HTTP JSON.
function optBoundaryNumber(value, label, min, max, integer) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw badRequest(label + ' must be a ' + (integer ? 'whole number' : 'number') + ' between ' + min + ' and ' + max);
  }
  return n;
}
function optBoundaryBool(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw badRequest(label + ' must be a boolean');
  return value;
}

export function createPage({ relay, decoder, uid = '', host = '127.0.0.1', port = 8787 }) {
  async function handlePageRequest(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`);
    const json = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && url.pathname.startsWith('/ui/')) {
      let rel = '';
      try { rel = decodeURIComponent(url.pathname.slice(4)); } catch { rel = ''; }
      const file = path.resolve(UI_DIR, rel);
      if (rel && !rel.includes('..') && file.startsWith(UI_DIR + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const type = UI_MIME[path.extname(rel).toLowerCase()] || 'application/octet-stream';
        res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=3600' });
        res.end(fs.readFileSync(file));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    if (url.pathname === '/api/cmd-names') {
      // Static cmd id -> proto name map (from the game assembly dump);
      // immutable, so it can be cached aggressively by the dashboard.
      try {
        const data = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'cmd-names.json'));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=86400' });
        res.end(data);
      } catch {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{}');
      }
      return;
    }
    if (url.pathname === '/api/state') {
      const counts = relay.counters;
      const frames = (decoder?.recentFrames || []).slice(-60).map((f) => ({
        at: f.at, dir: f.dir, cmdId: f.cmdId, cmdName: f.cmdName, bodyLen: f.bodyLen,
        summary: summarize(f.fields, 10),
      }));
      let liveCounts = counts;
      try { if (decoder?.snapshot) liveCounts = { ...counts, ...decoder.snapshot() }; } catch { /* ignore */ }
      let creatures = [];
      try { if (decoder?.getCreatures) creatures = decoder.getCreatures(); } catch { /* ignore */ }
      creatures.sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9));
      const body = {
        uid: uid || (liveCounts.playerUid ? String(liveCounts.playerUid) : ''),
        captureLog: decoder?.getCaptureLog ? decoder.getCaptureLog() : [],
        fastTravel: relay.fastTravelState || { points: [] },
        counters: liveCounts,
        radar: decoder?.getRadar ? decoder.getRadar({ radius: 120 }) : null,
        creatures,
        region: decoder?.regionState || null,
        autoCapture: decoder?.autoCaptureState || {},
        autoChop: relay.autoChopState || {},
        autoMining: relay.autoMiningState || {},
        starEvents: relay.starEventsState || {},
        autoGather: relay.autoGatherState || { enabled: false, learnedCategories: [], log: [] },
        autoWater: decoder?.autoWaterState || {},
        autoEat: decoder?.autoEatState || {},
        autoCook: decoder?.autoCookState || {},
        dailyClaim: decoder?.getDailyClaimState ? decoder.getDailyClaimState() : null,
        autoSell: decoder?.autoSellState || {},
        autoRefresh: decoder?.autoRefreshState || {},
        rapidSync: decoder?.rapidSyncState || {},
        debug: decoder?.debugState || {},
        events: decoder?.events || [],
        frames,
      };
      json(200, body);
      return;
    }
    if (url.pathname === '/api/auto-capture' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const opts = {
        enabled: optBoundaryBool(body.enabled, 'enabled'),
        intervalMs: body.intervalMs,
        governorMs: body.governorMs,
        depth: body.depth,
        skipOneStar: optBoundaryBool(body.skipOneStar, 'skipOneStar'),
      };
      let state = null;
      if (relay.setAutoCapture) state = relay.setAutoCapture(opts);
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoCapture: state });
      return;
    }
    if (url.pathname === '/api/capture' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const guid = body && body.guid !== undefined && body.guid !== null ? String(body.guid).trim() : '';
      if (!/^\d+$/.test(guid)) { json(400, { error: 'guid must be numeric' }); return; }
      const result = relay.captureOnce ? relay.captureOnce(guid) : null;
      if (!result) { json(400, { error: 'decoder not ready' }); return; }
      if (!result.ok) { json(400, { error: result.error || 'capture failed', capture: result }); return; }
      json(200, { capture: result });
      return;
    }
    if (url.pathname === '/api/star-events' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const opts = {
        catchShootingStar: optBoundaryBool(body.catchShootingStar, 'catchShootingStar'),
        pickDriftingStar: optBoundaryBool(body.pickDriftingStar, 'pickDriftingStar'),
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 1, 500, false),
      };
      let state = null;
      if (relay.setStarEvents) state = relay.setStarEvents(opts);
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { starEvents: state });
      return;
    }
    if (url.pathname === '/api/chop/all' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let maxTrees = body.max_trees;
      if (maxTrees === undefined) maxTrees = body.maxTrees;
      let maxHits = body.max_hits;
      if (maxHits === undefined) maxHits = body.maxHits;
      const opts = {
        maxTargets: optBoundaryNumber(maxTrees, 'max_trees', 0, 10000, true),
        maxHits: optBoundaryNumber(maxHits, 'max_hits', 1, 30, true),
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 5, 500, false),
        gatherRangeM: optBoundaryNumber(body.gatherRangeM, 'gatherRangeM', 1, 30, false),
        teleport: optBoundaryBool(body.teleport, 'teleport') !== false,
      };
      let res = { ok: false, error: 'Decoder is not ready' };
      if (relay.startChopJob) res = relay.startChopJob(opts);
      if (!res || !res.ok) { json(400, { error: (res && res.error) || 'could not start chop job', chop: relay.autoChopState || null }); return; }
      json(200, { chop: relay.autoChopState || res.state });
      return;
    }
    if (url.pathname === '/api/chop/stop' && req.method === 'POST') {
      const res = relay.stopChopJob ? relay.stopChopJob() : { ok: false, error: 'decoder not ready' };
      json(res && res.ok ? 200 : 400, { ...res, chop: relay.autoChopState || null });
      return;
    }
    if (url.pathname === '/api/mining/ores' && req.method === 'GET') {
      const st = relay.autoMiningState || {};
      json(200, { ores: st.ores || [], mining: st });
      return;
    }
    if (url.pathname === '/api/mining/all' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let maxOres = body.max_ores;
      if (maxOres === undefined) maxOres = body.maxOres;
      let maxHits = body.max_hits;
      if (maxHits === undefined) maxHits = body.maxHits;
      const opts = {
        maxTargets: optBoundaryNumber(maxOres, 'max_ores', 0, 10000, true),
        maxHits: optBoundaryNumber(maxHits, 'max_hits', 1, 30, true),
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 5, 500, false),
        gatherRangeM: optBoundaryNumber(body.gatherRangeM, 'gatherRangeM', 1, 30, false),
        teleport: optBoundaryBool(body.teleport, 'teleport') !== false,
        onlyMeteorite: optBoundaryBool(body.onlyMeteorite, 'onlyMeteorite') === true,
      };
      let res = { ok: false, error: 'Decoder is not ready' };
      if (relay.startMiningJob) res = relay.startMiningJob(opts);
      if (!res || !res.ok) { json(400, { error: (res && res.error) || 'could not start mining job', mining: relay.autoMiningState || null }); return; }
      json(200, { mining: relay.autoMiningState || res.state });
      return;
    }
    if (url.pathname === '/api/mining/stop' && req.method === 'POST') {
      const res = relay.stopMiningJob ? relay.stopMiningJob() : { ok: false, error: 'decoder not ready' };
      json(res && res.ok ? 200 : 400, { ...res, mining: relay.autoMiningState || null });
      return;
    }
    if (url.pathname === '/api/key/reload' && req.method === 'POST') {
      const out = relay.reloadKey ? relay.reloadKey() : { ok: false, error: 'Relay is not ready' };
      json(out && out.ok ? 200 : 400, { ...out, key: decoder?.keyState || null });
      return;
    }
    if (url.pathname === '/api/key/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const b64 = body && typeof body.dataBase64 === 'string' ? body.dataBase64 : '';
      if (!b64 || b64.length > 200000) { json(400, { error: 'Key data is missing or the file is too large' }); return; }
      const raw = Buffer.from(b64, 'base64');
      const out = relay.importKey ? relay.importKey(raw) : { ok: false, error: 'Relay is not ready' };
      json(out && out.ok ? 200 : 400, out);
      return;
    }
    if (url.pathname === '/api/key/mode' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (typeof body.manual !== 'boolean') throw badRequest('manual must be a boolean');
      let out = { ok: false, error: 'Relay is not ready' };
      if (relay.setManualKeyMode) out = relay.setManualKeyMode(body.manual);
      json(out && out.ok ? 200 : 400, out);
      return;
    }
    if (url.pathname === '/api/daily-claim' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!decoder || !decoder.startDailyClaim) { json(400, { error: 'Decoder is not ready' }); return; }
      if (body.sources !== undefined && (!Array.isArray(body.sources) || body.sources.some((x) => typeof x !== 'string'))) throw badRequest('sources must be an array of strings');
      if (body.stop !== undefined && typeof body.stop !== 'boolean') throw badRequest('stop must be a boolean');
      if (body && body.stop === true) { decoder.stopDailyClaim(); json(200, { ok: true, dailyClaim: decoder.getDailyClaimState() }); return; }
      if (body && body.forgetSamples === true) { decoder.startDailyClaim({ forgetSamples: true }); json(200, { ok: true, dailyClaim: decoder.getDailyClaimState() }); return; }
      const out = decoder.startDailyClaim({ sources: body ? body.sources : undefined });
      if (out && out.ok === false) { json(400, { error: out.error || 'Could not start daily rewards', dailyClaim: decoder.getDailyClaimState() }); return; }
      json(200, { ok: true, dailyClaim: decoder.getDailyClaimState() });
      return;
    }
    if (url.pathname === '/api/auto-eat' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      let eatThreshold;
      if (body.threshold !== undefined) {
        const t = Number(body.threshold);
        if (!Number.isFinite(t) || t < 0 || t > 50) throw badRequest('threshold must be a number between 0 and 50');
        eatThreshold = t;
      }
      let state = null;
      if (relay.setAutoEat) state = relay.setAutoEat({ enabled: body.enabled !== undefined ? body.enabled : undefined, threshold: eatThreshold });
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoEat: state });
      return;
    }
    if (url.pathname === '/api/auto-cook' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const state = relay.setAutoCook ? relay.setAutoCook({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        intervalMs: body ? body.intervalMs : undefined,
        forget: body && body.forget === true,
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoCook: state });
      return;
    }
    if (url.pathname === '/api/auto-sell' && req.method === 'POST') {
      const result = relay.autoSellAll ? relay.autoSellAll() : null;
      if (!result) { json(400, { error: 'decoder not ready' }); return; }
      if (result.ok === false) {
        json(400, { error: result.error, autoSell: decoder?.autoSellState || {} });
        return;
      }
      json(200, { ok: true, autoSell: result.autoSell || decoder?.autoSellState || {} });
      return;
    }
    if (url.pathname === '/api/auto-sell-periodic' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        json(400, { error: 'enabled must be boolean' });
        return;
      }
      const hours = Number(body && (body.hours !== undefined ? body.hours : body.intervalHours));
      if (body && body.hours !== undefined && (!Number.isFinite(hours) || hours < 1 || hours > 10)) {
        json(400, { error: 'hours must be between 1 and 10' });
        return;
      }
      const state = relay.setAutoSellPeriodic ? relay.setAutoSellPeriodic({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        hours: body && body.hours !== undefined ? Math.round(hours) : undefined,
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoSell: state });
      return;
    }
    if (url.pathname === '/api/auto-refresh' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      if (body && body.mode !== undefined && body.mode !== 'resync' && body.mode !== 'switch') { json(400, { error: 'mode must be resync or switch' }); return; }
      const state = relay.setAutoRefresh ? relay.setAutoRefresh({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        mode: body ? body.mode : undefined,
        delayMs: body ? body.delayMs : undefined,
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoRefresh: state });
      return;
    }
    if (url.pathname === '/api/auto-gather' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const state = relay.setAutoGather ? relay.setAutoGather({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        drops: body ? body.drops : undefined,
        shells: body ? body.shells : undefined,
        trees: body ? body.trees : undefined,
        plants: body ? body.plants : undefined,
        minerals: body ? body.minerals : undefined,
        chests: body ? body.chests : undefined,
        rangeM: body ? body.rangeM : undefined,
        swingMs: body ? body.swingMs : undefined,
        forget: body && body.forget === true,
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoGather: state });
      return;
    }
    if (url.pathname === '/api/auto-water' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const state = relay.setAutoWater ? relay.setAutoWater({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        rangeM: body ? body.rangeM : undefined,
        batch: body ? body.batch : undefined,
        intervalMs: body ? body.intervalMs : undefined,
        forget: body && body.forget === true,
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoWater: state });
      return;
    }
    if (url.pathname === '/api/gather-learn' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.cancel === true) {
        const learn = relay.cancelGatherLearn ? relay.cancelGatherLearn() : null;
        json(200, { learn });
        return;
      }
      const result = relay.startGatherLearn ? relay.startGatherLearn(body ? body.category : null) : null;
      if (!result || result.ok === false) { json(400, result || { error: 'decoder not ready' }); return; }
      json(200, { learn: result.learn, autoGather: relay.autoGatherState });
      return;
    }
    if (url.pathname === '/api/fast-travel-delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const pointId = Number(body ? body.pointId : NaN);
      if (!Number.isFinite(pointId)) { json(400, { error: 'pointId required' }); return; }
      const result = relay.deleteFastTravelPoint ? relay.deleteFastTravelPoint(pointId) : { ok: false, error: 'decoder not ready' };
      if (!result.ok) { json(400, result); return; }
      json(200, { ok: true, fastTravel: relay.fastTravelState });
      return;
    }
    if (url.pathname === '/api/fast-travel' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const pointId = Number(body ? body.pointId : NaN);
      if (!Number.isFinite(pointId)) { json(400, { error: 'pointId required' }); return; }
      const result = relay.fastTravelTo ? relay.fastTravelTo(pointId) : { ok: false, error: 'decoder not ready' };
      if (!result.ok) { json(400, result); return; }
      json(200, { ok: true, fastTravel: relay.fastTravelState });
      return;
    }
    if (url.pathname === '/api/fast-travel-label' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const pointId = Number(body ? body.pointId : NaN);
      if (!Number.isFinite(pointId)) { json(400, { error: 'pointId required' }); return; }
      const updated = relay.setFastTravelLabel ? relay.setFastTravelLabel(pointId, body ? body.label : '') : null;
      if (!updated) { json(400, { error: 'unknown point' }); return; }
      json(200, { fastTravel: relay.fastTravelState });
      return;
    }
    if (url.pathname === '/api/refresh-scene' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const state = relay.refreshSceneNow ? relay.refreshSceneNow({ mode: body ? body.mode : undefined }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoRefresh: state });
      return;
    }
    if (url.pathname === '/api/rapid-sync' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const state = relay.setRapidSync ? relay.setRapidSync({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        intervalMs: body ? body.intervalMs : undefined,
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      if (body && body.trigger) {
        const out = relay.triggerRapidSyncNow ? relay.triggerRapidSyncNow() : null;
        json(200, { rapidSync: out || state });
        return;
      }
      json(200, { rapidSync: state });
      return;
    }
    if (url.pathname === '/api/debug' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const state = relay.setDebug ? relay.setDebug({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        tracePackets: body && typeof body.tracePackets === 'boolean' ? body.tracePackets : undefined,
        clear: body && body.clear === true,
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { debug: state });
      return;
    }
    if (url.pathname === '/api/debug/clear' && req.method === 'POST') {
      const state = relay.clearDebugLogs ? relay.clearDebugLogs() : null;
      json(state ? 200 : 400, state ? { debug: state } : { error: 'decoder not ready' });
      return;
    }
    if (url.pathname === '/api/debug-log' && req.method === 'GET') {
      const dbg = decoder?.debugState || {};
      const dg = dbg.diagnostics || {};
      const lines = [
        `PetitPlanet debug log ${new Date().toISOString()} enabled=${dbg.enabled === true} trace=${dbg.tracePackets === true}`,
        `scene=${dg.scene} target=${dg.targetScene} aux=${dg.auxSceneId} phase=${dg.phase} seq=${dg.sceneLoadSeq} loading=${dg.sceneLoading} stealth=${dg.stealthHide}(${dg.stealthAgeMs}ms) rapidWaiting=${dg.rapidWaiting}(${dg.rapidWaitAgeMs}ms) creatures=${dg.creatures}/${dg.creaturesWithPos} knownScenes=${JSON.stringify(dg.knownScenes || [])}`,
        `decisions=${JSON.stringify(dbg.decisions || {})}`,
        `autoCook=${JSON.stringify(decoder?.autoCookState || {})}`,
        `issues=${JSON.stringify(dg.issues || [])}`,
      ];
      for (const l of (dbg.logs || [])) {
        lines.push(`${new Date(l.at).toISOString()} [${l.cat}/${l.level}] ${l.msg}${l.data ? ' ' + JSON.stringify(l.data) : ''}`);
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(lines.join('\n'));
      return;
    }
    if (url.pathname === '/api/dev/inject' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const out = decoder?.injectRaw ? decoder.injectRaw(body.cmd, body.body, body) : null;
      json(out ? 200 : 400, out || { error: 'no decoder' });
      return;
    }
    if (url.pathname === '/api/dev/load-5001' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const file = body && body.file ? String(body.file) : 'server/m5001-cur.zst';
      try {
        const raw = fs.readFileSync(file);
        const n = decoder?.applySceneBody ? decoder.applySceneBody(raw) : -1;
        json(200, { creatures: n });
      } catch (e) { json(500, { error: e.message }); }
      return;
    }
    if (url.pathname === '/' || url.pathname.startsWith('/u/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
  const server = http.createServer((req, res) => {
    handlePageRequest(req, res).catch((error) => {
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      const code = Number(error && error.statusCode) || 500;
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: error && error.message ? error.message : 'internal error' }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { const addr = server.address(); const boundPort = addr && typeof addr.port === 'number' ? addr.port : port; resolve({ server, port: boundPort, host, url: `http://${host}:${boundPort}/` }); });
  });
}

export default createPage;
