# Shared

`ip-udp.js`：IPv4/IPv6 UDP 包解析、构造、校验和与 CIDR 过滤。被本机 `client/local-proxy.js`、`client/local-tun.js` 和远端 `server/src/relay.js` 共用。

其它协议/消息解析模块目前由 server 端使用，放在 `server/src/`。
