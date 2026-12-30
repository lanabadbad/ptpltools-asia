// Deep protobuf wire parser used for semantic extraction.
//
// Unlike proto.js (which stops after a couple of levels to keep the recent-frame
// summaries cheap), this walks nested length-delimited fields up to a generous
// depth and keeps floats / doubles as numbers, so message schemas can be read
// by field number (see decoder.js SEMANTIC section).

function readVarint(buf, pos) {
  let value = 0;
  let scale = 1;
  let count = 0;
  while (pos < buf.length) {
    const byte = buf[pos++];
    value += (byte & 0x7f) * scale;
    if (!(byte & 0x80)) return { value, pos };
    scale *= 128;
    if (count++ > 9) return null;
  }
  return null;
}

function tryMessage(buf, depth) {
  if (!buf.length || depth > 8) return null;
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) return null;
    pos = tag.pos;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (field === 0) return null;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) return null;
      pos = v.pos;
      out.push({ f: field, w: 0, v: v.value });
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return null;
      out.push({ f: field, w: 5, f32: buf.readFloatLE(pos) });
      pos += 4;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return null;
      out.push({ f: field, w: 1, d: buf.readDoubleLE(pos), u64: buf.readBigUInt64LE(pos) });
      pos += 8;
    } else if (wire === 2) {
      const l = readVarint(buf, pos);
      if (!l) return null;
      pos = l.pos;
      const len = l.value;
      if (len < 0 || pos + len > buf.length) return null;
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      const entry = { f: field, w: 2, len, raw: slice };
      if (len >= 2 && len <= 600 && depth < 8) {
        const sub = tryMessage(slice, depth + 1);
        if (sub && sub.length) entry.m = sub;
      }
      if (!entry.m && len >= 1 && len <= 64) {
        const text = Buffer.from(slice).toString('utf8');
        // eslint-disable-next-line no-control-regex
        if (/^[\x20-\x7e\u00a0-\uFFFF]+$/.test(text)) entry.txt = text;
      }
      out.push(entry);
    } else if (wire === 3 || wire === 4) {
      return null;
    } else {
      return null;
    }
    if (out.length > 8192) return null;
  }
  return out;
}

// Parse a protobuf message body into: [{ f, w, v?, f32?, d?, u64?, m?, raw?, txt? }].
export function parseDeep(buf) {
  if (!buf || !buf.length) return [];
  return tryMessage(buf, 0) || [];
}

export function pfield(fields, n) {
  if (!fields) return undefined;
  for (const e of fields) if (e.f === n) return e;
  return undefined;
}

export function pfields(fields, n) {
  return (fields || []).filter((e) => e.f === n);
}

export function numOf(entry, fallback = null) {
  if (!entry) return fallback;
  if (entry.v !== undefined) return entry.v;
  if (entry.f32 !== undefined) return entry.f32;
  if (entry.d !== undefined) return entry.d;
  return fallback;
}

// The movement/transform component ("PosAndRot"):
//   field 100 { f1 { f1: x, f2: y, f3: z }   f2 { f2: yawDeg } | f101 ... }
export function readTransform(fields) {
  const c = pfield(fields, 100);
  if (!c || !c.m) return null;
  const posMsg = pfield(c.m, 1);
  let pos = null;
  if (posMsg && posMsg.m) {
    const x = numOf(pfield(posMsg.m, 1));
    const y = numOf(pfield(posMsg.m, 2));
    const z = numOf(pfield(posMsg.m, 3));
    if (typeof x === 'number' && typeof y === 'number' && typeof z === 'number') pos = { x, y, z };
  }
  let yaw = null;
  const rot = pfield(c.m, 2);
  if (rot && rot.m) {
    const yawEntry = pfield(rot.m, 2);
    if (yawEntry && yawEntry.f32 !== undefined) yaw = yawEntry.f32;
  }
  return pos ? { pos, yaw } : null;
}
