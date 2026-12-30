// Minimal protobuf wire-format reader (no schema).
//
// The game's packets carry plain protobuf messages whose .proto is not
// shipped with the client, so this reader is schema-less: it walks the wire
// format and returns field numbers + values, recursively probing
// length-delimited fields to see whether they look like nested messages.

const textDecoder = new TextDecoder('utf-8', { fatal: false });

function readVarint(buf, pos) {
  let value = 0n;
  let shift = 0n;
  let count = 0;
  while (pos < buf.length && count < 10) {
    const byte = buf[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return { value, pos };
    shift += 7n;
    count += 1;
  }
  return null;
}

function printableRatio(text) {
  if (!text.length) return 0;
  let ok = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if ((c >= 0x20 && c < 0x7f) || c === 9 || c === 10 || c === 13) ok += 1;
  }
  return ok / text.length;
}

function asNumber(value) {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

// Decode a length-delimited payload as a nested message if it parses cleanly.
function tryNested(buf, depth) {
  if (depth <= 0 || buf.length < 2) return null;
  const parsed = readMessage(buf, depth - 1, true);
  if (!parsed || !parsed.fields.length) return null;
  return parsed;
}

export function readMessage(buf, depth = 4, nested = false) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRead = readVarint(buf, pos);
    if (!tagRead) return null;
    pos = tagRead.pos;
    const tag = Number(tagRead.value);
    if (tag <= 0) return null;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 0 || field > 536870911) return null;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) return null;
      pos = v.pos;
      fields.push({ f: field, w: 0, v: asNumber(v.value) });
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return null;
      const slice = buf.subarray(pos, pos + 8);
      pos += 8;
      fields.push({
        f: field, w: 1,
        v: slice.readBigUInt64LE(0).toString(),
        d: slice.readDoubleLE(0),
      });
    } else if (wire === 2) {
      const lenRead = readVarint(buf, pos);
      if (!lenRead) return null;
      pos = lenRead.pos;
      const len = Number(lenRead.value);
      if (!Number.isFinite(len) || len < 0 || pos + len > buf.length) return null;
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      const entry = { f: field, w: 2, len };
      if (len && len <= 4096) {
        const text = textDecoder.decode(slice);
        if (printableRatio(text) >= 0.92) entry.s = text;
      }
      const child = nested ? null : tryNested(slice, depth);
      if (child) entry.m = child.fields;
      else entry.hex = Buffer.from(slice.subarray(0, 96)).toString('hex');
      fields.push(entry);
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return null;
      const slice = buf.subarray(pos, pos + 4);
      pos += 4;
      fields.push({
        f: field, w: 5,
        v: slice.readUInt32LE(0),
        f32: slice.readFloatLE(0),
      });
    } else if (wire === 3 || wire === 4) {
      // deprecated groups: not used by protobuf C# generator, refuse
      return null;
    } else {
      return null;
    }
    if (fields.length > 4096) return null;
  }
  return { fields };
}

export function decodeMessage(buf) {
  const parsed = readMessage(buf, 5, false);
  if (!parsed) return null;
  return parsed.fields;
}

// Compact single-line rendering used by log lines.
export function summarize(fields, limit = 60) {
  const parts = [];
  for (const entry of fields.slice(0, limit)) {
    if (entry.m) parts.push(`${entry.f}:{${entry.m.length}f}`);
    else if (entry.s !== undefined) parts.push(`${entry.f}:"${entry.s.slice(0, 24)}"`);
    else if (entry.w === 0) parts.push(`${entry.f}=${entry.v}`);
    else if (entry.w === 1) parts.push(`${entry.f}=d${entry.d}`);
    else if (entry.w === 5) parts.push(`${entry.f}=f${entry.f32}`);
    else parts.push(`${entry.f}=[${entry.len}b]`);
  }
  if (fields.length > limit) parts.push(`...(${fields.length})`);
  return parts.join(' ');
}
