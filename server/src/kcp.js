// Passive KCP reassembler used by the relay to rebuild the game's messages
// from the UDP datagrams it forwards.
//
// The relay is not a KCP peer: it never sends ACKs or retransmits. It just
// mirrors the receive window of one direction (client->server or
// server->client), drains PUSH segments in sequence order and stitches
// fragments (frg) into complete messages.
//
// Wire format is NOT standard ikcp: kcpnet.dll prefixes every segment with
// conv+token (see the segment builder at RVA 0x116a0), and the payload is
// passed through verbatim. One datagram may hold several segments back to back:
//
//   offset 0   u32le  conv
//   offset 4   u32le  token
//   offset 8   u8     cmd   (0x51 PUSH, 0x52 ACK, 0x53 WASK, 0x54 WINS)
//   offset 9   u8     frg
//   offset 10  u16le  wnd
//   offset 12  u32le  ts
//   offset 16  u32le  sn
//   offset 20  u32le  una
//   offset 24  u32le  len
//   offset 28  u32le  crc32 (0 in our captures, byte check disabled)
//   offset 32  data[len]
//
// kcpnet control packets (ping/disconnect/...) are 20 bytes and never match
// the PUSH/ACK header: they are ignored by parseSegments.

export const CMD_PUSH = 0x51;
export const CMD_ACK = 0x52;
export const CMD_WASK = 0x53;
export const CMD_WINS = 0x54;
export const SEG_HEADER_SIZE = 32;

export function parseSegments(payload) {
  const segments = [];
  let pos = 0;
  while (pos + SEG_HEADER_SIZE <= payload.length) {
    const conv = payload.readUInt32LE(pos);
    const token = payload.readUInt32LE(pos + 4);
    const cmd = payload[pos + 8];
    const frg = payload[pos + 9];
    const wnd = payload.readUInt16LE(pos + 10);
    const ts = payload.readUInt32LE(pos + 12);
    const sn = payload.readUInt32LE(pos + 16);
    const una = payload.readUInt32LE(pos + 20);
    const len = payload.readUInt32LE(pos + 24);
    const check = payload.readUInt32LE(pos + 28);
    if (cmd !== CMD_PUSH && cmd !== CMD_ACK && cmd !== CMD_WASK && cmd !== CMD_WINS) break;
    if (len > payload.length - pos - SEG_HEADER_SIZE) break; // truncated datagram
    const data = payload.subarray(pos + SEG_HEADER_SIZE, pos + SEG_HEADER_SIZE + len);
    segments.push({ pos, conv, token, cmd, frg, wnd, ts, sn, una, len, check, data });
    pos += SEG_HEADER_SIZE + len;
  }
  return { segments, consumed: pos };
}

export class KcpStream {
  constructor(name) {
    this.name = name;
    this.conv = null;
    this.nextSn = null;
    this.pending = new Map(); // sn -> { data, frg }
    this.una = null;
    this.fragments = [];
    this.fragmentsSn = null;
    this.stats = {
      packets: 0,      // UDP datagrams that decoded as KCP
      segments: 0,     // total segments seen
      pushes: 0,
      acks: 0,
      messages: 0,     // completed messages
      pending: 0,      // out-of-order segments currently buffered
      resyncs: 0,      // gaps we gave up on
      ackSkips: 0,     // segments skipped because they are ack/window control
      duplicates: 0,
    };
  }

  // Feed one UDP datagram payload; returns complete message Buffers.
  //
  // kcpnet keeps two INDEPENDENT send-sequence spaces (one per direction), so
  // the `una` carried by this direction's segments acknowledges the PEER
  // stream's sn, not ours.  `peer` is the opposite KcpStream; its ack
  // progress (`una`) is what lets us drop gaps of our own stream.
  feed(payload, peer = null) {
    if (!payload || payload.length < SEG_HEADER_SIZE) return [];
    const { segments } = parseSegments(payload);
    if (!segments.length) return [];
    this.stats.packets += 1;
    const messages = [];
    for (const seg of segments) {
      this.stats.segments += 1;
      if (this.conv === null) this.conv = seg.conv;
      else if (seg.conv !== this.conv) {
        // new KCP connection (reconnect / new login): sn spaces restart
        this.conv = seg.conv;
        this.reset();
        this.stats.reconnects = (this.stats.reconnects || 0) + 1;
      }
      if (peer) peer.notePeerAck(seg.una);
      if (seg.cmd === CMD_PUSH) {
        this.stats.pushes += 1;
        this.onPush(seg, messages);
      } else {
        // ack / window probe / window size: no payload to reassemble
        this.stats.ackSkips += 1;
        if (seg.cmd === CMD_ACK) this.stats.acks += 1;
      }
      this.prune();
    }
    this.stats.pending = this.pending.size;
    return messages;
  }

  notePeerAck(una) {
    if (this.una === null || una > this.una) this.una = una;
  }

  onPush(seg, messages) {
    if (this.nextSn === null) this.nextSn = seg.sn;
    if (seg.sn < this.nextSn) { this.stats.duplicates += 1; return; }
    if (seg.sn > this.nextSn) {
      if (!this.pending.has(seg.sn)) this.pending.set(seg.sn, { data: seg.data, frg: seg.frg });
    }
    if (seg.sn === this.nextSn) this.accept(seg.sn, seg.data, seg.frg, messages);
    this.drain(messages);
  }

  drain(messages) {
    let progressed = true;
    while (progressed) {
      progressed = false;
      if (this.pending.has(this.nextSn)) {
        const seg = this.pending.get(this.nextSn);
        this.pending.delete(this.nextSn);
        this.accept(this.nextSn, seg.data, seg.frg, messages);
        progressed = true;
      }
    }
    // A gap that the peer already acknowledged past (una) can never arrive now.
    if (!this.pending.size) return;
    if (this.una !== null && this.nextSn < this.una) {
      let lowest = null;
      for (const sn of this.pending.keys()) if (lowest === null || sn < lowest) lowest = sn;
      this.stats.resyncs += 1;
      this.nextSn = lowest;
      this.fragments = [];
      this.drain(messages);
    }
  }

  accept(sn, data, frg, messages) {
    this.nextSn = sn + 1;
    if (frg > 0) {
      this.fragments.push(Buffer.from(data));
      return;
    }
    if (this.fragments.length) {
      this.fragments.push(Buffer.from(data));
      const message = Buffer.concat(this.fragments);
      this.fragments = [];
      this.stats.messages += 1;
      messages.push(message);
      return;
    }
    this.stats.messages += 1;
    messages.push(Buffer.from(data));
  }

  prune() {
    if (this.una === null) return;
    for (const sn of [...this.pending.keys()]) {
      if (sn < this.una) this.pending.delete(sn);
    }
    if (this.nextSn !== null && this.nextSn < this.una) {
      // everything below una is gone for good; jump to una so old losses
      // don't stall the stream forever
      this.stats.resyncs += 1;
      this.nextSn = this.una;
      this.fragments = [];
    }
  }

  reset() {
    this.nextSn = null;
    this.pending.clear();
    this.fragments = [];
    this.una = null;
  }
}
