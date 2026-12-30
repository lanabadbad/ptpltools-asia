# PetitPlanet Relay UI — Asia Edition

**English · Asia Exclusive**

A local packet-analysis and automation companion for *Petit Planet*. This repository is an Asia-focused fork based on **[Legebriand/ptpltools-cn](https://github.com/Legebriand/ptpltools-cn)**.

[![Source](https://img.shields.io/badge/source-Legebriand%2Fptpltools--cn-blue)](https://github.com/Legebriand/ptpltools-cn)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-237483)](https://github.com/Legebriand/ptpltools-cn)
[![Runtime](https://img.shields.io/badge/Node.js-bundled%20runtime-2f7d57)](https://nodejs.org/)
[![Region](https://img.shields.io/badge/region-Asia%20only-4a9f76)](#asia-region)
[![Network](https://img.shields.io/badge/network-local%20only%20%7C%20127.0.0.1-54665e)](#privacy-and-network-boundary)

The tool uses local UDP packet capture and protocol decoding to provide a creature radar, adaptive auto-capture, gathering automation, cooking and eating automation, daily reward collection, event handling, quick travel, and session-key management.

**Fork lineage:** This project is based on [Legebriand/ptpltools-cn](https://github.com/Legebriand/ptpltools-cn), which builds on [ptpltools](https://github.com/goodbyeandgoodriddance/ptpltools). This is an independent community fork and is not an official game project.

[Open the local dashboard](http://127.0.0.1:8787/) · [Quick start](#quick-start) · [Features](#features) · [Daily rewards](#daily-reward-sources) · [Configuration](#configuration) · [Troubleshooting](#troubleshooting)

> [!CAUTION]
> This project is intended for personal learning and technical research. It is not affiliated with, endorsed by, or supported by the game's developer or publisher.

## Disclaimer and risk notice

> [!NOTE]
> The tool captures and decodes the game's UDP traffic locally through WinDivert. Automation replays or constructs protocol requests. It does **not** inject code into the game process or modify game files. This does not mean that the game's operator authorizes its use.

1. **Intended use:** Provided for personal learning, network-protocol analysis, and automation research. Do not use it for commercial profit or unlawful purposes.
2. **Copyright:** The game name, icons, and game text belong to their respective developers and publishers. This project has no official relationship with the *Petit Planet* team.
3. **Free distribution:** The project is publicly available on GitHub. If you paid for a repackaged copy, contact the seller for a refund.
4. **Use at your own risk:** Follow the game's terms of service and applicable laws. Users are responsible for account restrictions, penalties, item loss, or other consequences resulting from use.

> [!CAUTION]
> Not injecting code and not modifying game files do **not** imply authorization from the game operator. Use may still violate the game's terms or anti-cheat rules and could result in account restrictions. Review the applicable official [Terms of Service](https://planet.hoyoverse.com/en-us/terms/user) and [Privacy Policy](https://planet.hoyoverse.com/en-us/terms/privacy).

## Requirements and download

- **Operating system:** Windows 10 or Windows 11, 64-bit.
- **Game:** *Petit Planet* installed and able to sign in.
- **Runtime:** A bundled `runtime\node.exe` is included. The project uses native Node.js modules and does not require third-party npm packages.
- **Download:** Download the repository ZIP and extract the entire folder. Do not copy only the `.cmd` launcher.
- **Permissions:** Administrator approval (UAC) is required at startup so the WinDivert packet-capture driver can be loaded.

## Quick start

1. Extract the complete folder to a normal directory, for example `C:\PetitPlanet-Tool`. Avoid protected Windows system directories.
2. Double-click `Start-PetitPlanet.cmd` and approve the UAC prompt.
3. Start *Petit Planet* (process name: `PetitPlanet`). If the game was already running before the tool started, switch scenes once after entering the game so the tool can observe a fresh scene packet.
4. Open the dashboard at `http://127.0.0.1:8787/` and check the connection/status indicator.

To stop the components, double-click `Stop-PetitPlanet.cmd`, or close the associated Node.js processes.

## Asia region

This distribution is **Asia Exclusive**. The launcher fixes the region to `asia`; no other region selection is provided.

| Setting | Value |
| --- | --- |
| Region ID | `asia` |
| Region mode | Asia only |
| Client configuration | `region: "asia"` |
| Local dashboard | `http://127.0.0.1:8787/` |
| Local relay | `127.0.0.1:9443` |

The launcher starts the local relay, web dashboard, and WinDivert proxy. The region is re-applied by the launcher at startup.

## Features

- 🎯 **Adaptive auto-capture:** Manually capture one creature to let the tool learn a request template. It then adjusts request intervals and concurrency in response to server rate limits. Supports fish, shore creatures, and insects, with an option to skip 1-star targets. Auto-capture stops as a safeguard when the server returns code `145` (insufficient stamina).
- 🪓 **Tree chopping, mining, and teleport-assisted gathering:** Uses an `auto_seek`-style approach to move near a target and collect drops automatically. Supports meteorite-ore-only mode and nearby-only gathering. The player's reported position is restored when the task ends.
- 🌠 **Meteor events:** Separate controls for catching falling stars and collecting drifting stars. The implementation observes request pacing and applies backoff when targets are no longer available.
- 🍳 **Automatic cooking and eating:** Learn cooking and eating request templates by performing each action manually once in-game. The tool can maintain cooking stock and eat when stamina falls below a configurable threshold (default: `5`). It supports portable meal slots and food from inventory, with recovery confirmation and a cooldown after repeated failures.
- 💰 **Automatic selling:** Visit the relevant in-game merchant or sell an item manually once to learn the selling request. The tool can sell eligible creatures in batches of up to 99, including color variants, while preserving crops, meals, and tools. Scheduled selling can be configured.
- 🧭 **Quick travel:** Records travel destinations observed during normal in-game travel. Saved locations can be renamed, deleted, and used for one-click travel.
- 📅 **Daily rewards:** Includes six built-in, tested reward sources. Other sources can learn their request templates after you claim the reward manually once. Select sources to claim and stop the process at any time.
- 🔍 **Live creature radar and capture history:** Displays nearby creatures, category, rarity, distance, and coordinates. Supports rarity filters and manual capture actions. Color-variant creatures are marked in capture history.
- 🔑 **Live session-key management:** Displays the key source and byte length. Supports reloading `keys-key1.bin` and importing a key through the dashboard from `.bin`, hexadecimal, Base64, or read-key JSON files.
- 🐛 **Debug mode:** Provides synchronization and packet-handling logs, optional full packet capture to JSONL, and copy/clear controls. Logs are also mirrored to `server\debug.log`.

### Dashboard preview

![Petit Planet local dashboard](server/data/ui/readme-dashboard.png)

### First-use guide

Many features learn a request template from a real action performed in the game:

- **Auto-capture:** Capture one creature manually, then enable auto-capture.
- **Automatic cooking:** Cook a meal manually once to learn the cooking template, then eat once to learn the eating request and quick-slot behavior.
- **Automatic selling:** Visit the in-game merchant or sell one item manually to learn the selling request.
- **Quick travel:** Use an in-game map travel point once. The destination should then be recorded automatically.
- **Tree chopping and mining:** Start with the default action counts and adjust them if needed. Enable teleport-assisted gathering to use the seek behavior; disable it to gather only nearby targets.
- **Scene synchronization:** A manual scene-resynchronization operation is available. Background scene-refresh loops are not enabled by default.

## Daily reward sources

Daily rewards send claim requests supported by built-in or learned templates. Requests are paced, and rewards already claimed are expected to be rejected by the server rather than granted twice. The tool does not automatically press in-game **Go to** or **Purchase** buttons.

| Source key | Description | Initial availability |
| --- | --- | --- |
| `lomi` | Footstep and exploration milestone rewards | Built-in template |
| `mail` | Mailbox and message attachments | Built-in template |
| `express` | StarDash delivery rewards | Built-in template |
| `codex` | Collection and Codex milestones | Built-in template |
| `market` | Market daily and check-in rewards | Built-in template |
| `chef` | Cooking skill-level rewards | Built-in template |
| `act` | Activity Center check-in and progress rewards | Learn by claiming once manually |
| `hab` | Planet-building level rewards | Learn by claiming once manually |
| `wheel` | Prize Wheel rewards | Learn by claiming once manually |
| `season` | Seasonal daily missions | Learn a template or provide the current TrackerId |
| `tree` | Planet Tree upgrade-condition rewards | Learn by claiming once manually |
| `stall` | Stall income collection | Learn by claiming once manually |

Daily reset time follows the game server's configured timezone. Learned templates are stored in the local state cache. Seasonal daily missions can use the TrackerId observed in `SeasonDailyMissionNotify`.

## Terminology and names

- Creature, meal, and item display names may come from the project's local name data. Internal matching continues to use the identifiers expected by the implementation.
- Creature rarity is displayed as 1-star, 2-star, or 3-star.
- Color variants are separate from a creature's base rarity.
- Recipe ingredient categories and quality labels use the terminology available in the bundled game data and UI.
- This project is independent of [MaaPetit](https://github.com/architect9331/MaaPetit). MaaPetit uses image recognition and simulated keyboard/mouse input, while this project uses local network packet capture and protocol handling.

## Portable data and key persistence

- All paths are relative to the project folder, so the complete folder can be moved or copied to another computer.
- Settings, learned templates, inventory cache, and history are stored in `server\state-cache.json`. Stop the tool and delete this file to reset the local state.
- The current session key is cached in `server\keys-key1.bin`.
- Manual key-lock state is stored in `server\key-mode.json`.
- While manual key lock is enabled, automatically received keys will not overwrite the imported key. Disable the lock to return to automatic key handling.
- Run only one relay instance at a time. The launcher attempts to stop previous relay/proxy instances before starting. The local UDP egress uses ports `40000–40099` to avoid capturing its own traffic.

## Configuration

`client-config.json` supports the following fields. The `region` value is fixed to `asia`; apart from the locally generated `token`, these settings generally do not need to be changed.

| Field | Description | Default |
| --- | --- | --- |
| `gameProcess` | Game process monitored by WinDivert | `"PetitPlanet"` |
| `relayPort` | TCP port between the proxy and relay | `9443` |
| `token` | Local authentication token; generated on first launch if empty | Auto-generated |
| `serverHost` | Local listening address; keep this as loopback | `"127.0.0.1"` |
| `region` | Fixed region identifier for this edition | `"asia"` |

### Launcher environment variables

Set these variables before running `Start-PetitPlanet.cmd` if you need to override the defaults.

| Variable | Description |
| --- | --- |
| `PP_PORT` | Relay TCP port (default: `9443`) |
| `PP_HTTP` | Dashboard HTTP port (default: `8787`) |
| `PP_RELAY_ONLY` | If set to a non-empty value, starts only the relay and dashboard; the WinDivert proxy is not started |
| `PP_SKIP_STOP` | If set, skips stopping existing relay/proxy processes before startup |

### Importing a session key

In the **Session Status** dashboard card, choose **Import Key** and select one of these formats:

- Raw binary `.bin` file (16 to 65,536 bytes).
- Plain hexadecimal text (whitespace is allowed).
- Base64 text.
- read-key JSON, for example: `{ "key1": "" }`.

After a successful import, the key is written to `server/keys-key1.bin` and applied to the active decoding session without restarting the relay.

## Troubleshooting

- **The dashboard does not open:** Check `server\relay.err.log` and `server\relay.log`. Port `8787` may already be in use. Try setting `PP_HTTP=8790` and `PP_PORT=9444` before starting.
- **The status stays on “Connecting”:** Check `client\client.err.log` and `client\client.log`. Confirm that the game process name matches `gameProcess`, approve the UAC prompt, and allow the WinDivert driver if security software blocks it.
- **No creatures appear or the scene list is empty:** The tool may have started after the game entered the scene. Switch scenes or sign in again. You can also call `POST /api/refresh-scene` with JSON `{"mode":"resync"}` to request a one-time scene resynchronization.
- **Auto-capture stops with return code `145`:** This is the stamina-protection behavior. Restore stamina in-game, then enable auto-capture again.
- **Travel locations or cached counters look incorrect:** Stop the tool, delete `server\state-cache.json`, and restart.

## Implementation notes: gathering and `auto_seek`

The gathering implementation uses an `auto_seek`-style flow:

- If the target is within `gather_range` (default: `6.5 m`), gather from the current position.
- If the target is farther away but within `seek_radius` (default: `120 m`, maximum: `500 m`), move to the target before gathering.
- The landing position is offset behind the target-facing position to provide a workable gathering position.
- After reporting the new position, the tool waits for `seek_settle_ms` (default: `350 ms`) before performing the gathering action.
- A per-target teleport cooldown (default: `4 seconds`) and target locking help avoid repeated jumps between targets.
- When a task completes, is stopped, or exits unexpectedly, the implementation reports the player's actual position again.

These are implementation defaults and may need adjustment as game or server behavior changes.

## Directory structure

| Path | Description |
| --- | --- |
| `Start-PetitPlanet.cmd` / `Stop-PetitPlanet.cmd` | Startup and shutdown launchers |
| `runtime\node.exe` | Bundled Node.js runtime |
| `client\` | WinDivert packet-capture proxy (`local-proxy.js`) and helper scripts |
| `server\src\` | Local relay (`relay.js`), protocol decoder and automation engine (`decoder.js`), and web dashboard (`page.js`) |
| `server\data\` | Local game-name data, UI assets, protocol command names, and key-related data |
| `server\state-cache.json` | Runtime-generated settings and learned-template cache |
| `server\keys-key1.bin` | Runtime-generated session-key cache |
| `server\key-mode.json` | Runtime-generated manual-key-lock state |
| `shared\` | Local tunnel framing and shared helper modules |

## Acknowledgements

Thanks to the projects and contributors whose public work provided terminology, research context, or implementation inspiration:

- **[Legebriand/ptpltools-cn](https://github.com/Legebriand/ptpltools-cn):** The direct source repository for this Asia fork and the basis for its CN-derived features.
- **[ptpltools](https://github.com/goodbyeandgoodriddance/ptpltools):** The upstream project that provides the local packet-capture relay, WinDivert proxy, and dashboard foundation.
- **[MaaPetit](https://github.com/architect9331/MaaPetit):** Referenced for game terminology and item/quality naming.
- **[PetitPlanet-Iris](https://github.com/thunderpub/PetitPlanet-Iris):** Referenced for feature and interaction ideas.
- **[migu-assistant](https://github.com/frigidluck/migu-assistant):** A read-only creature radar with collection and history features.
- **[PetitPlanet-Photon](https://github.com/TunAnh0711/PetitPlanet-Photon):** Referenced for gathering behavior and `auto_seek`-style parameters.
- **[mheiris](https://github.com/goodbyeandgoodriddance/mheiris):** An earlier local packet-capture companion from the same project lineage.
- **[petit-pro](https://github.com/yoko008/petit-pro):** A protocol research and Android reverse-engineering project referenced during feature research.

---

**Direct fork source:** [Legebriand/ptpltools-cn](https://github.com/Legebriand/ptpltools-cn)  
**Edition:** Asia Exclusive  
**Status:** Unofficial community project, provided as-is.
