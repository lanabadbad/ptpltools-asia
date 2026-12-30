// Raw IPv4/IPv6 + UDP helpers used by the local TUN forwarder. No native
// dependencies; the Wintun helper only moves complete IP packets.
import net from 'node:net';

const IPV4_PROTOCOL_UDP = 17;
const IPV6_NEXT_UDP = 17;

function parseIPv4(address) {
  const parts = address.split('.');
  if (parts.length !== 4) throw new Error(`invalid IPv4 address: ${address}`);
  return Buffer.from(parts.map((part) => {
    if (!/^\d{1,3}$/.test(part)) throw new Error(`invalid IPv4 address: ${address}`);
    const value = Number(part);
    if (value > 255) throw new Error(`invalid IPv4 address: ${address}`);
    return value;
  }));
}

function formatIPv4(buffer) {
  return `${buffer[0]}.${buffer[1]}.${buffer[2]}.${buffer[3]}`;
}

function parseIPv6(address) {
  let text = address;
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (!text || text.includes(':::')) throw new Error(`invalid IPv6 address: ${address}`);
  const halves = text.split('::');
  if (halves.length > 2) throw new Error(`invalid IPv6 address: ${address}`);
  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(':');
    const result = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.includes('.')) {
        if (index !== tokens.length - 1) throw new Error(`invalid IPv6 address: ${address}`);
        const v4 = parseIPv4(token);
        result.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) throw new Error(`invalid IPv6 address: ${address}`);
        result.push(parseInt(token, 16));
      }
    }
    return result;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  let hextets;
  if (halves.length === 2) {
    const zeros = 8 - left.length - right.length;
    if (zeros < 0) throw new Error(`invalid IPv6 address: ${address}`);
    hextets = [...left, ...new Array(zeros).fill(0), ...right];
  } else {
    hextets = left;
  }
  if (hextets.length !== 8) throw new Error(`invalid IPv6 address: ${address}`);
  const buffer = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) buffer.writeUInt16BE(hextets[i], i * 2);
  return buffer;
}

function formatIPv6(buffer) {
  const hextets = [];
  for (let i = 0; i < 8; i += 1) hextets.push(buffer.readUInt16BE(i * 2));
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8;) {
    if (hextets[i] !== 0) {
      i += 1;
      continue;
    }
    let end = i;
    while (end < 8 && hextets[end] === 0) end += 1;
    if (end - i >= 2 && end - i > bestLength) {
      bestStart = i;
      bestLength = end - i;
    }
    i = end;
  }
  if (bestStart < 0) return hextets.map((value) => value.toString(16)).join(':');
  const left = hextets.slice(0, bestStart).map((value) => value.toString(16)).join(':');
  const right = hextets.slice(bestStart + bestLength).map((value) => value.toString(16)).join(':');
  return `${left}::${right}`;
}

/** True when address lies in the given IPv4/IPv6 CIDR. */
function ipInCidr(address, cidr) {
  const text = String(cidr || '').trim();
  const slash = text.lastIndexOf('/');
  if (slash <= 0) throw new Error(`invalid CIDR: ${cidr}`);
  const network = text.slice(0, slash);
  const prefix = Number(text.slice(slash + 1));
  const version = net.isIP(address);
  const networkVersion = net.isIP(network);
  if (!version || version !== networkVersion) return false;
  const max = version === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) throw new Error(`invalid CIDR: ${cidr}`);
  const addressBytes = version === 4 ? parseIPv4(address) : parseIPv6(address);
  const networkBytes = version === 4 ? parseIPv4(network) : parseIPv6(network);
  const fullBytes = Math.floor(prefix / 8);
  for (let i = 0; i < fullBytes; i += 1) {
    if (addressBytes[i] !== networkBytes[i]) return false;
  }
  const remainingBits = prefix % 8;
  if (!remainingBits) return true;
  const mask = (0xff << (8 - remainingBits)) & 0xff;
  return (addressBytes[fullBytes] & mask) === (networkBytes[fullBytes] & mask);
}

function internetChecksum(buffer) {
  let sum = 0;
  for (let i = 0; i + 1 < buffer.length; i += 2) {
    sum += (buffer[i] << 8) | buffer[i + 1];
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  if (buffer.length % 2) {
    sum += buffer[buffer.length - 1] << 8;
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
  return (~sum) & 0xffff;
}

/**
 * Parse an unfragmented IPv4/IPv6 UDP packet. Returns null for non-UDP or
 * fragmented packets; the TUN forwarder only needs normal game datagrams.
 */
function parseIpPacket(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 1) return null;
  const version = buffer[0] >> 4;
  if (version === 4) {
    if (buffer.length < 20) return null;
    const ihl = (buffer[0] & 0x0f) * 4;
    if (ihl < 20 || ihl > buffer.length) return null;
    const totalLength = buffer.readUInt16BE(2);
    if (totalLength < ihl + 8 || totalLength > buffer.length) return null;
    if (buffer[9] !== IPV4_PROTOCOL_UDP) return null;
    const flagsAndOffset = buffer.readUInt16BE(6);
    const fragmentOffset = flagsAndOffset & 0x1fff;
    const moreFragments = (flagsAndOffset & 0x2000) !== 0;
    if (fragmentOffset || moreFragments) return null;
    const src = formatIPv4(buffer.subarray(12, 16));
    const dst = formatIPv4(buffer.subarray(16, 20));
    return parseUdp(buffer, ihl, totalLength, 'IPv4', src, dst);
  }
  if (version === 6) {
    if (buffer.length < 40) return null;
    const payloadLength = buffer.readUInt16BE(4);
    const totalLength = 40 + payloadLength;
    if (payloadLength < 8 || totalLength > buffer.length) return null;
    const src = formatIPv6(buffer.subarray(8, 24));
    const dst = formatIPv6(buffer.subarray(24, 40));
    let offset = 40;
    let nextHeader = buffer[6];
    // Walk the common extension headers. Fragmented IPv6 packets are skipped.
    while (nextHeader !== IPV6_NEXT_UDP) {
      if (nextHeader === 44) return null;
      if (![0, 43, 60].includes(nextHeader)) return null;
      if (offset + 2 > totalLength) return null;
      const extensionLength = (buffer[offset + 1] + 1) * 8;
      if (offset + extensionLength > totalLength) return null;
      nextHeader = buffer[offset];
      offset += extensionLength;
    }
    return parseUdp(buffer, offset, totalLength, 'IPv6', src, dst);
  }
  return null;
}

function parseUdp(buffer, offset, totalLength, family, src, dst) {
  if (offset + 8 > totalLength) return null;
  const udpLength = buffer.readUInt16BE(offset + 4);
  if (udpLength < 8 || offset + udpLength > totalLength) return null;
  const payload = Buffer.from(buffer.subarray(offset + 8, offset + udpLength));
  return {
    family,
    src,
    dst,
    sport: buffer.readUInt16BE(offset),
    dport: buffer.readUInt16BE(offset + 2),
    payload,
  };
}

function addressBytes(address, family) {
  if (family === 'IPv4') return parseIPv4(address);
  return parseIPv6(address);
}

function udpChecksum(family, srcBytes, dstBytes, udpPacket) {
  if (family === 'IPv4') {
    const pseudo = Buffer.alloc(12);
    srcBytes.copy(pseudo, 0);
    dstBytes.copy(pseudo, 4);
    pseudo[9] = IPV4_PROTOCOL_UDP;
    pseudo.writeUInt16BE(udpPacket.length, 10);
    return internetChecksum(Buffer.concat([pseudo, udpPacket]));
  }
  const pseudo = Buffer.alloc(40);
  srcBytes.copy(pseudo, 0);
  dstBytes.copy(pseudo, 16);
  pseudo.writeUInt32BE(udpPacket.length, 32);
  pseudo[39] = IPV6_NEXT_UDP;
  return internetChecksum(Buffer.concat([pseudo, udpPacket]));
}

/** Build an unfragmented IPv4/IPv6 UDP packet from addresses and payload. */
function buildIpPacket({ src, dst, sport, dport, payload }) {
  if (!Buffer.isBuffer(payload)) throw new TypeError('payload must be a Buffer');
  const srcVersion = net.isIP(src);
  const dstVersion = net.isIP(dst);
  if (!srcVersion || srcVersion !== dstVersion) throw new Error('src and dst must be the same IP family');
  if (!Number.isInteger(sport) || !Number.isInteger(dport)
    || sport < 0 || sport > 65535 || dport < 0 || dport > 65535) {
    throw new Error('invalid UDP port');
  }
  const udpLength = 8 + payload.length;
  if (udpLength > 65535) throw new Error('UDP packet too large');
  const udp = Buffer.alloc(udpLength);
  udp.writeUInt16BE(sport, 0);
  udp.writeUInt16BE(dport, 2);
  udp.writeUInt16BE(udpLength, 4);
  payload.copy(udp, 8);
  const family = srcVersion === 4 ? 'IPv4' : 'IPv6';
  const srcBytes = addressBytes(src, family);
  const dstBytes = addressBytes(dst, family);
  const checksum = udpChecksum(family, srcBytes, dstBytes, udp);
  udp.writeUInt16BE(checksum === 0 ? 0xffff : checksum, 6);
  if (family === 'IPv4') {
    const packet = Buffer.alloc(20 + udp.length);
    packet[0] = 0x45;
    packet.writeUInt16BE(packet.length, 2);
    packet.writeUInt16BE(0x4000, 6);
    packet[8] = 64;
    packet[9] = IPV4_PROTOCOL_UDP;
    srcBytes.copy(packet, 12);
    dstBytes.copy(packet, 16);
    packet.writeUInt16BE(internetChecksum(packet.subarray(0, 20)), 10);
    udp.copy(packet, 20);
    return packet;
  }
  const packet = Buffer.alloc(40 + udp.length);
  packet[0] = 0x60;
  packet.writeUInt16BE(udp.length, 4);
  packet[6] = IPV6_NEXT_UDP;
  packet[7] = 64;
  srcBytes.copy(packet, 8);
  dstBytes.copy(packet, 24);
  udp.copy(packet, 40);
  return packet;
}

export {
  parseIpPacket,
  buildIpPacket,
  parseIPv4,
  formatIPv4,
  parseIPv6,
  formatIPv6,
  internetChecksum,
  ipInCidr,
};
