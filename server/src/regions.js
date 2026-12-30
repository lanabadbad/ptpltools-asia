// Server region definitions shared by relay/decoder/dashboard.
// Asia-exclusive profile. The region registry contains only the Asia server;
// the decoder still uses the observed host/UID hints to identify Asia sessions.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HEREDIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.resolve(HEREDIR, '..', 'data', 'regions.json');

let cached = null;
const load = () => {
  if (cached) return cached;
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const regions = Array.isArray(raw.regions) ? raw.regions.filter((r) => r && typeof r.id === 'string') : [];
    cached = { defaultRegion: raw.defaultRegion || 'asia', regions };
  } catch {
    cached = { defaultRegion: 'asia', regions: [] };
  }
  return cached;
};

export const REGION_LIST = () => load().regions;
export const DEFAULT_REGION_ID = () => load().defaultRegion;

export function normalizeRegionId(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return null;
  for (const r of load().regions) {
    if (r.id.toLowerCase() === raw) return r.id;
    if (r.label && r.label.toLowerCase() === raw) return r.id;
    if (r.shortLabel && r.shortLabel.toLowerCase() === raw) return r.id;
    if (raw === 'tw/hk/mo' && r.id === 'tw-hk-mo') return r.id;
    if (raw === 'na' && r.id === 'america') return r.id;
    if (raw === 'eu' && r.id === 'europe') return r.id;
  }
  return null;
}

export function getRegion(value) {
  if (!value) return null;
  const id = normalizeRegionId(value);
  if (!id) return null;
  return load().regions.find((r) => r.id === id) || null;
}

export function defaultRegion() {
  const data = load();
  return data.regions.find((r) => r.id === data.defaultRegion) || data.regions[0] || null;
}

// Region detection hints: server IPs we observed for each region, and the
// leading UID digit assigned by each regional server pool. Kept as hints only;
// an unknown value simply falls back to the configured region.
export function detectRegion({ uid = null, host = null, port = null } = {}) {
  const regions = load().regions;
  const hostKey = host ? String(host).trim() : '';
  if (hostKey) {
    const byHost = regions.find((r) => Array.isArray(r.serverHosts) && r.serverHosts.includes(hostKey));
    if (byHost) return byHost;
  }
  if (uid !== null && uid !== undefined) {
    const s = String(uid).trim();
    if (s.length >= 6) {
      const byUid = regions.find((r) => r.uidPrefix && s.startsWith(r.uidPrefix));
      if (byUid) return byUid;
    }
  }
  return null;
}
