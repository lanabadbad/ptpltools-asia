# Wintun runtime

This directory contains the user-mode Wintun runtime used by `wintun-pipe.exe`.

- `wintun.dll` version 0.14.1
- SHA-256: `E5DA8447DC2C320EDC0FC52FA01885C103DE8C118481F683643CACC3220DAFCE`
- Source of this copy: local installed `v2rayN-windows-64\bin\xray\wintun.dll`
- Upstream: https://www.wireguard.com/wintun/

`wintun-pipe.exe` is compiled from `../wintun-pipe.cs`:

```powershell
cd D:\New-PP-Iris\network-map
.\client\scripts\build-wintun-helper.ps1
```

The helper only creates a Wintun adapter and moves raw IP packets between the
adapter and a length-prefixed binary pipe. Routing, IP/UDP parsing, tunnel
transport and all game logic remain in Node.js.
