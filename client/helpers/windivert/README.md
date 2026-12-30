# WinDivert runtime

Used by `client/local-proxy.js` for process-scoped UDP interception on Windows.

- Upstream: https://github.com/basil00/WinDivert
- Version: 2.2.2
- `WinDivert.dll` SHA-256: `C1E060EE19444A259B2162F8AF0F3FE8C4428A1C6F694DCE20DE194AC8D7D9A2`
- `WinDivert64.sys` SHA-256: `8DA085332782708D8767BCACE5327A6EC7283C17CFB85E40B03CD2323A90DDC2`
- License: see `LICENSE` (WinDivert 2.2.2 distribution)

`windivert-pipe.exe` is compiled from `../windivert-pipe.cs`:

```powershell
cd D:\New-PP-Iris\network-map
.\client\scripts\build-windivert-helper.ps1
```

The helper runs in the WinDivert NETWORK layer. It drops matching outbound UDP
packets and writes them to the Node parent; the Node parent sends them through
the remote relay and writes returned packets back to the helper, which injects
them into the local inbound path.

WinDivert's network layer cannot evaluate a `processId` predicate directly, so
the local proxy determines the game process's UDP source ports through the
Windows UDP endpoint table and passes those ports in the WinDivert filter.
