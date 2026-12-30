// Prints key=value lines from client-config.json for the .cmd launcher.
// Usage (from the project root): node server/tools/read-config.cjs
const fs = require('fs');
const path = require('path');
let cfg = {};
try {
  cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'client-config.json'), 'utf8').replace(/^\uFEFF/, ''));
} catch { /* missing/invalid config -> empty values */ }
let regions = [];
try {
  const data = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'server', 'data', 'regions.json'), 'utf8').replace(/^\uFEFF/, ''));
  regions = Array.isArray(data.regions) ? data.regions : [];
} catch { /* optional */ }
const pick = (k, fallback = '') => {
  const v = cfg[k];
  return v === undefined || v === null ? fallback : String(v);
};
const regionId = pick('region').toLowerCase();
const regionInfo = regions.find((r) => r && String(r.id).toLowerCase() === regionId);
const gamePort = regionInfo && Number.isFinite(Number(regionInfo.gamePort))
  ? Number(regionInfo.gamePort)
  : pick('gamePort', '5341');
process.stdout.write(`token=${pick('token')}\n`);
process.stdout.write(`gameProcess=${pick('gameProcess', 'PetitPlanet')}\n`);
process.stdout.write(`relayPort=${pick('relayPort', '9443')}\n`);
process.stdout.write(`region=${regionId}\n`);
process.stdout.write(`regionLabel=${regionInfo ? regionInfo.label : ''}\n`);
process.stdout.write(`gamePort=${gamePort}\n`);
