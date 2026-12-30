// Minimal protobuf + game-frame writers used to inject client->server requests
// (auto capture / auto eat) into the tunnel.
//
// Frame layout (see decoder.js):
//   45 67 | cmdId u16be | headLen u16be | bodyLen u32be | head | body | 89 ab

export function writeVarint(out, value) {
  let v = typeof value === 'bigint' ? value : BigInt(Math.max(0, Math.trunc(Number(value) || 0)));
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
}

export function pbVarint(field, value) {
  const out = [];
  writeVarint(out, (field << 3) | 0);
  writeVarint(out, value);
  return Buffer.from(out);
}

export function pbBytes(field, payload) {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const out = [];
  writeVarint(out, (field << 3) | 2);
  writeVarint(out, bytes.length);
  return Buffer.concat([Buffer.from(out), bytes]);
}

export function pbMessage(field, parts) {
  return pbBytes(field, Buffer.concat(parts));
}

export function buildFrame(cmdId, headBuf, bodyBuf) {
  const head = Buffer.isBuffer(headBuf) ? headBuf : Buffer.alloc(0);
  const body = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.alloc(0);
  const out = Buffer.alloc(12 + head.length + body.length);
  out.writeUInt16LE(0x6745, 0);
  out.writeUInt16BE(cmdId, 2);
  out.writeUInt16BE(head.length, 4);
  out.writeUInt32BE(body.length, 6);
  head.copy(out, 10);
  body.copy(out, 10 + head.length);
  out.writeUInt16LE(0xab89, 10 + head.length + body.length);
  return out;
}

// Proto.PacketHead subset used by client->server requests:
//   2 rpcId, 3 clientSequenceId, 6 sentMs
export function buildHead({ rpcId = null, clientSequenceId = null, sentMs = Date.now() } = {}) {
  const parts = [];
  if (rpcId !== null && rpcId !== undefined) parts.push(pbVarint(2, rpcId));
  if (clientSequenceId !== null && clientSequenceId !== undefined) parts.push(pbVarint(3, clientSequenceId));
  if (sentMs !== null && sentMs !== undefined) parts.push(pbVarint(6, sentMs));
  return Buffer.concat(parts);
}
