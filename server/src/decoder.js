// Game traffic decoder: KCP -> frame -> protobuf, feeding the relay status
// counters, the local map page and the auto capture / auto eat features.
//
// Wire format recovered from GameAssembly.dll:
//   F0DEC767047ED33D.B4770E924BF877E8  (parse frame from span)
//   BD61BA4E647DFE93.E84417B4782BA310  (parse frame head)
//
//   offset 0   u16le  0x6745              head magic ("45 67")
//   offset 2   u16be  cmdId
//   offset 4   u16be  headLen
//   offset 6   u32be  bodyLen
//   offset 10  head    Proto.PacketHead (protobuf), headLen bytes
//   +headLen   body    proto message for cmdId, bodyLen bytes
//   last 2     u16le  0xab89              end magic ("89 AB")
//
// Total frame size = 12 + headLen + bodyLen.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { KcpStream } from './kcp.js';
import { decodeMessage, summarize } from './proto.js';
import { parseDeep, pfield, pfields, numOf, readTransform, readVarintBig, varintBigOf } from './deep.js';
import { buildFrame, buildHead, pbVarint, pbMessage, pbBytes, writeVarint } from './proto-build.js';
import { creatureInfo, foodInfo, ingredientInfo, parseIngredientSlots, ingredientMatchesSlot, nameZhOf } from './catalog.js';
import { detectRegion, getRegion, defaultRegion } from './regions.js';

const HEREDIR = path.dirname(fileURLToPath(import.meta.url));

// Config id -> [[name, entityType, objectType, kind], ...] extracted from the
// game's ExcelData/EntityCfg.json (see tools/gen-entity-cfg.mjs). Kind is one
// of fish / insect / shore / shell / archpor for creature entities.
let ENTITY_CFG = {};
try {
  ENTITY_CFG = JSON.parse(fs.readFileSync(path.join(HEREDIR, '..', 'data', 'entity-cfg.json'), 'utf8'));
} catch { /* creature names unavailable */ }

// Cmd id -> proto message name ("MapPlayAttackReq" ...) extracted from the
// game's assembly (see decomp cmd-map.json). Used to label packets on the
// dashboard instead of showing bare command numbers.
let CMD_NAMES = {};
try {
  CMD_NAMES = JSON.parse(fs.readFileSync(path.join(HEREDIR, '..', 'data', 'cmd-names.json'), 'utf8'));
} catch { /* command names unavailable */ }

export function cmdName(id) {
  return CMD_NAMES[String(id)] || null;
}

function resolveEntityCfg(configId, entityType) {
  const rows = ENTITY_CFG[configId];
  if (!rows || !rows.length) return null;
  let pick = rows.find((r) => r[1] === entityType);
  if (!pick) pick = rows.find((r) => r[3]) || rows[0];
  const named = rows.find((r) => r[3]);
  return {
    name: pick[0] || (named && named[0]) || '',
    type: pick[1],
    objectType: pick[2],
    kind: pick[3] || (named && named[3]) || '',
  };
}

// The game XORs every logical message with a static byte[] table
// (BE7C37901D88AE7B.B51DEDA5CCFF639D: data[i] ^= arr[i % arr.Length]),
// restarting at index 0 for each message.
function loadKeyFile(file) {
  try {
    const key = fs.readFileSync(file);
    return key && key.length ? key : null;
  } catch {
    return null;
  }
}

const BOOTSTRAP_KEY_FILE = path.join(HEREDIR, '..', 'data', 'xor-bootstrap-key.bin');
function loadBootstrapKey(file) {
  const key = loadKeyFile(file);
  return key && key.length === 4096 ? key : null;
}

export function xorKeystream(buf, key) {
  if (!key || !key.length) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  const n = key.length;
  for (let i = 0; i < buf.length; i += 1) out[i] = buf[i] ^ key[i % n];
  return out;
}

export const FRAME_HEAD_MAGIC = 0x6745;
export const FRAME_END_MAGIC = 0xab89;
export const FRAME_MIN_SIZE = 12;

// Proto.PacketHead field numbers (from its generated InternalWriteTo /
// InternalMergeFrom in GameAssembly.dll; names from the il2cpp dump).
export const PACKET_HEAD_FIELDS = {
  1: 'packetId', 2: 'rpcId', 3: 'clientSequenceId', 5: 'enetIsReliable',
  6: 'sentMs', 11: 'userId', 12: 'userIp', 13: 'userSessionId',
  21: 'recvTimeMs', 22: 'rpcBeginTimeMs', 24: 'senderAppId', 25: 'senderLoad',
  26: 'spanContextStr', 31: 'sourceService', 32: 'targetService',
  34: 'isSetGameThread', 35: 'gameThreadIndex', 36: 'dispatchId', 37: 'worldId',
};

export function parseFrame(buf) {
  if (!buf || buf.length < FRAME_MIN_SIZE) return null;
  if (buf.readUInt16LE(0) !== FRAME_HEAD_MAGIC) return null;
  const cmdId = buf.readUInt16BE(2);
  const headLen = buf.readUInt16BE(4);
  const bodyLen = buf.readUInt32BE(6);
  const total = 12 + headLen + bodyLen;
  if (bodyLen > 0x200000 || total !== buf.length) return null;
  if (buf.readUInt16LE(10 + headLen + bodyLen) !== FRAME_END_MAGIC) return null;
  return {
    cmdId,
    headLen,
    bodyLen,
    head: buf.subarray(10, 10 + headLen),
    body: buf.subarray(10 + headLen, 10 + headLen + bodyLen),
  };
}

// Find a frame inside a message that might have a small padding/prefix.
export function findFrame(buf) {
  const direct = parseFrame(buf);
  if (direct) return direct;
  for (let i = 2; i + FRAME_MIN_SIZE <= buf.length && i <= 16; i += 1) {
    const frame = parseFrame(buf.subarray(i));
    if (frame) return frame;
  }
  return null;
}

export function decodeHead(head) {
  const fields = decodeMessage(head);
  if (!fields) return null;
  const named = {};
  for (const entry of fields) {
    const name = PACKET_HEAD_FIELDS[entry.f] || `f${entry.f}`;
    named[name] = entry.s !== undefined ? entry.s
      : entry.m ? entry.m
        : entry.w === 5 ? (entry.f32 && Math.abs(entry.f32) > 1e-6 && Math.abs(entry.f32) < 1e9 ? entry.f32 : entry.v)
          : entry.w === 1 ? entry.d
            : entry.v;
  }
  return named;
}

// Split a protobuf body into its raw field chunks: [{ f, raw(Buffer) }].
function rawFields(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    let v = 0, s = 1, c, n = 0;
    do {
      if (pos >= buf.length || n++ > 9) return out;
      c = buf[pos++];
      v += (c & 0x7f) * s;
      s *= 128;
    } while (c & 0x80);
    const f = Math.floor(v / 8);
    const w = v % 8;
    if (w === 0) {
      do {
        if (pos >= buf.length || n++ > 9) return out;
        c = buf[pos++];
      } while (c & 0x80);
    } else if (w === 5) pos += 4;
    else if (w === 1) pos += 8;
    else if (w === 2) {
      let len = 0, s2 = 1;
      do {
        if (pos >= buf.length || n++ > 9) return out;
        c = buf[pos++];
        len += (c & 0x7f) * s2;
        s2 *= 128;
      } while (c & 0x80);
      pos += len;
    } else break;
    if (pos > buf.length) break;
    out.push({ f, raw: buf.subarray(start, pos) });
  }
  return out;
}

// A real capture MapPlayAttackReq (cmd 125) carries the player's playGUID (1),
// the target objGUID (3) and at least one posInList Pos entry (14). Other tool
// swings share cmd 125 but omit posInList, so never let them overwrite the
// capture template.
function isValidCaptureTemplate(fields) {
  if (!Array.isArray(fields) || !fields.length) return false;
  // Tool swings (chop/mine) carry drop-cell span fields f4..f7 and trailing f16;
  // never let them poison the creature-capture template.
  for (const e of fields) {
    if (e && (e.f === 16 || e.f === 4)) return false;
  }
  let hasPlay = false, hasObj = false, hasPos = false;
  for (const e of fields) {
    if (!e) continue;
    const raw = Buffer.isBuffer(e.raw) ? e.raw : Buffer.from(String(e.raw || ''), 'hex');
    if (raw.length < 2) continue;
    if (e.f === 1 && raw[0] === 0x08) hasPlay = true;
    else if (e.f === 3 && raw[0] === 0x18) hasObj = true;
    else if (e.f === 14 && raw[0] === 0x72 && raw.length >= 4) hasPos = true;
  }
  return hasPlay && hasObj && hasPos;
}

const SEMANTIC_CMDS = new Set([
  5001, 5015, 5017, 5018, 10327, 10328, 920, 150, 8967, 10337, 108, 4329, 4314, 4318,
  4589, 4590, 125, 124, 34, 364, 1670, 3403, 1631, 3931, 178, 317, 366,
]);

function emptySemantic() {
  return {
    sceneId: null,
    phase2Ready: false,
    creatures: 0,
    sceneResets: 0,
    opaqueSync: 0,
    staminaPoints: null,
    staminaLimit: null,
    staminaSource: 'none',
  };
}

function emptyAutoCapture() {
  return {
    enabled: false,
    skipOneStar: false,   // ignore rarity-1 creatures in auto capture
    intervalMs: 30,       // legacy floor; the governor gates the real cadence
    paceMs: 0,            // last rate-limit backoff (display)
    running: true,
    captured: 0,
    failed: 0,
    attempts: 0,
    rateLimited: 0,
    currentTarget: null,
    lastError: null,
    nextAt: 0,
    // Adaptive max-speed governor (AIMD). Starts optimistic, cuts hard on a
    // cmd-34 rate-limit, recovers slowly after clean captures.
    governorMs: 45,
    minGapMs: 20,
    maxGapMs: 1200,
    governorFloorMs: 20,  // ratchets up from rejected gaps; recovery stops here
    capturesSinceLimit: 0,
    depth: 2,             // allowed attacks in flight (pipelining)
    maxDepth: 3,
    successStreak: 0,
    cleanSinceBackoff: 0,
    lastLimitAt: 0,       // rate-limit episode guard (bursts count once)
    pendings: new Map(),  // guid -> pending request (multiple may be in flight)
    pending: null,        // latest pending (status/tests)
    acks: [],             // FIFO [{ guid, configId, name, rpcId, at }] accepted, reward pending
    lastAcked: null,      // most recent acked attack (status)
    capturedGuids: new Set(),
  };
}

function emptyAutoEat() {
  return {
    enabled: false,
    fed: 0,
    attempts: 0,
    food: null,
    lastError: null,
    nextAt: 0,
    pendingUntil: 0,
    pendingGuid: null,
    preparedGuid: null,
    preparedAt: 0,
    quickbarAckAt: 0,
    quickbarRetries: 0,
    eatRetries: 0,
    threshold: 5,
    failCount: 0,
    offUntil: 0,
    pendingCur: 0,
    pendingSentAt: 0,
    useTemplateNext: false,
  };
}

function emptyAutoCook() {
  return {
    enabled: false,
    intervalMs: 1200,
    attempts: 0,
    completed: 0,
    failures: 0,
    cmd: null, // learned c2s cook request command id (3935 CookFinishBatchReq)
    responseCmd: null, // learned s2c cook response command id (3936 CookFinishBatchRsp)
    mode: 'batch', // 'batch' = CookFinishBatchReq, 'single' = legacy CookFinishReq
    wireStyle: 'grouped', // batch f2 groups contain repeated f1 GuidCountPair
    recipeId: null,
    stoveGuid: null,
    sceneId: null, // scene where the manual stove cook happened
    stovePos: null, // { x, y, z } of the learned stove entity when known
    isFreeMode: false,
    hadFreeModeField: false,
    groups: [], // [[{ guid, configId, count }]] one ingredient list per cooked portion
    ingredients: [], // flattened [{ guid, configId, count }] for status/allocation
    outputConfigId: null, // cooked food item config learned from the cook response
    outputCount: 0,
    templateHex: null,
    learnedAt: 0,
    learnedFrom: null,
    lastError: null,
    lastResultAt: 0,
    lastResponseAt: 0,
    lastRetcode: null,
    nextAt: 0,
    pendingAt: 0,
    pendingUntil: 0,
    pending: null,
  };
}

function emptyAutoGather() {
  return {
    enabled: false,
    drops: true,     // real floor drops (pickup-flagged entities)
    shells: true,    // beach shells / beachcombing
    trees: true,     // trees / wood nodes (cmd 992)
    plants: true,    // flowers / crops (learned command; 3601 fallback)
    minerals: true,  // ore deposits (cmd 992)
    chests: false,   // chests (cmd 992) - off by default
    rangeM: 25,      // only gather within this distance of the player (0 = unlimited)
    swingMs: 280,    // chop-swing cadence for cmd 992 multi-hit nodes
    paceMs: 0,       // adaptive rate-limit backoff
    attempts: 0,
    picked: 0,
    chopped: 0,
    harvested: 0,
    failed: 0,
    pending: null,
    nextAt: 0,
    lastCategory: null,
    lastError: null,
    // Actions learned from the real client, keyed by category. Each entry is a
    // list of exact bodies (best/newest first) with an interaction signature,
    // so one rejected checkValue/slot variant never becomes a dead end.
    actions: new Map(),
    verbatim: new Map(), // guid -> exact 992 bodyHex (highest-confidence replay)
    learn: { category: null, at: 0, done: null, error: null },
  };
}

function emptyAutoWater() {
  return {
    enabled: false,
    rangeM: 8,        // gather splash targets around the player
    batch: 10,        // max targets per watering-can request
    intervalMs: 350,
    attempts: 0,
    watered: 0,
    failed: 0,
    pending: null,
    nextAt: 0,
    lastError: null,
    learnedAt: 0,
    itemGuid: null,
    itemNum: 1,
    itemF3: 2, // UseItemReq field 3 (observed value 2 for watering can; not sceneId)
    templateHex: null,
    wateredGuids: new Map(), // guid -> at (optimistic, corrected by 5018)
  };
}

// Gather request command ids the decoder learns from the real client.
const GATHER_CMDS = new Set([943, 990, 3601, 992, 348]);

export function createDecoder(options = {}) {
  const log = options.log || (() => {});
  const onFrame = options.onFrame || null;
  const onInject = options.onInject || null; // (frameBuffer) => void (queued to c2s)
  const verbose = options.verbose === true;
  let key = options.key || (options.keyFile === null ? null
    : loadKeyFile(options.keyFile || path.join(HEREDIR, '..', 'keys-key1.bin')));
  let keySource = 'none';
  if (key) keySource = options.key ? 'option' : 'file';
  let manualKeyLock = options.manualKeyLock === true;
  if (manualKeyLock && key) keySource = 'manual';
  let bootstrapKey = null;
  if (options.bootstrapKey) bootstrapKey = Buffer.from(options.bootstrapKey);
  else if (options.bootstrapKeyFile !== null) bootstrapKey = loadBootstrapKey(options.bootstrapKeyFile || BOOTSTRAP_KEY_FILE);
  let derivedK0 = false;
  const streams = {
    c2s: new KcpStream('c2s'),
    s2c: new KcpStream('s2c'),
  };
  const semantic = emptySemantic();
  const counters = {
    gameFrames: 0,
    kcpPackets: 0,
    kcpMessages: 0,
    kcpPending: 0,
    kcpResyncs: 0,
    kcpAckSkips: 0,
    flows: 0,
    ...semantic,
    commands: {},
    decodeErrors: 0,
    unhandledCommands: {},
  };
  const recentFrames = [];
  const commandSchemas = new Map(); // cmdId -> decode(body) => partial semantic update

  // ---- debug mode ----------------------------------------------------
  let packetCaptureSizeBytes = -1;
  const debugInfo = {
    enabled: false,
    tracePackets: false,
    seq: 0,
    maxLogs: 1000,
    logs: [],
    dropped: 0,
    decisions: {
      autoCapture: { at: 0, reason: 'idle', detail: '' },
      autoEat: { at: 0, reason: 'idle', detail: '' },
      autoCook: { at: 0, reason: 'idle', detail: '' },
      autoGather: { at: 0, reason: 'idle', detail: '' },
      autoWater: { at: 0, reason: 'idle', detail: '' },
      rapidSync: { at: 0, reason: 'idle', detail: '' },
      autoRefresh: { at: 0, reason: 'idle', detail: '' },
    },
  };
  const DEBUG_LOG_FILE = options.debugLogFile === undefined
    ? path.join(HEREDIR, '..', 'debug.log')
    : options.debugLogFile;
  function dlog(cat, msg, data, level = 'debug') {
    if (!debugInfo.enabled) return;
    const entry = { at: Date.now(), seq: ++debugInfo.seq, cat, level, msg };
    if (data !== undefined) entry.data = data;
    debugInfo.logs.push(entry);
    if (debugInfo.logs.length > debugInfo.maxLogs) {
      debugInfo.logs.splice(0, debugInfo.logs.length - debugInfo.maxLogs);
      debugInfo.dropped += 1;
    }
    if (DEBUG_LOG_FILE) {
      try {
        try {
          if (fs.existsSync(DEBUG_LOG_FILE) && fs.statSync(DEBUG_LOG_FILE).size > 8 * 1024 * 1024) {
            fs.writeFileSync(DEBUG_LOG_FILE, '', 'utf8');
          }
        } catch { /* ignore size check errors */ }
        const line = new Date(entry.at).toISOString() + ' [' + entry.cat + ']'
          + (entry.level !== 'debug' ? ' (' + entry.level + ')' : '') + ' ' + msg + '\n';
        fs.appendFileSync(DEBUG_LOG_FILE, line, 'utf8');
      } catch { /* file mirroring is best-effort */ }
    }
  }
  function ddecision(kind, reason, detail = '') {
    const cur = debugInfo.decisions[kind];
    if (cur && cur.reason === reason) {
      cur.at = Date.now();
      cur.detail = detail;
      return;
    }
    debugInfo.decisions[kind] = { at: Date.now(), reason, detail };
    dlog('tick', `${kind}: ${reason}${detail ? ' — ' + detail : ''}`, { kind, reason, detail });
  }

  // ---- semantic extraction -------------------------------------------
  const entities = new Map(); // entityId -> { id, x, y, z, yaw, kind, uid, name, lastSeen }
  const creatures = new Map(); // guid -> { guid, configId, type, name, kind, x, y, z, yaw, plane, lastSeen }
  let playerUid = null;
  let playerName = null;
  let playerPos = null;
  let playerEntityId = null;
  let playerGuid = null;
  let sceneEntities = 0;
  let serverHost = null;
  let serverPort = null;
  let configuredRegionId = options.region ? (getRegion(options.region)?.id || options.region) : null;
  let regionMismatchLogged = '';
  // Best-effort cache of the extracted session state so restarting the relay
  // mid-game doesn't lose creatures/templates (the game only sends cmd 5001
  // when it enters a scene).
  const STATE_FILE = options.stateFile === undefined
    ? path.join(HEREDIR, '..', 'state-cache.json')
    : options.stateFile;
  let stateDirty = false;
  let lastStateSave = 0;

  const autoCapture = emptyAutoCapture();
  const autoEat = emptyAutoEat();
  const autoCook = emptyAutoCook();
  // "Cook anywhere" one-shot requests: selected recipe + quantity 1-50.
  const cookAnywhere = {
    pending: null,
    last: null,
    lastError: null,
    attempts: 0,
    completed: 0,
  };
  const cookStoves = new Map(); // guid -> { guid, configId, name, x, z } seen in the scene
  const AUTO_UNSTUCK_DELAY_MS = 500;
  const autoUnstuck = {
    scheduledAt: 0,
    pending: false,
    attempts: 0,
    completed: 0,
    ok: null,
    lastRetcode: null,
    lastAt: 0,
    reason: null,
    lastError: null,
  };
  let autoUnstuckTimer = null;
  const removedBagGuids = new Set();
  let eatCmd = 1619;
  let eatTemplate = Buffer.from('08f0cd0b10011802', 'hex'); // seeded from last real eat request; refreshed on each real one
  // Bag inventory learned from s2c cmd 1631 (PlayerBagDataChangeNotify):
  // each operation carries an Item record where f1=configId, f2=itemGUID, f4=count (0/omitted = removed).
  // f8=isTakeOn, f14=starLevel, f16=sellPrice, f20=colorVariantId (0 = normal, >0 = shiny/radiant).
  const itemBag = new Map(); // guid string -> { guid, configId, count, at, colorVariantId, starLevel, sellPrice, isTakeOn }
  const bagItemIsShiny = (it) => !!(it && Number(it.colorVariantId) > 0);
  // Auto sell: sell every sellable bag stack via PlaySellReq (c2s 178) in
  // batches of at most 99 units. Shiny/radiant variants are NEVER sold.
  const autoSell = {
    running: false,
    queue: [],
    current: null,
    pending: null,
    batchSize: 99,
    delayMs: 100,
    nextAt: 0,
    attempts: 0,
    batches: 0,
    soldUnits: 0,
    completedItems: 0,
    failedItems: 0,
    consecutiveFailures: 0,
    skippedUnsellable: 0,
    rejectedItems: 0,
    consecutiveRejects: 0,
    last: null,
    lastError: null,
    lastAt: 0,
    learnedNpcConfigId: null,
  };
  // Periodic auto sell: when enabled, run autoSellAll every N hours (1-10).
  const autoSellPeriodic = {
    enabled: false,
    hours: 1,
    nextAt: 0,
    lastRunAt: 0,
    lastAttemptAt: 0,
    lastError: null,
  };
  const autoSellPeriodicDelay = () => Math.max(1, Math.min(10, Math.floor(Number(autoSellPeriodic.hours) || 1))) * 3600 * 1000;
  // Scene shop sell lists from s2c 366 MultiNpcShopSellListNotify:
  // npcConfigId -> Map(itemConfigId -> price).
  const sellNpcs = new Map();
  let sellNpcsSceneId = null;
  // Configs the server explicitly rejected as unsellable (retcode 620/601) or
  // that are tools/equipment we must never try to sell.
  const sellUnsellableConfigs = new Set([
    20001, 20003, 20004, 20005, 20006, 20012, 20014, 20015, 20090,
    21500, 21501, 21502, 21503, 21504, 21505, 21506,
  ]);
  const quickFoodSlots = new Map(); // slot index -> { guid, at } (s2c cmd 3931 FoodQuickBarNotify)
  const badFoodUntil = new Map(); // guid -> ms; rejected with retcode 601, skip for a while
  let attackTemplate = null;      // raw field chunks of a real c2s cmd 125
  const dailyLearnedSamples = new Map(); // cmdId(number) -> Set(bodyHex), persisted
  const dailyCodexCache = new Map(); // subType -> Map(level -> takenBool)
  let dailyExpressCache = null;
  let dailyChefLevelCache = 0;
  // Learned real c2s tool-swing templates (chop / mine), kept separate from capture.
  const learnedSwingTemplates = []; // [{ kind, isShovel, f2, f4..f7, f11, f16, f14Offsets, f15Offsets, learnedAt }]
  let lastMoveReportAt = 0;        // timestamp of last real client PlayMoveReq (cmd 150)

  let insectAttackTemplate = null; // last real insect-net capture request (tool 236)
  let attackTemplateAt = 0;
  // Scene refresh: cmd 902 enters the small "home/visit" scene, then a second
  // cmd 902 returns to the creature scene; the server answers each with cmd 5001
  // and sends a fresh creature spawn list on the return.
  const refreshBodies = new Map(); // sceneId -> cmd 902 body that enters it
  refreshBodies.set(10030, Buffer.from('08a44e10adc604', 'hex'));
  refreshBodies.set(10000040, Buffer.from('08a54e10b1c704', 'hex'));
  let lastCreatureSceneId = null;
  let auxSceneId = 10030;
  let lastObserved902 = null; // { body: Buffer, at: ms }
  // Fast travel: every cmd 902 the real client sends is remembered
  // (pointId + pointGuid + body + the scene it led to), so the dashboard can
  // replay it with one click. Labels are user-assigned and persisted.
  const fastTravel = {
    points: new Map(), // pointId -> { pointId, pointGuid, label, sceneId, count, lastAt, bodyHex }
    lastPointId: null, // most recent observed 902 pointId (for 5001 pairing)
    lastPointAt: 0,
  };
  // Scene load handshake: 5001 -> client 5002/5021/5014 -> s2c 5015. Do not
  // inject anything while this is in flight or the client can stall loading.
  let sceneLoading = false;
  let sceneLoadingSince = 0;
  let sceneReadyAt = 0;
  let sceneLoadSeq = 0; // increments on every fresh 5001 scene data payload
  // Stealth same-scene resync (cmd 5026): we keep the fresh 5001 for the
  // decoder/radar/capture, do NOT forward it to the game client (so no loading
  // screen), and complete the 5002/5021/5014 handshake to the server ourselves.
  let sceneBaseFields = { f1: 0, f2: 0, uid: 0 };
  let sceneSyncPendingAt = 0;
  let stealthHide = false;
  let stealthHideAt = 0;
  let suppressServerPacket = false;
  let liveInWorld = false; // client has actually entered the world this session
  let clientSceneIntentAt = 0; // real client asked for a scene enter/transport
  let allowInjectDuringSceneLoad = false;
  const CLIENT_SCENE_INTENT_MS = 12000;
  const RAPID_SYNC_SETTLE_MS = 1500;
  const sceneLoadBusy = (now = Date.now()) => {
    if (!sceneLoading) return false;
    if (now - sceneLoadingSince >= 4000) { sceneLoading = false; return false; }
    return true;
  };
  const autoRefresh = {
    enabled: true,
    // 'resync' re-enters the current scene (no scene switch); 'switch' uses the
    // 10030 aux-scene round-trip. Resync automatically falls back to switch when
    // the current scene's 902 body has not been learned yet.
    mode: 'resync',
    delayMs: 2000, // how long the scene must stay empty before refreshing
    phase: 'idle', // idle | waiting_resync | waiting_enter | settle_enter | waiting_return
    phaseAt: 0,
    emptySince: 0,
    nextAt: 0,
    lastAt: 0,
    attempts: 0,
    completed: 0,
    failures: 0,
    lastError: null,
    targetScene: null,
    resyncSeq: 0,
    resyncFailedAt: 0,
  };
  // Rapid 5001 sync: keep replaying the current scene's cmd 902 body so the
  // server sends fresh SelfEnterSceneNotify (5001) payloads as fast as the
  // scene handshake allows, without switching scenes. New creatures are
  // captured immediately after each 5001 list is ready.
  const rapidSync = {
    enabled: false,
    intervalMs: 0,
    nextAt: 0,
    lastAt: 0,
    sent: 0,
    completed: 0,
    failures: 0,
    waitingSeq: 0,
    waitingAt: 0,
    emptySince: 0,
    lastError: null,
  };
  const attempted = new Map();    // guid -> last attempt ms
  const ghostStrikes = new Map();  // guid -> consecutive unanswered capture attempts
  // ---- auto gather ----
  // Gatherable scene entities (trees, ore, flowers, floor drops) tracked in
  // parallel to creatures; they arrive through the same 5001/5018 entity
  // lists and cmd 909 drop notifications.
  const gatherNodes = new Map();  // guid -> node record
  const gatherAttempted = new Map(); // guid -> last gather attempt ms
  const gatherLog = [];           // recent gather outcomes for the dashboard
  const pushGatherLog = (entry) => {
    gatherLog.push({ at: Date.now(), ...entry });
    if (gatherLog.length > 120) gatherLog.shift();
  };
  const autoGather = emptyAutoGather();
  const autoWater = emptyAutoWater();
  let headState = { clientSequenceId: 0, rpcId: 0 };
  const eventLog = [];            // small ring of recent auto-capture / eat events
  const captureLog = [];          // recent capture outcomes shown in the dashboard
  const pushCaptureLog = (entry) => {
    const rec = { at: Date.now(), ...entry };
    const info = rec.configId !== null && rec.configId !== undefined ? creatureInfo(rec.configId) : null;
    if (info) {
      if (!rec.icon) rec.icon = info.icon || null;
      if (!rec.rarity) rec.rarity = info.rarity || null;
      if (!rec.name || String(rec.name).startsWith('#')) rec.name = info.name;
    }
    if (!rec.nameZh) rec.nameZh = (info && info.nameZh) || nameZhOf(rec.configId) || null;
    captureLog.push(rec);
    if (captureLog.length > 160) captureLog.shift();
  };
  function clearStealth(reason = '') {
    if (!stealthHide && !sceneSyncPendingAt) return;
    stealthHide = false;
    stealthHideAt = 0;
    sceneSyncPendingAt = 0;
    suppressServerPacket = false;
    dlog('sync', `stealth cleared${reason ? ' (' + reason + ')' : ''}`);
  }
  const pushEvent = (type, message) => {
    eventLog.push({ at: Date.now(), type, message });
    if (eventLog.length > 40) eventLog.shift();
    dlog(type, message);
    if (verbose) log(`[decoder] ${type}: ${message}`);
  };

  function sceneDiagnostics() {
    const now = Date.now();
    const issues = [];
    const add = (level, code, msg) => issues.push({ level, code, msg });
    const scene = semantic.sceneId;
    const target = lastCreatureSceneId;
    const pendingAge = autoCapture.pending ? now - autoCapture.pending.at : null;
    if (stealthHide && now - stealthHideAt > 6000) {
      add('error', 'stealth_stuck', `stealth hide is stuck for ${now - stealthHideAt}ms; scene packets may be swallowed`);
    }
    if (stealthHide && !rapidSync.enabled && !rapidSync.waitingAt && autoRefresh.phase !== 'waiting_resync') {
      add('warn', 'stealth_orphan', 'stealth hide is active without an active resync/rapid sync');
    }
    if (rapidSync.enabled && rapidSync.waitingAt && now - rapidSync.waitingAt > 3500) {
      add('error', 'rapid_wait_timeout', `rapid sync waiting ${now - rapidSync.waitingAt}ms for fresh 5001`);
    }
    if (rapidSync.enabled && autoCapture.pending && pendingAge !== null && pendingAge > 1500) {
      add('warn', 'capture_stalled', `capture ${autoCapture.pending.name || autoCapture.pending.guid} pending ${pendingAge}ms blocks rapid sync`);
    }
    if (!rapidSync.enabled && autoRefresh.enabled && !autoCapture.enabled) {
      add('warn', 'refresh_needs_capture', 'auto refresh is enabled but auto capture is off; auto refresh will never fire');
    }
    if (!rapidSync.enabled && autoRefresh.enabled && autoRefresh.phase === 'waiting_resync'
        && now - autoRefresh.phaseAt > 7000) {
      add('error', 'resync_timeout', `waiting_resync for ${now - autoRefresh.phaseAt}ms`);
    }
    if (target === null) {
      add('warn', 'no_target_scene', 'target scene not learned yet (needs a 5001 with >= 5 creatures)');
    }
    if (scene !== null && scene !== undefined && !refreshBodies.has(scene)) {
      add('warn', 'no_scene_body', `no cmd 902 body learned for current scene ${scene} (switch/round-trip fallback unavailable)`);
    }
    if (target !== null && target !== scene && scene !== null && !refreshBodies.has(target)) {
      add('warn', 'no_return_body', `no return cmd 902 body learned for target scene ${target}`);
    }
    if (autoRefresh.mode === 'switch' && autoRefresh.enabled && !rapidSync.enabled) {
      const aux = [...refreshBodies.keys()].find((id) => id !== target);
      if (aux === undefined) add('warn', 'no_aux_scene', 'switch mode needs a second known scene (e.g. 10030)');
    }
    if (sceneLoadBusy(now)) {
      add('info', 'scene_loading', `scene load handshake busy since ${now - sceneLoadingSince}ms`);
    }
    if (creatures.size > 0 && autoCapture.enabled && pendingAge !== null && pendingAge > 1200) {
      add('warn', 'pending_no_ack', `no 124/1670 confirmation after ${pendingAge}ms (waiting timeout)`);
    }
    const noPos = [...creatures.values()].filter((c) => c.x === null || c.z === null).length;
    if (noPos > 0) add('info', 'creatures_without_pos', `${noPos}/${creatures.size} creatures have no x/z position and cannot be captured`);
    if (autoRefresh.enabled && !rapidSync.enabled && autoRefresh.phase === 'waiting_resync'
        && scene === target && scene !== null) {
      add('info', 'resync_waiting_seq', `waiting_resync seq=${autoRefresh.resyncSeq} current=${sceneLoadSeq}`);
    }
    if (rapidSync.enabled && rapidSync.waitingAt) {
      add('info', 'rapid_waiting_seq', `rapid waiting seq=${rapidSync.waitingSeq} current=${sceneLoadSeq}`);
    }
    return {
      at: now,
      scene,
      targetScene: target,
      auxSceneId,
      phase: autoRefresh.phase,
      sceneLoadSeq,
      sceneLoading: sceneLoadBusy(now),
      stealthHide,
      stealthAgeMs: stealthHide ? now - stealthHideAt : 0,
      rapidWaiting: !!rapidSync.waitingAt,
      rapidWaitAgeMs: rapidSync.waitingAt ? now - rapidSync.waitingAt : 0,
      capturePending: autoCapture.pending
        ? { name: autoCapture.pending.name, guid: autoCapture.pending.guid, ageMs: pendingAge, rpcId: autoCapture.pending.rpcId }
        : null,
      creatures: creatures.size,
      creaturesWithPos: creatures.size - noPos,
      knownScenes: [...refreshBodies.keys()],
      hasAttackTemplate: !!attackTemplate,
      hasEatTemplate: eatCmd !== null,
      bagItems: itemBag.size,
      quickFoodSlots: quickFoodSlots.size,
      issues,
    };
  }

  const resolveCurrentRegion = () => {
    const hint = configuredRegionId ? getRegion(configuredRegionId) : null;
    const detected = detectRegion({ uid: playerUid, host: serverHost, port: serverPort });
    if (detected) {
      if (hint && hint.id !== detected.id && regionMismatchLogged !== detected.id) {
        regionMismatchLogged = detected.id;
        pushEvent('session', `detected ${detected.label} server but config region is ${hint.label}; using ${detected.label}`);
      }
      return { ...detected, configuredId: hint ? hint.id : null, source: 'detected' };
    }
    if (hint) return { ...hint, configuredId: hint.id, source: 'configured' };
    const fallback = defaultRegion() || { id: 'unknown', label: 'Unknown', timeZone: '' };
    return { ...fallback, configuredId: null, source: 'default' };
  };

  const setPlayerUid = (uid) => {
    if (uid === null || uid === undefined) return;
    const prevUid = playerUid;
    if (prevUid !== null && prevUid !== undefined && Number(prevUid) !== Number(uid)) {
      // Account/region switched: cached bag, quickbar, shop lists, cook groups,
      // entities and pending captures belong to the previous connection and are
      // not valid on the new server anymore. Learned protocol templates stay.
      const hadBag = itemBag.size;
      itemBag.clear();
      removedBagGuids.clear();
      badFoodUntil.clear();
      quickFoodSlots.clear();
      sellNpcs.clear();
      sellNpcsSceneId = null;
      autoSell.running = false;
      autoSell.pending = null;
      autoSell.current = null;
      autoSell.queue = [];
      autoSell.nextAt = 0;
      autoSell.lastError = 'account changed - cleared cached bag';
      const wasAutoCook = autoCook.enabled;
      Object.assign(autoCook, emptyAutoCook(), { enabled: wasAutoCook });
      if (cookAnywhere.pending) cookAnywhere.pending = null;
      const wasAutoCapture = autoCapture.enabled;
      const keepGovernor = autoCapture.governorMs;
      const keepDepth = autoCapture.depth;
      Object.assign(autoCapture, emptyAutoCapture(), {
        enabled: wasAutoCapture, governorMs: keepGovernor, depth: keepDepth,
      });
      autoEat.pendingUntil = 0;
      autoEat.pendingGuid = null;
      autoEat.preparedGuid = null;
      autoEat.preparedAt = 0;
      creatures.clear();
      entities.clear();
      attempted.clear();
      ghostStrikes.clear();
      gatherNodes.clear();
      gatherAttempted.clear();
      cookStoves.clear();
      autoGather.pending = null;
      autoWater.pending = null;
      refreshBodies.clear();
      refreshBodies.set(10030, Buffer.from('08a44e10adc604', 'hex'));
      refreshBodies.set(10000040, Buffer.from('08a54e10b1c704', 'hex'));
      playerPos = null;
      lastMoveReportAt = 0;
      playerEntityId = null;
      playerGuid = null;
      sceneEntities = 0;
      semantic.sceneId = null;
      counters.sceneId = null;
      lastCreatureSceneId = null;
      auxSceneId = 10030;
      regionMismatchLogged = '';
      stateDirty = true;
      dlog('session', `player account changed ${prevUid} -> ${uid}; cleared ${hadBag} cached bag item(s) and stale session state`, {
        prevUid, uid, hadBag,
      }, 'warn');
      pushEvent('session', `account/region changed (${prevUid} -> ${uid}) - cleared previous bag and session state`);
    }
    playerUid = uid;
    counters.playerUid = uid;
    for (const e of entities.values()) {
      if (e.uid === uid) {
        playerEntityId = e.id;
        if (e.x !== null && Date.now() - lastMoveReportAt > 15000) playerPos = { x: e.x, y: e.y, z: e.z };
      }
    }
  };

  const upsertEntity = (id, patch) => {
    if (id === null || id === undefined) return null;
    const key = String(id);
    let e = entities.get(key);
    if (!e) {
      e = { id: key, x: null, y: null, z: null, yaw: null, kind: null, uid: null, name: null, lastSeen: 0 };
      entities.set(key, e);
    }
    if (patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined && v !== null) e[k] = v;
      }
    }
    e.lastSeen = Date.now();
    if (e.uid !== null && playerUid !== null && e.uid === playerUid) {
      playerEntityId = e.id;
      if (e.x !== null && Date.now() - lastMoveReportAt > 15000) playerPos = { x: e.x, y: e.y, z: e.z };
    }
    // creature entities are keyed by the same guid/id: keep their position fresh
    const cr = creatures.get(e.id);
    if (cr && e.x !== null && e.z !== null) {
      cr.x = e.x;
      cr.y = e.y !== null ? e.y : cr.y;
      cr.z = e.z;
      if (e.yaw !== null) cr.yaw = e.yaw;
      cr.lastSeen = e.lastSeen;
    }
    return e;
  };

  const COOK_STOVE_RE = /^cooking\b|\bstove\b|\bgrill\b|\bcampfire\b|cooking pot/i;
  const noteCookStove = (m) => {
    if (!m) return;
    const guid = varintBigOf(pfield(m, 1));
    const type = numOf(pfield(m, 2));
    const configId = numOf(pfield(m, 3));
    if (guid === null || configId === null) return;
    const cfg = resolveEntityCfg(configId, type);
    if (!cfg || !COOK_STOVE_RE.test(cfg.name || '')) return;
    const pos = readLocation(pfield(m, 4));
    cookStoves.set(guid.toString(), {
      guid: guid.toString(),
      configId,
      name: cfg.name,
      x: pos && typeof pos.x === 'number' ? pos.x : null,
      z: pos && typeof pos.z === 'number' ? pos.z : null,
    });
  };

  const applyTransform = (fields, id, extra = null) => {
    const tr = readTransform(fields);
    if (!tr) return;
    const patch = { x: tr.pos.x, y: tr.pos.y, z: tr.pos.z };
    if (tr.yaw !== null) patch.yaw = tr.yaw;
    const e = upsertEntity(id, { ...patch, ...(extra || {}) });
    if (id !== null && playerEntityId !== null && String(id) === playerEntityId && e && Date.now() - lastMoveReportAt > 15000) {
      playerPos = { x: e.x, y: e.y, z: e.z };
    }
  };

  const readEntityRecord = (recFields) => {
    const id = numOf(pfield(recFields, 1));
    const kind = numOf(pfield(recFields, 2));
    const patch = {};
    if (kind !== null) patch.kind = kind;
    const trHost = pfield(recFields, 6);
    if (trHost && trHost.m) applyTransform(trHost.m, id, patch);
    else if (id !== null) upsertEntity(id, patch);
  };

  const applyEntitySync = (fields) => {
    if (!fields) return;
    const id = numOf(pfield(fields, 1));
    const f3 = pfield(fields, 3);
    let uid = null;
    if (f3 && f3.m) uid = numOf(pfield(f3.m, 3));
    const f11 = pfield(fields, 11);
    const patch = {};
    if (uid !== null) patch.uid = uid;
    if (f11 && f11.m) applyTransform(f11.m, id, patch);
    else if (id !== null) upsertEntity(id, patch);
  };

  const registerNames = (fields) => {
    if (!fields) return;
    for (const e of fields) {
      if (!e.m) continue;
      const txt = e.m.find((x) => x.txt && x.txt.length >= 1);
      const idEntry = e.m.find((x) => x.w === 0 && x.v > 1e9);
      if (txt && idEntry) {
        const ent = upsertEntity(idEntry.v, { name: txt.txt });
        if (playerUid !== null && ent && ent.uid === playerUid) playerName = txt.txt;
      }
      registerNames(e.m);
    }
  };

  // ---- cmd 5001 SelfEnterSceneNotify -> SceneAllData -----------------
  // body = "ZSTD" + zstd frame -> zstd decompress -> SelfEnterSceneNotify {
  //   f1 SceneAllData { f1 base, f2 player { f1 PlayerSyncData }, f3 comps,
  //                     f5 SceneEntityData { repeated f1 EntityData dataList } }
  //   }
  // EntityData: f1 guid, f2 entityType, f3 configId, f4 location
  //   location: f100 { f1 { f1:x f2:y f3:z } f2 { f2:yaw } }  (world)
  //          or f101 { f1:x100, f2:z100, f3:dir }             (placement grid)
  const readLocation = (f4) => {
    if (!f4 || !f4.m) return null;
    const world = pfield(f4.m, 100);
    if (world && world.m) {
      const tr = readTransform([{ f: 100, w: 2, m: world.m }]);
      if (tr && tr.pos) return { x: tr.pos.x, y: tr.pos.y, z: tr.pos.z, yaw: tr.yaw, plane: null };
    }
    const plane = pfield(f4.m, 101);
    if (plane && plane.m) {
      const gx = numOf(pfield(plane.m, 1), 0);
      const gz = numOf(pfield(plane.m, 2), 0);
      const layer = numOf(pfield(plane.m, 3), 1);
      if (typeof gx === 'number' && typeof gz === 'number') {
        // f4.f101 holds planting-grid cell {gx, gz, layer}, NOT centimetres:
        // world x = (gx - 989)*0.3 + 47.4, world z = (gz - 509)*0.3 + 28.2
        // (petit-pro flower.pos_for_cell: origin (990,510), bias (-1,-1), step 0.3m).
        const wx = Math.round(((gx - 989) * 0.3 + 47.4) * 1000) / 1000;
        const wz = Math.round(((gz - 509) * 0.3 + 28.2) * 1000) / 1000;
        return { x: wx, y: 0, z: wz, yaw: null, plane: { x: gx, y: gz, dir: layer || 1 } };
      }
    }
    return null;
  };

  // Build a creature record from one EntityData message (cmd 5001 scene
  // entity list and cmd 5018 live entity-create notify share this layout).
  const creatureFromEntityData = (m) => {
    const guid = numOf(pfield(m, 1));
    const type = numOf(pfield(m, 2));
    const configId = numOf(pfield(m, 3));
    if (guid === null || configId === null) return null;
    const cfg = resolveEntityCfg(configId, type);
    const kind = cfg ? cfg.kind : '';
    if (!kind || kind === 'shell') return null; // creature entities only; shells are skipped
    const pos = readLocation(pfield(m, 4));
    return {
      guid: String(guid),
      configId,
      type,
      name: cfg.name,
      kind,
      x: pos ? pos.x : null,
      y: pos ? pos.y : 0,
      z: pos ? pos.z : null,
      yaw: pos ? pos.yaw : null,
      plane: pos ? pos.plane : null,
      lastSeen: Date.now(),
    };
  };

  // Classify a scene entity into an auto-gather category. Type 101 alone is
  // far too broad (furniture and decor are type 101 too), so floor items must
  // also be pickup-flagged or carry a drop payload.
  const STAR_SHOOTING_CONFIGS = new Set([25036]);
  const STAR_DRIFTING_CONFIGS = new Set([25037, 25038, 25040, 25041]);
  const starCategoryFor = (type, configId, name) => {
    const nm = String(name || '').trim().toLowerCase();
    if (STAR_SHOOTING_CONFIGS.has(Number(configId)) || (Number(type) === 44 && (nm === 'shooting star' || nm === '飞流星'))) return 'shooting-star';
    if (STAR_DRIFTING_CONFIGS.has(Number(configId)) || (Number(type) === 18 && (nm === 'drifting star' || nm === '漂流星'))) return 'drifting-star';
    return null;
  };
  const GATHER_CATEGORY_BY_TYPE = {
    1: 'tree', 8: 'tree',        // trees / wood nodes (type 8 without flowerInfo)
    15: 'mineral',               // Stone / Iron / Quartz / Goldflux deposits
    3: 'plant', 5: 'plant', 27: 'plant', 32: 'plant', 69: 'plant',
    73: 'plant', 74: 'plant', 75: 'plant', 76: 'plant', 77: 'plant',
    44: 'chest', 17: 'mound',
  };
  const SHELL_NAME_RE = /shell|conch|clam|cockle|scallop|oyster|whelk|snail|starfish|urchin/i;
  const gatherCategoryOf = (type, kind, m) => {
    if (!m) return null;
    const pickup = !!pfield(m, 21);
    const dropItem = !!pfield(m, 44);
    const droppedByPlayer = !!pfield(m, 45);
    const sourceType = numOf(pfield(m, 73), 0);
    const flowerInfo = pfield(m, 64);
    const cfg = resolveEntityCfg(numOf(pfield(m, 3)), type);
    const shellName = !!(cfg && SHELL_NAME_RE.test(cfg.name || ''));
    if (flowerInfo && flowerInfo.m) return 'plant';
    // Placed furniture/decor is also type 101 and often isAllowedPickup, so
    // the pickup flag alone is NOT enough: true loot carries a drop payload,
    // was dropped by a player, or has a drop source type (909 overrides this).
    if (dropItem || droppedByPlayer || sourceType === 2 || sourceType === 15) {
      return shellName ? 'shell' : 'drop';
    }
    if (pickup && shellName) return 'shell';
    if (kind === 'shell') return 'shell';
    return GATHER_CATEGORY_BY_TYPE[type] || null;
  };

  // Build a gather-node record from one EntityData message (same layout as
  // creatureFromEntityData; trees/ores/plants/drops have empty creature kinds).
  const gatherNodeFromEntityData = (m, forceCategory = null) => {
    const guid = varintBigOf(pfield(m, 1));
    const type = numOf(pfield(m, 2));
    const configId = numOf(pfield(m, 3));
    if (guid === null || type === null || configId === null) return null;
    const cfg = resolveEntityCfg(configId, type);
    const kind = cfg ? cfg.kind : '';
    const category = starCategoryFor(type, configId, cfg ? cfg.name : '') || gatherCategoryOf(type, kind, m) || forceCategory;
    if (!category) return null;
    const pos = readLocation(pfield(m, 4));
    const fi = pfield(m, 64);
    const fiFields = fi && fi.m ? fi.m : null;
    const flower = fiFields ? {
      harvested: numOf(pfield(fiFields, 1), 0) !== 0,
      watered: numOf(pfield(fiFields, 2), 0) !== 0,
    } : null;
    return {
      guid: guid.toString(),
      configId,
      type,
      name: cfg ? cfg.name : ('#' + configId),
      category,
      x: pos ? pos.x : null,
      y: pos ? pos.y : 0,
      z: pos ? pos.z : null,
      addedAt: Date.now(),
      sourceGuid: null,
      pickup: !!pfield(m, 21),
      dropItem: !!pfield(m, 44),
      droppedByPlayer: !!pfield(m, 45),
      sourceType: numOf(pfield(m, 73), 0),
      flower,
    };
  };

  const trackGatherNode = (node) => {
    if (!node) return false;
    const prev = gatherNodes.get(node.guid);
    if (prev) {
      // Flower state notifications may carry only the flag; do not let an
      // update without flowerInfo erase known water/harvest state.
      const flower = node.flower || prev.flower || null;
      gatherNodes.set(node.guid, { ...prev, ...node, flower, addedAt: prev.addedAt });
      // Server says this flower needs water again: let the next splash retry
      // immediately even if we optimistically marked it watered seconds ago.
      if (flower && flower.watered === false) autoWater.wateredGuids.delete(node.guid);
    } else {
      gatherNodes.set(node.guid, node);
    }
    return !prev;
  };

  // cmd 5018 s2c EntityDataNotify: f1 = EntityData for one newly spawned or
  // updated entity. Creatures appear here the moment the server spawns them.
  const applyEntityCreateNotify = (body) => {
    const root = parseDeep(body);
    let added = 0;
    for (const wrap of pfields(root, 1)) {
      if (!wrap.m) continue;
      const rec = creatureFromEntityData(wrap.m);
      if (!rec) continue;
      const isNew = !creatures.has(rec.guid);
      creatures.set(rec.guid, rec);
      if (isNew) added += 1;
    }
    // Gatherable entities (trees / ores / plants / floor drops) share the
    // same notify; track them for auto gather.
    for (const wrap of pfields(root, 1)) {
      if (!wrap.m) continue;
      if (trackGatherNode(gatherNodeFromEntityData(wrap.m))) stateDirty = true;
      noteCookStove(wrap.m);
    }
    if (added > 0) stateDirty = true;
    return added;
  };

  // cmd 5017 s2c EntityRemoveNotify: f1 packed repeated uint64 guids.
  const applyEntityRemoveNotify = (body) => {
    const root = parseDeep(body);
    let removed = 0;
    for (const field of pfields(root, 1)) {
      if (!field.raw || !field.raw.length) continue;
      let pos = 0;
      while (pos < field.raw.length) {
        const v = readVarintBig(field.raw, pos);
        if (!v) break;
        pos = v.pos;
        const guid = v.value.toString();
        if (removeCreature(guid)) removed += 1;
        // A creature that disappears while we have an attack in flight (or
        // just acked) is a real capture; credit it for governor/statistics.
        const capPend = autoCapture.pendings.get(guid);
        if (capPend) {
          clearCapturePending(guid);
          pushCaptureAck(capPend);
          checkCaptureConfirmed(capPend.configId, capPend);
        } else {
          const ackIdx = autoCapture.acks.findIndex((a) => a.guid === guid);
          if (ackIdx >= 0) checkCaptureConfirmed(autoCapture.acks[ackIdx].configId, autoCapture.acks.splice(ackIdx, 1)[0]);
        }
        if (autoWater.pending && autoWater.pending.guids.includes(guid)) {
          autoWater.pending.guids = autoWater.pending.guids.filter((g) => g !== guid);
          if (!autoWater.pending.guids.length) {
            autoWater.watered += 1;
            autoWater.pending = null;
          }
        }
        // Gather nodes disappear through the same notify: a tree that broke,
        // a drop that was picked up, a plant that was harvested.
        cookStoves.delete(guid);
        if (gatherNodes.delete(guid)) {
          stateDirty = true;
          const pg = autoGather.pending;
          if (pg && pg.guid === guid) {
            if (pg.cmd === 992) finishGatherPending(pg.category === 'plant' ? 'harvested' : 'chopped');
            else if (pg.cmd === 943) finishGatherPending('picked');
            else if (pg.cmd === 3601) finishGatherPending('harvested');
          }
        }
      }
    }
    if (removed > 0) stateDirty = true;
    return removed;
  };

  const applySceneData = (body) => {
    let dec = body;
    if (body.length > 8 && body.subarray(0, 4).toString('latin1') === 'ZSTD') {
      dec = zlib.zstdDecompressSync(body.subarray(4));
    }
    const root = parseDeep(dec);
    const scene = pfield(root, 1);
    if (!scene || !scene.m) return;
    const f = scene.m;
    let parsedSceneId = null;
    const prevSceneBefore = semantic.sceneId;
    const base = pfield(f, 1);
    if (base && base.m) {
      const sceneId = numOf(pfield(base.m, 3));
      if (sceneId !== null) { semantic.sceneId = sceneId; counters.sceneId = sceneId; parsedSceneId = sceneId; }
      // Handshake bodies (5002/5021/5014) use base f1/f2/f5 (scene type,
      // instance, uid); remember them so hidden resyncs can synthesize them.
      sceneBaseFields = {
        f1: numOf(pfield(base.m, 1), 0) || 0,
        f2: numOf(pfield(base.m, 2), 0) || 0,
        uid: numOf(pfield(base.m, 5), playerUid ?? 0) || 0,
      };
    }
    const playerWrap = pfield(f, 2);
    const pmsg = playerWrap && playerWrap.m ? pfield(playerWrap.m, 1) : null;
    if (pmsg && pmsg.m) {
      const uid = numOf(pfield(pmsg.m, 1));
      if (uid !== null) setPlayerUid(uid);
      const gEntry = pfield(pmsg.m, 2);
      if (gEntry) playerGuid = varintBigOf(gEntry);
      const nm = pfield(pmsg.m, 3);
      if (nm && nm.txt) { playerName = nm.txt; counters.playerName = nm.txt; }
      // PlayerSyncData.location (SceneLocation): f1 -> PosF { f1:x, f2:y, f3:z, f4:ang }
      const loc = pfield(pmsg.m, 4);
      const posMsg = loc && loc.m ? pfield(loc.m, 1) : null;
      if (posMsg && posMsg.m) {
        const px = numOf(pfield(posMsg.m, 1), 0);
        const py = numOf(pfield(posMsg.m, 2), 0);
        const pz = numOf(pfield(posMsg.m, 3), 0);
        if (typeof px === 'number' && typeof pz === 'number' && Date.now() - lastMoveReportAt > 15000) playerPos = { x: px, y: py || 0, z: pz };
      }
    }
    const ed = pfield(f, 5);
    // A 5001 scene payload replaces the whole entity list. If field 5 is
    // missing/empty the scene genuinely has zero entities, so clear stale
    // creatures instead of keeping the previous list alive.
    if (parsedSceneId !== null || (ed && ed.m)) {
      creatures.clear();
      attempted.clear();       // guids are all new after a full scene rebuild
      ghostStrikes.clear();
      gatherNodes.clear();     // scene resources are rebuilt too
      gatherAttempted.clear();
      cookStoves.clear();
      autoGather.pending = null;
      autoWater.pending = null;
      let total = 0;
      if (ed && ed.m) {
        for (const wrap of ed.m) {
          if (wrap.f !== 1 || !wrap.m) continue;
          const m = wrap.m;
          total += 1;
          const rec = creatureFromEntityData(m);
          if (rec) creatures.set(rec.guid, rec);
          trackGatherNode(gatherNodeFromEntityData(m));
          noteCookStove(m);
        }
      }
      sceneEntities = total;
      stateDirty = true;
    }
    if (parsedSceneId !== null) {
      // Shop sell lists are scene-scoped (same-scene resync keeps them).
      if (parsedSceneId !== prevSceneBefore) { sellNpcs.clear(); sellNpcsSceneId = parsedSceneId; }
      // Attach the scene to the fast-travel point that most recently produced
      // a client 902 (independent of the refreshBodies pairing below).
      if (fastTravel.lastPointId !== null && Date.now() - fastTravel.lastPointAt < 15000) {
        const rec = fastTravel.points.get(fastTravel.lastPointId);
        if (rec && rec.sceneId !== parsedSceneId) {
          rec.sceneId = parsedSceneId;
          stateDirty = true;
          dlog('travel', `fast-travel point ${rec.pointId} leads to scene ${parsedSceneId}`);
        }
      }
      if (parsedSceneId !== prevSceneBefore || autoRefresh.phase === 'waiting_resync') {
        if (autoCapture.pending) dlog('capture', `pending capture cleared by 5001 scene ${parsedSceneId}`, { guid: autoCapture.pending.guid });
        clearAllCapturePending();
        autoCapture.capturedGuids.clear();
        autoCapture.currentTarget = null;
      }
      sceneLoading = true;
      sceneLoadingSince = Date.now();
      sceneReadyAt = 0;
      sceneLoadSeq += 1;
      const now = Date.now();
      const clientIntent = clientSceneIntentAt > 0 && now - clientSceneIntentAt < CLIENT_SCENE_INTENT_MS;
      const hadPendingStealth = sceneSyncPendingAt > 0;
      const hideForStealth = hadPendingStealth && now - sceneSyncPendingAt < 6000
        && liveInWorld && !clientIntent;
      sceneSyncPendingAt = 0;
      // Pair a real cmd 902 request with the scene its cmd 5001 loaded, so the
      // refresh pair keeps working on accounts/scenes with different ids.
      // Never pair a hidden resync 5001 (same scene, fake reload) and never
      // map the same 902 body to a second scene (that corrupted refreshBodies
      // and made switch refresh enter the current scene -> 903 retcode 582).
      if (lastObserved902 && Date.now() - lastObserved902.at < 15000) {
        const bodyHex = lastObserved902.body.toString('hex');
        const owner = [...refreshBodies.entries()].find(([id, b]) => id !== parsedSceneId && b.toString('hex') === bodyHex);
        if (hideForStealth) {
          dlog('refresh', `paired 902 body ignored on hidden resync 5001 scene=${parsedSceneId}`);
        } else if (owner) {
          dlog('refresh', `paired 902 body ${bodyHex} already belongs to scene ${owner[0]}; not mapping to ${parsedSceneId}`);
          lastObserved902 = null;
        } else {
          refreshBodies.set(parsedSceneId, Buffer.from(lastObserved902.body));
          dlog('refresh', `learned 902 body for scene ${parsedSceneId}: ${bodyHex}`);
          lastObserved902 = null;
          stateDirty = true;
        }
      }
      const inSwitchPhase = autoRefresh.phase === 'waiting_enter' || autoRefresh.phase === 'settle_enter' || autoRefresh.phase === 'waiting_return';
      const switchingTarget = autoRefresh.targetScene;
      if (inSwitchPhase && switchingTarget !== null && parsedSceneId !== switchingTarget) {
        // 10030 aux scene: never let it overwrite the target scene even if it
        // happens to contain >=5 entities.
        auxSceneId = parsedSceneId;
        stateDirty = true;
      } else if (creatures.size >= 5) {
        lastCreatureSceneId = parsedSceneId;
        stateDirty = true;
      } else if (lastCreatureSceneId !== null && parsedSceneId !== lastCreatureSceneId) {
        auxSceneId = parsedSceneId;
        stateDirty = true;
      }
      dlog('scene', `5001 scene=${parsedSceneId} prev=${prevSceneBefore} entities=${sceneEntities} creatures=${creatures.size} phase=${autoRefresh.phase} seq=${sceneLoadSeq} stealth=${hideForStealth}`, {
        targetScene: lastCreatureSceneId, auxSceneId, sceneLoadSeq, sceneBaseFields,
      });
      if (hadPendingStealth && !hideForStealth) {
        // Not a resync answer (e.g. the real login 5001): make sure the client
        // still receives it instead of being swallowed by stealth.
        stealthHide = false;
        stealthHideAt = 0;
        suppressServerPacket = false;
        dlog('sync', '5001 arrived too late for pending resync (stealth window expired or not in world)', { parsedSceneId });
      }
      if (hideForStealth) {
        stealthHide = true;
        stealthHideAt = now;
        suppressServerPacket = true;
        const b = sceneBaseFields;
        const idx = pbMessage(1, [
          pbVarint(1, b.f1 || 0),
          pbVarint(2, b.f2 || 0),
          pbVarint(3, b.uid || 0),
        ]);
        allowInjectDuringSceneLoad = true;
        try {
          injectCommand(5002, Buffer.concat([pbVarint(1, b.f1 || 0), pbVarint(2, b.f2 || 0)]));
          injectCommand(5021, Buffer.from(idx));
          injectCommand(5014, Buffer.from(idx));
        } finally {
          allowInjectDuringSceneLoad = false;
        }
        pushEvent('sync', `stealth resync: 5001 hidden from client, handshake sent (${b.f1}/${b.f2}/${b.uid})`);
        dlog('sync', `synthetic handshake sent for scene ${parsedSceneId}`, { base: b });
      }
    }
  };

  const removeCreature = (guid) => {
    const key = String(guid);
    ghostStrikes.delete(key);
    if (creatures.delete(key)) {
      attempted.delete(key);
      return true;
    }
    return false;
  };

  const findCreatureByConfig = (configId) => {
    for (const c of creatures.values()) if (c.configId === configId) return c;
    return null;
  };

  const syncCapturePendingView = () => {
    const list = [...autoCapture.pendings.values()];
    autoCapture.pending = list.length ? list[list.length - 1] : null;
    autoCapture.currentTarget = autoCapture.pending ? {
      guid: autoCapture.pending.guid,
      name: autoCapture.pending.name,
      configId: autoCapture.pending.configId,
    } : null;
  };

  const clearCapturePending = (guid) => {
    autoCapture.pendings.delete(String(guid));
    syncCapturePendingView();
  };

  const clearAllCapturePending = () => {
    autoCapture.pendings.clear();
    autoCapture.acks.length = 0;
    autoCapture.lastAcked = null;
    syncCapturePendingView();
  };

  const pushCaptureAck = (pend) => {
    const rec = {
      guid: pend.guid, configId: pend.configId, name: pend.name,
      rpcId: pend.rpcId, at: Date.now(),
    };
    autoCapture.acks.push(rec);
    if (autoCapture.acks.length > 12) autoCapture.acks.shift();
    autoCapture.lastAcked = rec;
  };

  const takeCaptureAck = (configId) => {
    const now = Date.now();
    while (autoCapture.acks.length && now - autoCapture.acks[0].at > 8000) autoCapture.acks.shift();
    let idx = -1;
    if (configId !== null && configId !== undefined) {
      idx = autoCapture.acks.findIndex((a) => a.configId === configId);
    }
    if (idx < 0 && autoCapture.acks.length) idx = 0;
    if (idx < 0) return null;
    return autoCapture.acks.splice(idx, 1)[0];
  };

  const checkCaptureConfirmed = (configId, record = null, rewardMeta = null) => {
    const pend = record || autoCapture.pending;
    if (!pend) return false;
    if (configId !== undefined && configId !== null && configId !== pend.configId) return false;
    if (autoCapture.capturedGuids.has(String(pend.guid))) return false;
    const info = creatureInfo(pend.configId);
    const shownName = info?.name || pend.name || ('#' + pend.guid);
    const rewardStars = rewardMeta && Number.isInteger(rewardMeta.starLevel) && rewardMeta.starLevel > 0
      ? rewardMeta.starLevel : null;
    const shiny = !!(rewardMeta && rewardMeta.shiny);
    const colorVariantId = rewardMeta && rewardMeta.colorVariantId !== undefined && rewardMeta.colorVariantId !== null
      ? rewardMeta.colorVariantId : null;
    autoCapture.capturedGuids.add(String(pend.guid));
    if (autoCapture.capturedGuids.size > 2000) {
      const oldest = autoCapture.capturedGuids.values().next().value;
      if (oldest !== undefined) autoCapture.capturedGuids.delete(oldest);
    }
    removeCreature(pend.guid);
    clearCapturePending(pend.guid);
    if (autoCapture.lastAcked && autoCapture.lastAcked.guid === pend.guid) autoCapture.lastAcked = null;
    autoCapture.captured += 1;
    autoCapture.cleanSinceBackoff += 1;
    autoCapture.successStreak += 1;
    // Clean streak: walk the governor back down toward the floor and, after a
    // sustained clean run, allow one more pipelined attack. Do NOT touch
    // nextAt here: it was set at send time (lastSend + governor), so a fast
    // ack never pushes the next attack back.
    if (autoCapture.successStreak >= 5) {
      autoCapture.successStreak = 0;
      autoCapture.governorMs = Math.max(
        autoCapture.governorFloorMs || autoCapture.minGapMs,
        autoCapture.minGapMs,
        Math.round(autoCapture.governorMs * 0.93));
    }
    // If the server has been generous for a long clean run, slowly loosen the
    // remembered floor so a raised limit can be rediscovered.
    autoCapture.capturesSinceLimit = (autoCapture.capturesSinceLimit || 0) + 1;
    if (autoCapture.capturesSinceLimit >= 80) {
      autoCapture.capturesSinceLimit = 0;
      if (autoCapture.governorFloorMs > autoCapture.minGapMs) {
        autoCapture.governorFloorMs = Math.max(autoCapture.minGapMs, Math.round(autoCapture.governorFloorMs * 0.95));
      }
    }
    if (autoCapture.cleanSinceBackoff >= 12 && autoCapture.depth < autoCapture.maxDepth) {
      autoCapture.cleanSinceBackoff = 0;
      autoCapture.depth += 1;
    }
    // Display-only relaxation of the last backoff; the governor itself walks
    // down via the clean-capture streak above.
    autoCapture.paceMs = Math.max(0, (autoCapture.paceMs || 0) - 100);
    stateDirty = true;
    dlog('capture', `confirmed ${pend.name || pend.guid} (cfg ${pend.configId}, rpc ${pend.rpcId})`, { guid: pend.guid, left: creatures.size, governorMs: autoCapture.governorMs, depth: autoCapture.depth });
    pushEvent('capture', `captured ${shownName} (config ${pend.configId})`);
    pushCaptureLog({
      ok: true,
      status: 'success',
      name: shownName,
      guid: pend.guid,
      configId: pend.configId,
      rpcId: pend.rpcId,
      icon: info?.icon || null,
      rarity: rewardStars || (info?.rarity || null),
      starLevel: rewardStars,
      shiny,
      colorVariantId,
      detail: `config ${pend.configId} · rpc ${pend.rpcId}`,
    });
    return true;
  };

  // cmd 1670 ItemOwnedStateNotify: collection ownership snapshot, not proof
  // that our capture request succeeded (it also fires for unrelated spawns).
  const applyOwnedNotify = (body) => {
    // Intentionally not used for capture confirmation; see cmd 364 / 1631.
  };

  // Parse a bag-change notification (s2c cmd 1631) and update item inventory.
  const trackBagItems = (body) => {
    const root = parseDeep(body);
    const now = Date.now();
    let changed = false;
    let captureCfg = null;
    let captureAck = null;
    for (const opE of pfields(root, 3)) {
      const op = opE.m;
      if (!op) continue;
      const oper = pfield(op, 1);
      if (!oper || !oper.m) continue;
      const itemE = pfield(oper.m, 1);
      if (!itemE || !itemE.m) continue;
      const item = itemE.m;
      const cfg = numOf(pfield(item, 1));
      const guidBig = varintBigOf(pfield(item, 2));
      if (cfg === null || guidBig === null) continue;
      const guid = guidBig.toString();
      const count = numOf(pfield(item, 4), 0);
      if (count > 0) {
        const prev = itemBag.get(guid) || null;
        const cvRaw = numOf(pfield(item, 20));
        const colorVariantId = cvRaw !== null ? cvRaw : (prev ? (prev.colorVariantId || 0) : 0);
        const spRaw = numOf(pfield(item, 16));
        const sellPrice = spRaw !== null ? spRaw : (prev && prev.sellPrice !== undefined ? prev.sellPrice : null);
        itemBag.set(guid, {
          guid, configId: cfg, count, at: now,
          uid: playerUid !== null ? playerUid : (prev ? prev.uid ?? null : null),
          colorVariantId: Number(colorVariantId) || 0,
          starLevel: numOf(pfield(item, 14), 0) || 0,
          sellPrice: sellPrice === null || sellPrice === undefined ? null : Number(sellPrice),
          isTakeOn: (numOf(pfield(item, 8), 0) || 0) !== 0,
        });
        badFoodUntil.delete(guid);
        removedBagGuids.delete(guid);
        if (autoCapture.pending && autoCapture.pending.configId === cfg) captureCfg = cfg;
        else if (!captureAck) {
          const ack = autoCapture.acks.find((a) => a.configId === cfg && Date.now() - a.at < 8000);
          if (ack) { captureAck = ack; captureCfg = cfg; }
        }
      } else {
        itemBag.delete(guid);
        removedBagGuids.add(guid);
      }
      changed = true;
    }
    if (changed && itemBag.size > 1200) {
      const all = [...itemBag.values()].sort((a, b) => (a.at || 0) - (b.at || 0));
      while (all.length > 1000) itemBag.delete(all.shift().guid);
    }
    if (changed) {
      syncCookIngredientConfigs();
      if (autoCook.pending) confirmAutoCookFromBag(now);
      if (captureCfg !== null) {
        checkCaptureConfirmed(captureCfg, captureAck);
        try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
        try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      }
    }
  };

  // ---- auto cook protocol learning -----------------------------------
  // Live game (2026-12 update) cooks with CookFinishBatchReq (c2s 3935):
  //   CookFinishBatchReq: f1 stoveGuid, repeated f2 CookFinishIngredientData
  //     { repeated f1 GuidCountPair { f1 guid, f2 count } },
  //     f3 recipeId, f4 isFreeMode
  //   CookFinishBatchRsp: f1 retcode?, f2 req echo, repeated f3 result
  //     { extraInfo, resultFood { itemConfigId, count } }
  // A batch entry is one cooked portion; the manual cook teaches the exact
  // command id, stove, recipe, ingredient configs and output food config.
  // Older/other builds use legacy CookFinishReq:
  //   repeated f1 { f1 guid, f2 count }, f2 bool, f3 recipeId, f4 stoveGuid
  //   rsp f1 extraInfo, f2 req echo, f3 resultFood, f4 retcode
  function parseCookPairFields(fields) {
    if (!fields || !fields.length) return null;
    let guid = null;
    let count = null;
    for (const e of fields) {
      if (e.f === 1 && e.w === 0 && guid === null) {
        const gb = varintBigOf(e);
        if (gb === null || gb <= 0n) return null;
        guid = gb.toString();
      } else if (e.f === 2 && e.w === 0 && count === null) {
        const v = numOf(e);
        if (!Number.isInteger(v) || v <= 0 || v > 99) return null;
        count = v;
      } else {
        return null;
      }
    }
    if (!guid || count === null) return null;
    return { guid, count };
  }

  function parseCookFinishBatchReqBody(buf) {
    if (!buf || !buf.length || buf.length > 4096) return null;
    const root = parseDeep(buf);
    if (!root || !root.length) return null;
    let stoveGuid = null;
    let recipeId = null;
    let isFreeMode = false;
    let hadFreeModeField = false;
    let wireStyle = null;
    const groups = [];
    for (const e of root) {
      if (e.f === 1 && e.w === 0 && stoveGuid === null) {
        const gb = varintBigOf(e);
        if (gb === null || gb <= 0n) return null;
        stoveGuid = gb.toString();
      } else if (e.f === 2 && e.w === 2 && e.m) {
        // nested CookFinishIngredientData (repeated f1 pairs) or direct pair
        let nestedPairs = [];
        let nestedOk = true;
        for (const se of e.m) {
          if (se.f !== 1 || se.w !== 2) { nestedOk = false; break; }
          const p = parseCookPairFields(se.m);
          if (!p) { nestedOk = false; break; }
          nestedPairs.push(p);
        }
        if (nestedOk && nestedPairs.length) {
          if (wireStyle === 'direct') return null;
          wireStyle = 'grouped';
          groups.push(nestedPairs);
        } else {
          const directPair = parseCookPairFields(e.m);
          if (!directPair) return null;
          if (wireStyle === 'grouped') return null;
          wireStyle = 'direct';
          groups.push([directPair]);
        }
      } else if (e.f === 3 && e.w === 0 && recipeId === null) {
        const v = numOf(e);
        if (!Number.isInteger(v) || v <= 0) return null;
        recipeId = v;
      } else if (e.f === 4 && e.w === 0 && !hadFreeModeField) {
        const v = numOf(e);
        if (v !== 0 && v !== 1) return null;
        isFreeMode = v === 1;
        hadFreeModeField = true;
      } else {
        return null;
      }
    }
    if (!groups.length || recipeId === null || stoveGuid === null) return null;
    const pairs = groups.flat();
    return {
      mode: 'batch', wireStyle: wireStyle || 'grouped',
      groups, pairs, isFreeMode, hadFreeModeField, recipeId, stoveGuid,
    };
  }

  function parseCookFinishReqBody(buf) {
    if (!buf || !buf.length || buf.length > 4096) return null;
    const root = parseDeep(buf);
    if (!root || !root.length) return null;
    const pairs = [];
    let isFreeMode = false;
    let hadFreeModeField = false;
    let recipeId = null;
    let stoveGuid = null;
    for (const e of root) {
      if (e.f === 1) {
        if (e.w !== 2 || !e.m) return null;
        const p = parseCookPairFields(e.m);
        if (!p) return null;
        pairs.push(p);
      } else if (e.f === 2) {
        if (e.w !== 0) return null;
        const v = numOf(e);
        if (v !== 0 && v !== 1) return null;
        isFreeMode = v === 1;
        hadFreeModeField = true;
      } else if (e.f === 3) {
        if (e.w !== 0 || recipeId !== null) return null;
        const v = numOf(e);
        if (!Number.isInteger(v) || v <= 0) return null;
        recipeId = v;
      } else if (e.f === 4) {
        if (e.w !== 0 || stoveGuid !== null) return null;
        const gb = varintBigOf(e);
        if (gb === null || gb <= 0n) return null;
        stoveGuid = gb.toString();
      } else {
        return null;
      }
    }
    if (!pairs.length || recipeId === null || stoveGuid === null) return null;
    return {
      mode: 'single', wireStyle: 'flat',
      groups: [pairs], pairs, isFreeMode, hadFreeModeField, recipeId, stoveGuid,
    };
  }

  // RewardItemData: f1 itemConfigId, f2 count (+ optional nested detail /
  // oneof extras). Keep this strict: CookExtraInfo also carries scalars in the
  // same numeric range (recipeId, starLevel, ...) and must never parse as food.
  function parseRewardItemFields(fields) {
    if (!fields || !fields.length || fields.length > 24) return null;
    const scalars = [];
    for (const e of fields) {
      if (e.w !== 0 || e.m) continue; // optional nested detail / float / fixed fields
      const v = numOf(e);
      if (Number.isInteger(v)) scalars.push({ f: e.f, v });
    }
    if (!scalars.length) return null;
    const f1 = scalars.find((x) => x.f === 1);
    const f2 = scalars.find((x) => x.f === 2);
    if (!f1 || !f2) return null;
    if (f1.v >= 1000 && f1.v <= 100000000 && f2.v >= 1 && f2.v <= 9999) return { configId: f1.v, count: f2.v };
    if (f2.v >= 1000 && f2.v <= 100000000 && f1.v >= 1 && f1.v <= 9999) return { configId: f2.v, count: f1.v };
    return null;
  }

  // CookFinishBatchResult (actual schema): f1 resultFood (RewardItemData),
  // f2 extraInfo (CookExtraInfo). Detect by content so older layouts work too.
  function parseCookBatchResult(fields) {
    if (!fields || !fields.length) return null;
    let extra = null;
    let food = null;
    for (const e of fields) {
      if (e.w !== 2 || !e.m) return null;
      const rf = parseRewardItemFields(e.m);
      if (rf) {
        if (!food) food = rf;
        continue;
      }
      if (!extra) extra = e.m;
    }
    if (!food) return null;
    return { extra, food };
  }

  function parseCookFinishRspBody(buf) {
    if (!buf || !buf.length || buf.length > 4096) return null;
    const root = parseDeep(buf);
    if (!root || !root.length) return null;
    let req = null;
    let retcode = 0;
    let extra = null;
    let food = null;
    const results = [];
    for (const e of root) {
      if (e.w === 0) {
        if (e.f === 1) {
          const v = varintBigOf(e);
          if (v === null) return null;
          retcode = Number(BigInt.asIntN(32, v));
        }
        continue;
      }
      if (e.w !== 2 || !e.m) continue;
      // CookFinishBatchRsp: f1 retcode, f2 req, repeated f3 resultList
      // (each CookFinishBatchResult has f1 resultFood, f2 extraInfo).
      if (e.f === 3) {
        const res = parseCookBatchResult(e.m);
        if (res && res.food) {
          results.push(res);
          if (!food) food = res.food;
          continue;
        }
      }
      // echoed request can be a batch req or legacy single req
      if (!req) {
        const r = parseCookFinishBatchReqBody(e.raw) || parseCookFinishReqBody(e.raw);
        if (r) { req = r; continue; }
      }
      // One CookFinishBatchResult entry (f1 resultFood, f2 extraInfo).
      const res = parseCookBatchResult(e.m);
      if (res && res.food) {
        results.push(res);
        if (!food) food = res.food;
        continue;
      }
      // Legacy CookFinishRsp f2 resultFood (RewardItemData).
      const rf = parseRewardItemFields(e.m);
      if (rf) {
        if (!food) food = rf;
        continue;
      }
      if (!extra) { extra = e.m; continue; }
    }
    if (!req) return null;
    return { req, retcode, extra, food, results, mode: req.mode };
  }

  function syncCookIngredientConfigs() {
    for (const ing of autoCook.ingredients) {
      if (ing.configId !== null && ing.configId !== undefined) continue;
      const it = itemBag.get(ing.guid);
      if (it) ing.configId = it.configId;
    }
    for (const group of autoCook.groups) {
      for (const ing of group) {
        if (ing.configId !== null && ing.configId !== undefined) continue;
        const it = itemBag.get(ing.guid);
        if (it) ing.configId = it.configId;
      }
    }
  }

  function finishAutoCookAttempt(now, ok, detail, consume = false) {
    const pend = autoCook.pending;
    autoCook.pending = null;
    autoCook.pendingAt = 0;
    autoCook.pendingUntil = 0;
    if (ok && consume && pend && Array.isArray(pend.pairs)) {
      // Optimistic bag decrement until the real 1631 notification arrives.
      for (const p of pend.pairs) {
        const it = itemBag.get(p.guid);
        if (!it) continue;
        it.count = Math.max(0, (it.count || 0) - p.count);
        if (it.count <= 0) {
          itemBag.delete(p.guid);
          removedBagGuids.add(p.guid);
        }
      }
      syncCookIngredientConfigs();
    }
    if (ok) {
      autoCook.completed += 1;
      autoCook.lastResultAt = now;
      autoCook.lastError = null;
      autoCook.nextAt = now + Math.max(autoCook.intervalMs, 1500);
      dlog('cook', `cook confirmed (${detail}) recipe=${autoCook.recipeId} total=${autoCook.completed}`, { recipeId: autoCook.recipeId, completed: autoCook.completed, detail });
      pushEvent('cook', `cooked recipe ${autoCook.recipeId} (total ${autoCook.completed})`);
      ddecision('autoCook', 'cook confirmed', detail);
      scheduleAutoUnstuck('auto cook');
    } else {
      autoCook.failures += 1;
      autoCook.lastError = detail;
      autoCook.nextAt = now + (/retcode 504\b/.test(detail)
        ? Math.max(5000, autoCook.intervalMs)
        : Math.max(1000, autoCook.intervalMs));
      dlog('cook', `cook failed: ${detail}`, { recipeId: autoCook.recipeId, failures: autoCook.failures }, 'warn');
      pushEvent('cook', detail);
      ddecision('autoCook', 'cook failed', detail);
    }
  }

  function confirmAutoCookFromBag(now) {
    const pend = autoCook.pending;
    if (!pend || !pend.before || !Array.isArray(pend.pairs)) return;
    for (const p of pend.pairs) {
      const before = pend.before[p.guid] !== undefined ? pend.before[p.guid] : 0;
      const it = itemBag.get(p.guid);
      const cur = it ? it.count : 0;
      if (cur > before - p.count) return;
    }
    finishAutoCookAttempt(now, true, 'ingredients consumed');
  }

  function learnCookRequestFrame(cmdId, body, parsed, source) {
    const now = Date.now();
    const prev = autoCook.cmd !== null && autoCook.recipeId === parsed.recipeId
      && autoCook.stoveGuid === parsed.stoveGuid && autoCook.cmd === cmdId;
    const sameRecipe = autoCook.recipeId === parsed.recipeId;
    autoCook.cmd = cmdId;
    autoCook.mode = parsed.mode;
    autoCook.wireStyle = parsed.wireStyle;
    autoCook.recipeId = parsed.recipeId;
    autoCook.stoveGuid = parsed.stoveGuid;
    autoCook.sceneId = semantic.sceneId !== null && semantic.sceneId !== undefined ? semantic.sceneId : null;
    {
      const stoveEnt = entities.get(String(parsed.stoveGuid));
      autoCook.stovePos = stoveEnt && typeof stoveEnt.x === 'number' && typeof stoveEnt.z === 'number'
        ? { x: stoveEnt.x, y: stoveEnt.y, z: stoveEnt.z }
        : null;
    }
    autoCook.isFreeMode = parsed.isFreeMode;
    autoCook.hadFreeModeField = parsed.hadFreeModeField;
    autoCook.templateHex = Buffer.from(body).toString('hex');
    autoCook.learnedAt = now;
    autoCook.learnedFrom = source;
    if (!sameRecipe) {
      autoCook.outputConfigId = null;
      autoCook.outputCount = 0;
    }
    const mapPair = (p) => {
      const it = itemBag.get(p.guid);
      return { guid: p.guid, count: p.count, configId: it ? it.configId : null };
    };
    autoCook.groups = parsed.groups.map((group) => group.map(mapPair));
    autoCook.ingredients = autoCook.groups.flat();
    autoCook.lastError = null;
    stateDirty = true;
    if (autoCook.enabled) autoCook.nextAt = now + Math.max(1500, autoCook.intervalMs);
    if (!prev) {
      dlog('cook', `learned cook request cmd=${cmdId} recipe=${parsed.recipeId} stove=${parsed.stoveGuid} groups=${autoCook.groups.length} pairs=${parsed.pairs.map((p) => p.guid + 'x' + p.count).join(',')}`, {
        cmdId, recipeId: parsed.recipeId, stoveGuid: parsed.stoveGuid,
        groups: autoCook.groups.length, pairs: parsed.pairs, mode: parsed.mode, wireStyle: parsed.wireStyle, source,
      });
      pushEvent('cook', `learned recipe ${parsed.recipeId} (cmd ${cmdId}, ${autoCook.groups.length} portions) from ${source}`);
    }
  }

  function learnCookResponseFrame(cmdId, body, parsed) {
    const now = Date.now();
    const firstResponse = autoCook.responseCmd !== cmdId;
    autoCook.responseCmd = cmdId;
    autoCook.lastResponseAt = now;
    autoCook.lastRetcode = parsed.retcode;
    if (firstResponse) stateDirty = true;
    if (firstResponse) dlog('cook', `learned cook response cmd=${cmdId} retcode=${parsed.retcode}`, { cmdId, retcode: parsed.retcode });
    if (parsed.food && Number.isInteger(parsed.food.configId) && parsed.food.configId > 0
        && parsed.retcode === 0) {
      const changed = autoCook.outputConfigId !== parsed.food.configId;
      const learnedCfg = parsed.food.configId;
      autoCook.outputConfigId = learnedCfg;
      autoCook.outputCount = Array.isArray(parsed.results) && parsed.results.length
        ? parsed.results.reduce((sum, r) => sum + ((r.food && r.food.count) || 0), 0)
        : (parsed.food.count || 0);
      if (changed) {
        stateDirty = true;
        dlog('cook', `learned cooked food item config=${autoCook.outputConfigId} count=${autoCook.outputCount}`, { outputConfigId: autoCook.outputConfigId, outputCount: autoCook.outputCount });
        pushEvent('cook', `learned cooked meal ${learnedCfg} (${autoCook.outputCount} portion${autoCook.outputCount === 1 ? '' : 's'})`);
      }
      // Both auto-cook and auto-eat follow the food that the cook actually made,
      // whether this was a manual cook or an auto-cook batch.
      if (!autoEat.food || Number(autoEat.food.configId) !== Number(learnedCfg)) {
        autoEat.food = { ...(autoEat.food || {}), guid: null, configId: learnedCfg };
        stateDirty = true;
        dlog('cook', `auto eat food config -> ${learnedCfg} (learned from cook result)`);
        pushEvent('eat', `food target learned from cook: config ${learnedCfg}`);
      }
    }
    const anywherePending = cookAnywhere.pending;
    if (anywherePending && parsed.req.recipeId === anywherePending.recipeId
        && parsed.req.stoveGuid === anywherePending.stoveGuid) {
      if (parsed.retcode !== 0) {
        cookAnywhere.pending = null;
        cookAnywhere.lastError = `cook rejected retcode ${parsed.retcode}`;
        cookAnywhere.last = {
          ok: false,
          recipeId: anywherePending.recipeId,
          foodConfigId: anywherePending.foodConfigId,
          quantity: anywherePending.quantity,
          retcode: parsed.retcode,
          detail: cookAnywhere.lastError,
          at: now,
        };
        dlog('cook', `cook anywhere rejected retcode=${parsed.retcode} recipe=${anywherePending.recipeId}`, { recipeId: anywherePending.recipeId, retcode: parsed.retcode }, 'warn');
        pushEvent('cook', `cook anywhere rejected retcode ${parsed.retcode}`);
      } else {
        // Optimistic bag decrement until the real 1631 notification arrives.
        if (Array.isArray(anywherePending.pairs)) {
          for (const p of anywherePending.pairs) {
            const it = itemBag.get(p.guid);
            if (!it) continue;
            it.count = Math.max(0, (it.count || 0) - p.count);
            if (it.count <= 0) {
              itemBag.delete(p.guid);
              removedBagGuids.add(p.guid);
            }
          }
          syncCookIngredientConfigs();
        }
        const resultFoodCfg = parsed.food && Number.isInteger(parsed.food.configId) && parsed.food.configId > 0
          ? parsed.food.configId : anywherePending.foodConfigId;
        const resultCount = Array.isArray(parsed.results) && parsed.results.length
          ? parsed.results.reduce((sum, r) => sum + ((r.food && r.food.count) || 0), 0)
          : ((parsed.food && parsed.food.count) || anywherePending.quantity);
        cookAnywhere.pending = null;
        cookAnywhere.completed += 1;
        cookAnywhere.lastError = null;
        cookAnywhere.last = {
          ok: true,
          recipeId: anywherePending.recipeId,
          foodConfigId: anywherePending.foodConfigId,
          resultFoodConfigId: resultFoodCfg,
          quantity: anywherePending.quantity,
          resultCount,
          detail: 'cooked',
          at: now,
        };
        dlog('cook', `cook anywhere confirmed recipe=${anywherePending.recipeId} qty=${anywherePending.quantity} food=${resultFoodCfg} count=${resultCount}`, { recipeId: anywherePending.recipeId, quantity: anywherePending.quantity, resultFoodCfg, resultCount });
        const foodName = foodInfo(anywherePending.foodConfigId)?.name || ('#' + anywherePending.foodConfigId);
        pushEvent('cook', `cooked ${anywherePending.quantity} portion(s) of ${foodName}`);
        scheduleAutoUnstuck('cook anywhere');
      }
      stateDirty = true;
      return;
    }
    const pend = autoCook.pending;
    if (pend && parsed.req.recipeId === pend.recipeId && parsed.req.stoveGuid === pend.stoveGuid) {
      if (parsed.retcode !== 0) {
        finishAutoCookAttempt(now, false, `cook rejected retcode ${parsed.retcode}`);
      } else {
        finishAutoCookAttempt(now, true, 'server response', true);
      }
      return;
    }
    // Manual cook response while auto cook is enabled: hold off until the
    // bag update adds the cooked food; autoCookTick waits for it to run out.
    if (!pend && autoCook.enabled && autoCook.cmd !== null
        && parsed.req.recipeId === autoCook.recipeId && parsed.req.stoveGuid === autoCook.stoveGuid) {
      autoCook.nextAt = now + Math.max(1500, autoCook.intervalMs);
      dlog('cook', 'manual cook finished; waiting for cooked food to appear/run out', { at: autoCook.nextAt, outputConfigId: autoCook.outputConfigId });
    }
  }

  function observeCookPacket(direction, frame) {
    const body = frame.body;
    if (!body || body.length < 4 || body.length > 4096) return;
    if (direction === 'c2s') {
      const parsed = parseCookFinishBatchReqBody(body) || parseCookFinishReqBody(body);
      if (parsed) learnCookRequestFrame(frame.cmdId, body, parsed, 'manual cook request');
    } else {
      const parsed = parseCookFinishRspBody(body);
      if (parsed) learnCookResponseFrame(frame.cmdId, body, parsed);
    }
  }

  // FoodQuickBarNotify (s2c cmd 3931): repeated f1 { f1: slotIndex, f2: itemGUID }.
  const trackFoodQuickBar = (body) => {
    const root = parseDeep(body);
    const now = Date.now();
    const next = new Map();
    for (const e of pfields(root, 1)) {
      if (!e.m) continue;
      const idx = numOf(pfield(e.m, 1), 0);
      const gb = varintBigOf(pfield(e.m, 2));
      if (gb === null) continue;
      const guid = gb.toString();
      if (!guid || guid === '0') continue;
      next.set(idx, { guid, at: now });
    }
    quickFoodSlots.clear();
    for (const [idx, slot] of next) quickFoodSlots.set(idx, slot);
    stateDirty = true;
  };

  const buildEatBodyForGuid = (guid) => {
    const fields = rawFields(eatTemplate || Buffer.alloc(0));
    const parts = [];
    let wroteGuid = false;
    for (const f of fields) {
      if (f.f === 1) {
        if (!wroteGuid) { parts.push(pbVarint(1, BigInt(guid))); wroteGuid = true; }
      } else if (f.f < 100) {
        // UseItemReq's food detail (field 100+) is optional and can contain
        // item/position-specific data captured from the last manual eat.
        // Replaying it for a different stack makes the server reject an
        // otherwise valid food GUID.
        parts.push(f.raw);
      }
    }
    if (!wroteGuid) parts.unshift(pbVarint(1, BigInt(guid)));
    return Buffer.concat(parts);
  };

  // FoodQuickBarSetReq (c2s cmd 3932): set slot 0 to the food we are about to eat.
  // The server rejects PlayEateReq with retcode 601 unless the item is the active
  // (slot 0) quickbar food, even when it is in the bag.
  const buildQuickBarSetBody = (guid) => pbMessage(1, [pbVarint(2, BigInt(guid))]);

  // Cooked meals use entity type 204 in entity-cfg.json. Detecting food by type
  // means auto eat also works when the learned meal is not the one in the
  // portable meal pack.
  const FOOD_ENTITY_TYPE = 204;
  const isFoodConfig = (configId) => {
    const rows = ENTITY_CFG[String(configId)];
    if (!rows || !rows.length) return false;
    for (const r of rows) if (r && Number(r[1]) === FOOD_ENTITY_TYPE) return true;
    return false;
  };
  const foodsInBag = () => {
    const out = [];
    for (const it of itemBag.values()) {
      if (!it || it.count <= 0) continue;
      if (!isFoodConfig(it.configId)) continue;
      out.push(it);
    }
    out.sort((a, b) => (b.at || 0) - (a.at || 0));
    return out;
  };

  const pickFoodCandidate = (now) => {
    const cfg = autoEat.food && autoEat.food.configId !== undefined && autoEat.food.configId !== null
      ? Number(autoEat.food.configId) : null;
    const isBad = (g) => (badFoodUntil.get(String(g)) || 0) > now;
    // Photon RealEatFood / Silent Eat iterates quickbar slots 0..2 in order.
    for (let slotIdx = 0; slotIdx <= 2; slotIdx += 1) {
      const slot = quickFoodSlots.get(slotIdx);
      if (!slot || !slot.guid) continue;
      const g = String(slot.guid);
      const it = itemBag.get(g);
      if (it && it.count <= 0) continue;
      if (bagItemIsShiny(it)) continue;
      if (isBad(g)) continue;
      return { guid: g, configId: it ? it.configId : undefined, at: slot.at || 0, source: 'slot-' + slotIdx };
    }
    // Any real food in the bag is fair game; prefer the learned/config'd meal.
    const foods = foodsInBag().filter((it) => !isBad(it.guid));
    if (foods.length) {
      if (cfg !== null) {
        const match = foods.find((it) => Number(it.configId) === cfg);
        if (match) return { guid: match.guid, configId: match.configId, at: match.at || 0, source: 'bag-preferred' };
      }
      const best = foods[0];
      return { guid: best.guid, configId: best.configId, at: best.at || 0, source: 'bag-any' };
    }
    if (cfg !== null) {
      // Strict target: only eat the configured meal (learned from the cook
      // result). Never silently fall back to a random quickbar/old food.
      let bestBag = null;
      for (const it of itemBag.values()) {
        if (it.configId !== cfg || it.count <= 0) continue;
        if (isBad(it.guid)) continue;
        if (!bestBag || (it.at || 0) > bestBag.at) {
          bestBag = { guid: it.guid, at: it.at || 0, source: 'bag' };
        }
      }
      if (bestBag) return bestBag;
      let bestQuick = null;
      let activeUnknown = null;
      for (const [idx, slot] of quickFoodSlots) {
        if (!slot || !slot.guid) continue;
        const g = slot.guid;
        const it = itemBag.get(g);
        if (isBad(g)) continue;
        if (it) {
          if (it.configId !== cfg || it.count <= 0) continue;
          if (!bestQuick || (slot.at || 0) > bestQuick.at) {
            bestQuick = { guid: g, at: slot.at || 0, source: 'quick' };
          }
        } else if (!activeUnknown || idx < activeUnknown.idx) {
          // Mid-session attach often misses the food stack's 1631 snapshot.
          // Any food quickbar slot is worth trying: the server validates the
          // GUID and a 1620/601 rejection blacklists it. Prefer slot 0.
          activeUnknown = { guid: g, at: slot.at || 0, source: 'quick-active-' + idx, idx };
        }
      }
      if (bestQuick) return bestQuick;
      if (activeUnknown) return { guid: activeUnknown.guid, at: activeUnknown.at, source: activeUnknown.source };
      return null;
    }
    let bestQuick = null;
    for (const [idx, slot] of quickFoodSlots.entries()) {
      if (!slot || !slot.guid) continue;
      const g = slot.guid;
      const it = itemBag.get(g);
      if (it && it.count <= 0) continue;
      if (cfg !== null && it && Number(it.configId) !== cfg) continue;
      if (isBad(g)) continue;
      if (!bestQuick || (slot.at || 0) > bestQuick.at) {
        bestQuick = { guid: g, configId: it ? it.configId : undefined, at: slot.at || 0, source: 'quick-' + idx };
      }
    }
    if (bestQuick) return bestQuick;
    const lastGuid = autoEat.food && autoEat.food.guid ? String(autoEat.food.guid) : null;
    if (lastGuid && !isBad(lastGuid)) {
      const it = itemBag.get(lastGuid);
      if (!it || it.count > 0) return { guid: lastGuid, at: 0, source: 'last' };
    }
    return null;
  };

  const applySemantic = (direction, frame) => {
    const cmd = frame.cmdId;
    let stealthAck = false;
    if (direction === 's2c') {
      const now = Date.now();
      if (stealthHide && now - stealthHideAt > 6000) stealthHide = false;
      if (stealthHide) {
        if (cmd === 5015) {
          // Server accepted the synthetic handshake: keep this ack away from
          // the client too, then resume normal forwarding (5017/5018 etc).
          suppressServerPacket = true;
          stealthHide = false;
          stealthAck = true;
        } else if (cmd === 5017 || cmd === 5018) {
          // live entity spawn/despawn updates are forwarded to the client
        } else if ((cmd >= 5000 && cmd < 5100) || cmd === 903) {
          suppressServerPacket = true;
        }
      }
      // Evidence that the client is really in the world (not on the loading
      // or login screen). Resync/5026 must stay quiet until one of these hits.
      if (cmd === 5016 || cmd === 5017 || cmd === 5018 || cmd === 10328) liveInWorld = true;
      if (cmd === 5015 && !stealthAck) liveInWorld = true;
    }
    if (direction === 'c2s') {
      if (cmd === 10327 || cmd === 150 || cmd === 125) liveInWorld = true;
      // Real client scene enter/transport/interaction request: let the game's
      // own 5001 + handshake through untouched and stop stealth for it.
      if (cmd === 902 || cmd === 910 || cmd === 961 || cmd === 966 || cmd === 983
          || cmd === 5002 || cmd === 5006 || cmd === 5014 || cmd === 5019
          || cmd === 5021 || cmd === 5026 || cmd === 5036 || cmd === 5038
          || cmd === 4427) {
        const now = Date.now();
        clientSceneIntentAt = now;
        clearStealth('client scene request cmd ' + cmd);
        sceneSyncPendingAt = 0;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        rapidSync.emptySince = 0;
        rapidSync.nextAt = Math.max(rapidSync.nextAt, now + RAPID_SYNC_SETTLE_MS);
        dlog('scene', `client scene request cmd=${cmd}; pausing stealth resync`);
      }
    }
    if (cmd === 5031 && direction === 's2c') {
      const root = parseDeep(frame.body);
      const ret = numOf(pfield(root, 1), 0);
      const retcode = ret === null || ret === undefined ? 0 : ret;
      autoUnstuck.pending = false;
      autoUnstuck.ok = retcode === 0;
      autoUnstuck.lastRetcode = retcode;
      autoUnstuck.completed += 1;
      autoUnstuck.lastError = retcode === 0 ? null : `I'm Stuck rejected retcode ${retcode}`;
      stateDirty = true;
      dlog('cook', `I'm Stuck response retcode=${retcode}`, { retcode });
      return;
    }
    if (cmd === 5001) {
      if (direction === 's2c') applySceneData(frame.body);
      return;
    }
    if (cmd === 5015 && direction === 's2c') {
      // Scene loading done ack: the client finished the 5001 handshake.
      const wasSeq = sceneLoadSeq;
      sceneLoading = false;
      sceneReadyAt = Date.now();
      if (!stealthAck) {
        // Visible client scene load just finished: give the game a moment to
        // process its post-enter packets before stealth resync kicks in again.
        clientSceneIntentAt = 0;
        rapidSync.nextAt = Math.max(rapidSync.nextAt, sceneReadyAt + RAPID_SYNC_SETTLE_MS);
      }
      dlog('scene', `5015 loading done seq=${wasSeq} phase=${autoRefresh.phase} rapidWait=${!!rapidSync.waitingAt} creatures=${creatures.size} stealthAck=${stealthAck}`);
      // Fire immediately instead of waiting for the periodic tick.
      try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
      try { autoEatTick(); } catch (error) { autoEat.lastError = error.message; }
      try { autoCookTick(); } catch (error) { autoCook.lastError = error.message; }
      try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      return;
    }
    if (cmd === 5016 && direction === 's2c') {
      // 0x1398 entity state update (tree/ore hit progress): record hit evidence.
      try {
        const root = parseDeep(frame.body);
        const rec = pfield(root, 1);
        const eid = rec && rec.m ? varintBigOf(pfield(rec.m, 1)) : null;
        if (eid !== null) toolJobOnEntityUpdate(String(eid));
      } catch { /* malformed 5016 */ }
      return;
    }
    if (cmd === 5017 && direction === 's2c') {
      starEventOnRemoveBody(frame.body);
      toolJobOnEntityRemove(frame.body);
      const removed = applyEntityRemoveNotify(frame.body);
      if (removed) dlog('capture', `5017 removed ${removed} creature(s)`, { removed, left: creatures.size });
      return;
    }
    if (cmd === 5018 && direction === 's2c') {
      const added = applyEntityCreateNotify(frame.body);
      if (added > 0) {
        dlog('capture', `5018 added ${added} creature(s)`, { added, total: creatures.size });
        // Capture spawned creatures immediately, in the same packet tick.
        try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
        try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      }
      return;
    }
    if (cmd === 10327 || cmd === 10328) {
      const root = parseDeep(frame.body);
      if (!root.length) return;
      if (cmd === 10328) { const w = pfield(root, 2); if (w && w.m) applyEntitySync(w.m); }
      else applyEntitySync(root);
      return;
    }
    if (cmd === 920) {
      const root = parseDeep(frame.body);
      for (const batch of pfields(root, 1)) {
        if (!batch.m) continue;
        for (const rec of batch.m) if (rec.m) readEntityRecord(rec.m);
      }
      return;
    }
    if (cmd === 150) { // PlayMoveReq: f6 { f1:x, f2:y, f3:z } is the real client player position
      const root = parseDeep(frame.body);
      const f6 = pfield(root, 6);
      if (f6 && f6.m) {
        const x = numOf(pfield(f6.m, 1));
        const y = numOf(pfield(f6.m, 2));
        const z = numOf(pfield(f6.m, 3));
        if (typeof x === 'number' && typeof z === 'number') {
          counters.lastToolPos = { x, y, z };
          if (direction === 'c2s') {
            playerPos = { x, y: typeof y === 'number' ? y : 0, z };
            lastMoveReportAt = Date.now();
          }
        }
      }
      return;
    }
    if (cmd === 8967) { // player entity binding: f2 { f1: entityId, f2: uid }
      const root = parseDeep(frame.body);
      const f2 = pfield(root, 2);
      if (f2 && f2.m) {
        const id = numOf(pfield(f2.m, 1));
        const uid = numOf(pfield(f2.m, 2));
        if (uid !== null) setPlayerUid(uid);
        if (id !== null && uid !== null) upsertEntity(id, { uid });
      }
      return;
    }
    if (cmd === 10337) { // input/action: carries the player uid in f2.f3
      const root = parseDeep(frame.body);
      const f2 = pfield(root, 2);
      if (f2 && f2.m) setPlayerUid(numOf(pfield(f2.m, 3)));
      return;
    }
    if (cmd === 108) { // own player info (s2c)
      const root = parseDeep(frame.body);
      const uid = numOf(pfield(root, 1));
      if (uid !== null) setPlayerUid(uid);
      const nm = pfield(root, 4);
      if (nm && nm.txt) { playerName = nm.txt; counters.playerName = nm.txt; }
      const p22 = pfield(root, 22);
      if (p22 && p22.raw) {
        const pf = parseDeep(p22.raw);
        const x = numOf(pfield(pf, 1));
        const y = numOf(pfield(pf, 2));
        const z = numOf(pfield(pf, 3));
        if (typeof x === 'number' && typeof z === 'number') counters.lastToolPos = { x, y, z };
      }
      return;
    }
    if (cmd === 4329) { // interaction/target position (c2s)
      const root = parseDeep(frame.body);
      const f3 = pfield(root, 3);
      if (f3 && f3.m) {
        const tr = readTransform([{ f: 100, w: 2, m: f3.m }]);
        if (tr) counters.lastActionPos = tr.pos;
      }
      return;
    }
    if (cmd === 4314 || cmd === 4318) {
      registerNames(parseDeep(frame.body));
      return;
    }
    if (cmd === 4589 || cmd === 4590) {
      registerNames(parseDeep(frame.body));
      return;
    }
    if (cmd === 1631 && direction === 's2c') {
      trackBagItems(frame.body);
      return;
    }
    if (cmd === 366 && direction === 's2c') {
      // MultiNpcShopSellListNotify: f1 npcID, f2 map<itemConfigId, price>.
      const root = parseDeep(frame.body);
      const npcId = numOf(pfield(root, 1));
      if (npcId !== null) {
        const prices = new Map();
        for (const e of pfields(root, 2)) {
          if (!e.m) continue;
          const cfg = numOf(pfield(e.m, 1));
          const price = numOf(pfield(e.m, 2), 0);
          if (cfg !== null) prices.set(cfg, price);
        }
        sellNpcs.set(npcId, prices);
        sellNpcsSceneId = semantic.sceneId;
        stateDirty = true;
        dlog('sell', `scene shop NPC ${npcId}: buys ${prices.size} item config(s)`, { npcConfigId: npcId, items: prices.size });
      }
      return;
    }
    if (cmd === 178 && direction === 'c2s') {
      // PlaySellReq: learn the shop NPC from a manual sell and never treat
      // our own injected sell request as a manual one.
      const root = parseDeep(frame.body);
      const npcId = numOf(pfield(root, 2));
      if (npcId !== null && npcId > 0 && !autoSell.pending) {
        if (autoSell.learnedNpcConfigId !== npcId) {
          autoSell.learnedNpcConfigId = npcId;
          stateDirty = true;
          dlog('sell', `learned shop npcConfigId=${npcId} from manual sell`, { npcConfigId: npcId });
        }
      }
      return;
    }
    if (cmd === 317 && direction === 's2c') {
      applySellResponse(frame.body);
      return;
    }
    if (cmd === 3931 && direction === 's2c') {
      trackFoodQuickBar(frame.body);
      return;
    }
    if (cmd === 1620 && direction === 's2c') {
      // UseItemRsp: 1 retcode (0 omitted) 2 echo of request. A watering-can
      // request is identified by detail field 101 inside the echoed request.
      const root = parseDeep(frame.body);
      const retRaw = numOf(pfield(root, 1));
      const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
      const reqE = pfield(root, 2);
      const looksLikeWater = reqE && reqE.m && pfield(reqE.m, 101);
      if (looksLikeWater || (autoWater.pending && (!reqE || !reqE.m))) {
        const pw = autoWater.pending;
        if (pw) {
          if (ret === 0) {
            const nowW = Date.now();
            autoWater.watered += pw.guids.length;
            for (const g of pw.guids) {
              const n = gatherNodes.get(g);
              if (n) n.flower = { ...(n.flower || {}), watered: true };
              autoWater.wateredGuids.set(g, nowW);
            }
            autoWater.pending = null;
            autoWater.lastError = null;
            autoWater.nextAt = Date.now() + autoWater.intervalMs;
            stateDirty = true;
            dlog('water', `watered ${pw.guids.length} flower(s) (rpc ${pw.rpcId})`, { guids: pw.guids, rpcId: pw.rpcId });
            pushGatherLog({ ok: true, status: 'watered', name: `${pw.guids.length} flower(s)`, guid: '', detail: `watering accepted (rpc ${pw.rpcId})` });
          } else {
            autoWater.failed += 1;
            autoWater.pending = null;
            autoWater.nextAt = Date.now() + Math.max(600, autoWater.intervalMs * 2);
            autoWater.lastError = `watering rejected (retcode ${ret})`;
            pushGatherLog({ ok: false, status: 'water-failed', name: `${pw.guids.length} flower(s)`, guid: '', detail: autoWater.lastError });
          }
        }
        return;
      }
      // Eat response: 1 retcode (0 omitted) 2 echo of request
      if (ret !== 0) {
        const badGuid = autoEat.pendingGuid || (autoEat.food && autoEat.food.guid ? String(autoEat.food.guid) : null);
        if (ret === 601) {
          // Direct eat was rejected as non-slot-0: fall back to setting slot 0 and template body.
          autoEat.useTemplateNext = true;
          autoEat.eatRetries = (autoEat.eatRetries || 0) + 1;
          autoEat.lastError = 'eat rejected (601): re-setting the food slot';
          autoEat.pendingUntil = 0;
          autoEat.pendingGuid = null;
          if (badGuid && autoEat.eatRetries < 4) {
            autoEat.preparedGuid = badGuid;
            autoEat.preparedAt = 0;
            autoEat.quickbarAckAt = 0;
            autoEat.quickbarRetries = 0;
            injectCommand(3932, buildQuickBarSetBody(badGuid));
            autoEat.preparedAt = Date.now();
            autoEat.nextAt = Date.now() + 500;
          } else {
            if (badGuid) badFoodUntil.set(String(badGuid), Date.now() + 30000);
            autoEat.preparedGuid = null;
            autoEat.eatRetries = 0;
            autoEat.nextAt = Date.now() + 2000;
          }
          pushEvent('eat', `eat retcode 601 -> re-setting slot 0 (attempt ${autoEat.eatRetries})`);
          return;
        }
        if (badGuid) {
          // Do NOT delete the item locally: the server still owns it, and a
          // wrong delete makes the food vanish from the tracker for good.
          badFoodUntil.set(String(badGuid), Date.now() + 60000);
        }
        autoEat.lastError = 'eat retcode ' + ret;
        autoEat.pendingUntil = 0;
        autoEat.pendingGuid = null;
        autoEat.preparedGuid = null;
        autoEat.nextAt = Date.now() + 400;
        pushEvent('eat', 'eat rejected retcode ' + ret + (badGuid ? ` (guid ${badGuid})` : ''));
      } else {
        autoEat.eatRetries = 0;
      }
      return;
    }
    if (cmd === 3933 && direction === 's2c') {
      // FoodQuickBarSetRsp: f1 retcode (0 omitted), f2 echoed FoodQuickBarSetReq.
      try {
        const root = parseDeep(frame.body);
        const retRaw = numOf(pfield(root, 1));
        const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
        if (ret === 0) {
          autoEat.quickbarAckAt = Date.now();
          autoEat.quickbarRetries = 0;
          if (autoEat.preparedGuid) autoEat.nextAt = 0;
          dlog('eat', 'quickbar slot 0 confirmed by server');
        } else {
          // Slot set refused: do not fire an eat that is certain to be rejected.
          autoEat.quickbarAckAt = 0;
          autoEat.preparedGuid = null;
          autoEat.lastError = `quickbar set rejected retcode ${ret}`;
          autoEat.nextAt = Date.now() + 1200;
          pushEvent('eat', autoEat.lastError);
        }
        stateDirty = true;
      } catch { /* malformed 3933 */ }
      return;
    }
    if (cmd === 3403 && direction === 's2c') {
      // StaminaChangeNotify: 1 changeValue(int32) 2 newValue 3 playerUid 4 limit 5 foodItemId 6 reason
      // proto3 omits zero fields, so a missing newValue means stamina = 0.
      const root = parseDeep(frame.body);
      const newVal = numOf(pfield(root, 2), 0);
      const limit = numOf(pfield(root, 4));
      const food = numOf(pfield(root, 5));
      const reason = numOf(pfield(root, 6));
      const changeBig = varintBigOf(pfield(root, 1));
      const change = changeBig === null ? null : Number(BigInt.asIntN(32, changeBig));
      if (newVal !== null) { semantic.staminaPoints = newVal; semantic.staminaSource = 'packet'; }
      if (limit !== null) semantic.staminaLimit = limit;
      toolJobOnStamina();
      if (newVal !== null && newVal >= ((autoEat.pendingCur || 0) + 3) && autoEat.pendingUntil && Date.now() <= autoEat.pendingUntil) {
        autoEat.fed += 1;
        autoEat.failCount = 0;
        const used = autoEat.pendingGuid ? String(autoEat.pendingGuid) : null;
        if (used) {
          const it = itemBag.get(used);
          if (it) {
            it.count = Math.max(0, (it.count || 1) - 1);
            if (it.count <= 0) itemBag.delete(used);
          }
        }
        autoEat.pendingUntil = 0;
        autoEat.pendingGuid = null;
        autoEat.preparedGuid = null;
        pushEvent('eat', `stamina restored to ${newVal}/${limit ?? semantic.staminaLimit ?? '?'}`);
      }
      if (food) {
        // The stamina packet only says what was just eaten; if a cook result
        // already taught the meal config, keep that as the single source of
        // truth so a stale/other food can never override the cooked meal.
        if (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined) {
          if (!autoEat.food || Number(autoEat.food.configId) !== Number(autoCook.outputConfigId)) {
            autoEat.food = { ...(autoEat.food || {}), guid: null, configId: Number(autoCook.outputConfigId) };
            stateDirty = true;
          }
        } else {
          autoEat.food = { ...(autoEat.food || {}), configId: food };
        }
      }
      return;
    }
    if (direction === 'c2s' && cmd === 1619) {
      // UseItemReq. A watering-can splash carries detail field 101
      // (UseItemWateringCanParam with targetGuidList); otherwise it is the
      // food/eat request auto-eat learns.
      const t = parseDeep(frame.body);
      if (pfield(t, 101)) { learnWaterTemplate(frame.body); return; }
      // Eat request (CsPacketModuleUtil.EatFood -> server): 1 itemGUID 2 count 3 type
      eatCmd = 1619;
      eatTemplate = frame.body;
      const guildVal = numOf(pfield(t, 1));
      if (guildVal !== null && eatTemplate) {
        autoEat.food = { ...(autoEat.food || {}), guid: String(guildVal) };
      }
      return;
    }
    if (cmd === 902 && direction === 'c2s') {
      // Scene enter / refresh request (enter home/visit scene or return).
      lastObserved902 = { body: Buffer.from(frame.body), at: Date.now() };
      dlog('refresh', `observed c2s 902 body=${frame.body.toString('hex')}`, { at: lastObserved902.at });
      // Fast-travel bookkeeping: remember the point so it can be replayed.
      try {
        const root902 = parseDeep(frame.body);
        const pid = numOf(pfield(root902, 1));
        if (pid !== null && pid !== undefined && Number.isFinite(Number(pid))) {
          const pguid = varintBigOf(pfield(root902, 2));
          const key = Number(pid);
          const rec = fastTravel.points.get(key) || {
            pointId: key, pointGuid: null, label: '', sceneId: null, count: 0, lastAt: 0,
            bodyHex: frame.body.toString('hex'),
          };
          if (pguid !== null) rec.pointGuid = pguid.toString();
          rec.count += 1;
          rec.lastAt = Date.now();
          rec.bodyHex = frame.body.toString('hex');
          fastTravel.points.set(key, rec);
          fastTravel.lastPointId = key;
          fastTravel.lastPointAt = Date.now();
          stateDirty = true;
          dlog('travel', `learned fast-travel point ${key}${rec.label ? ' (' + rec.label + ')' : ''}`, { pointId: key, guid: rec.pointGuid });
        }
      } catch { /* malformed 902 body: keep refresh logic, skip fast travel */ }
      return;
    }
    if (cmd === 903 && direction === 's2c') {
      const root = parseDeep(frame.body);
      const ret = numOf(pfield(root, 1));
      dlog('refresh', `s2c 903 scene enter ack retcode=${ret}`, { retcode: ret, body: frame.body.toString('hex') });
      if (ret !== null && ret !== undefined && ret !== 0
          && (autoRefresh.phase === 'waiting_enter' || autoRefresh.phase === 'waiting_return')) {
        const phase = autoRefresh.phase;
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = Date.now() + 5000;
        autoRefresh.lastError = `scene refresh ${phase === 'waiting_enter' ? 'enter' : 'return'} rejected (retcode ${ret})`;
        dlog('refresh', autoRefresh.lastError, { phase, retcode: ret, target: autoRefresh.targetScene, auxSceneId });
        pushEvent('refresh', autoRefresh.lastError);
      }
      return;
    }
    if (direction === 'c2s' && GATHER_CMDS.has(cmd)) {
      // Gather commands (943 PickUpEntity, 990 BatchPickUp, 3601 HarvestPlant,
      // 992 InteractEntityStart, 348 PickTemporaryItem): learn the real
      // client's request bodies so auto gather can replay/adapt them.
      learnGatherTemplate(cmd, frame.body);
      return;
    }
    if (cmd === 125 && direction === 'c2s') {
      const parsed = rawFields(frame.body);
      // Tool swings (tree chop / ore mining) carry f4 spans or f16: learn them as
      // dedicated swing templates and never touch the capture template.
      if (isToolSwing125(parsed)) {
        learnToolSwingTemplate(parsed);
        return;
      }
      // MapPlayAttackReq (capture request): remember it only when it is a real
      // capture request (playGUID + objGUID + posInList).
      if (isValidCaptureTemplate(parsed)) {
        attackTemplate = parsed;
        try { const parsedTool = parseDeep(frame.body); if (Number(numOf(pfield(parsedTool, 2))) === 236) insectAttackTemplate = Buffer.from(frame.body); } catch { /* ignore */ }
        attackTemplateAt = Date.now();
        autoCapture.lastError = null;
        dlog('capture', `learned capture template (${parsed.length} fields)`);
      } else {
        dlog('capture', 'ignored cmd 125 template without posInList/playGUID');
      }
      return;
    }
    if (cmd === 34 && direction === 's2c') {
      // ProtoFreqLimitNotify: retcode + rejected cmdId. The attack was not
      // processed, so back off the governor and leave the target retryable.
      const root = parseDeep(frame.body);
      const ret = numOf(pfield(root, 1));
      const related = numOf(pfield(root, 2));
      const now34 = Date.now();
      if (related === 125) {
        // A burst caused by our tool-job swings should back off the job, not
        // raise the creature-capture governor floor.
        if (Date.now() - toolJob.lastSwingAt < 1500 && autoCapture.pendings.size === 0) {
          toolJob.nextAt = Math.max(toolJob.nextAt, now34 + 1500);
          if (toolJob.phase === 'wait' && toolJob.swing && (toolJob.swing.ack === null || toolJob.swing.ack === undefined)) {
            toolJob.swing = null;
            toolJob.phase = 'swing';
          }
          dlog('gather', 'tool job hit cmd-34 rate limit; backing off 1.5s');
          return;
        }
        const pend = autoCapture.pending;
        const prevLimitAt = autoCapture.lastLimitAt || 0;
        const newEpisode = now34 - prevLimitAt > 1500;
        const factor = prevLimitAt > 0 ? 1.35 : 2;
        autoCapture.lastLimitAt = now34;
        autoCapture.rateLimited += 1;
        autoCapture.successStreak = 0;
        autoCapture.cleanSinceBackoff = 0;
        if (newEpisode) {
          // A burst produces one cmd-34 per rejected frame: back off ONCE per
          // episode, not once per notification. The first limit doubles the
          // gap; later episodes grow it by 1.35x. A rejected gap also raises
          // the remembered floor, so recovery settles just above the known
          // server ceiling instead of repeatedly walking into it.
          if (prevLimitAt > 0) {
            autoCapture.governorFloorMs = Math.min(autoCapture.maxGapMs,
              Math.max(autoCapture.governorFloorMs || autoCapture.minGapMs, Math.round(autoCapture.governorMs * 1.03)));
          }
          autoCapture.capturesSinceLimit = 0;
          autoCapture.depth = Math.max(1, autoCapture.depth - 1);
          autoCapture.governorMs = Math.min(autoCapture.maxGapMs, Math.max(autoCapture.governorFloorMs, 90, Math.round(autoCapture.governorMs * factor)));
          autoCapture.paceMs = autoCapture.governorMs;
        }
        autoCapture.nextAt = Math.max(autoCapture.nextAt, now34 + autoCapture.governorMs);
        // Every in-flight attack belongs to the rejected burst.
        const affected = newEpisode ? [...autoCapture.pendings.values()] : (pend ? [pend] : []);
        for (const p of affected) {
          clearCapturePending(p.guid);
          autoCapture.failed += 1;
          attempted.set(String(p.guid), now34); // normal retry cooldown, not instant re-attack
          pushCaptureLog({ ok: false, status: 'rejected', name: p.name || ('#' + p.guid), guid: p.guid, configId: p.configId, rpcId: p.rpcId, detail: `rate-limited retcode ${ret} (cmd ${related}); backoff ${autoCapture.governorMs}ms` });
        }
        if (affected.length || autoCapture.lastError !== `rate-limited (retcode ${ret})`) {
          autoCapture.lastError = `rate-limited (retcode ${ret}); governor now ${autoCapture.governorMs}ms, depth ${autoCapture.depth}`;
          dlog('capture', `rate-limited retcode ${ret} (cmd ${related}); governor=${autoCapture.governorMs}ms depth=${autoCapture.depth} episode=${newEpisode}`, { retcode: ret, cmdId: related, affected: affected.length, rpcId: pend && pend.rpcId });
          if (affected.length) pushEvent('capture', `rate-limited; slowing to ${autoCapture.governorMs}ms`);
        }
      } else if (autoGather.pending && Number(related) === autoGather.pending.cmd) {
        const pg = autoGather.pending;
        autoGather.paceMs = Math.min(1500, Math.max(250, Math.round((autoGather.paceMs || 0) * 2) || 250));
        autoGather.nextAt = Math.max(autoGather.nextAt, now34 + autoGather.paceMs);
        failGatherPending(`rate-limited (retcode ${ret}, cmd ${related}); pacing +${autoGather.paceMs}ms`, pg);
      } else if (autoWater.pending && Number(related) === 1619) {
        const pw = autoWater.pending;
        autoWater.failed += 1;
        autoWater.pending = null;
        autoWater.nextAt = now34 + Math.max(500, autoWater.intervalMs * 2);
        autoWater.lastError = `watering rate-limited (retcode ${ret})`;
        pushGatherLog({ ok: false, status: 'water-failed', name: `${pw.guids.length} flowers`, guid: '', detail: autoWater.lastError });
      } else if (autoSell.pending && Number(related) === 178) {
        const ps = autoSell.pending;
        autoSell.pending = null;
        autoSell.failedItems += 1;
        autoSell.consecutiveFailures += 1;
        autoSell.delayMs = Math.min(1000, Math.max(250, Math.round((autoSell.delayMs || 100) * 2)));
        const nm = autoSell.current ? autoSell.current.name : sellItemName(ps.configId);
        autoSell.lastError = `sell rate-limited (retcode ${ret}, cmd ${related})`;
        autoSell.last = { ok: false, guid: ps.guid, configId: ps.configId, name: nm, count: ps.count, retcode: ret, detail: autoSell.lastError, at: now34 };
        autoSell.current = null;
        stateDirty = true;
        dlog('sell', `sell rate-limited retcode ${ret} (${nm}); pacing ${autoSell.delayMs}ms`, { retcode: ret, cmdId: related, guid: ps.guid }, 'warn');
        pushEvent('sell', `sell rate-limited; pacing ${autoSell.delayMs}ms`);
        if (autoSell.consecutiveFailures >= 3) finishAutoSell(false, `stopped after ${autoSell.consecutiveFailures} failures: ${autoSell.lastError}`);
        else autoSell.nextAt = now34 + autoSell.delayMs;
      }
      return;
    }
    if (cmd === 364 && direction === 's2c') {
      // DailyObtainItemNotify: f1 itemConfigId. Real capture rewards arrive
      // here with the captured creature's config; only this (or the matching
      // bag add in 1631) confirms a capture.
      const root = parseDeep(frame.body);
      const cfg = numOf(pfield(root, 1));
      if (cfg === null) return;
      const starLevel = numOf(pfield(root, 4));
      const colorVariantId = numOf(pfield(root, 6));
      const rewardMeta = {
        starLevel,
        colorVariantId,
        shiny: colorVariantId !== null && colorVariantId !== 0,
      };
      const pend = [...autoCapture.pendings.values()].find((p) => p.configId === cfg);
      const acked = pend ? null : takeCaptureAck(cfg);
      if (pend || acked) {
        checkCaptureConfirmed(cfg, pend || acked, rewardMeta);
        try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
        try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      }
      return;
    }
    if (cmd === 124 && direction === 's2c') {
      // MapPlayAttackRsp: f1 retcode, f4 objGUID (the attacked creature).
      // retcode 0 = accepted. With pipelining, match the specific guid; an
      // omitted guid falls back to the oldest in-flight request.
      const root124 = parseDeep(frame.body);
      const ret124raw = numOf(pfield(root124, 1));
      const ret124 = (ret124raw === null || ret124raw === undefined) ? 0 : ret124raw;
      const objGuid124 = varintBigOf(pfield(root124, 4));
      const head124 = decodeHead(frame.head);
      const rpcId124 = head124 && typeof head124.rpcId === 'number' ? head124.rpcId : null;
      if (toolJobOnAck(ret124, objGuid124, rpcId124)) return;
      let pend124 = null;
      if (objGuid124 !== null) pend124 = autoCapture.pendings.get(String(objGuid124)) || null;
      if (!pend124 && autoCapture.pendings.size) pend124 = autoCapture.pendings.values().next().value;
      if (pend124) {
        if (ret124 === 0) {
          if (!pend124.ackedAt) {
            pend124.ackedAt = Date.now();
            pushCaptureAck(pend124);
            clearCapturePending(pend124.guid);
            dlog('capture', `attack accepted (124 ret 0) for ${pend124.name || pend124.guid}`, { guid: pend124.guid, rpcId: pend124.rpcId, governorMs: autoCapture.governorMs, depth: autoCapture.depth });
          }
        } else {
          clearCapturePending(pend124.guid);
          autoCapture.failed += 1;
          autoCapture.successStreak = 0;
          attempted.set(String(pend124.guid), Date.now());
          if (ret124 === 145) {
            // 145 = stamina is 0 (verified live by yoko008/petit-pro). Stop
            // Auto capture instead of hammering the server with empty attempts;
            // marking stamina 0 also lets Auto eat take over if enabled.
            if (semantic.staminaPoints === null || semantic.staminaPoints > 0) {
              semantic.staminaPoints = 0;
              semantic.staminaSource = 'packet';
            }
            autoCapture.enabled = false;
            autoCapture.nextAt = 0;
            autoCapture.lastError = 'stamina is 0 (retcode 145) - Auto capture disabled';
            dlog('capture', `attack rejected (124 ret 145, stamina is 0) for ${pend124.name || pend124.guid}; Auto capture disabled`, { retcode: 145, guid: pend124.guid, rpcId: pend124.rpcId });
            pushEvent('capture', `stamina is 0 (ret 145) - Auto capture disabled`);
            pushCaptureLog({ ok: false, status: 'stamina-empty', name: pend124.name || ('#' + pend124.guid), guid: pend124.guid, configId: pend124.configId, rpcId: pend124.rpcId, detail: 'attack rejected retcode 145 (stamina is 0) - Auto capture disabled' });
          } else {
            if (ret124 === 43) {
              autoCapture.governorMs = Math.min(autoCapture.maxGapMs, Math.max(240, Math.round(autoCapture.governorMs * 1.8)));
              autoCapture.paceMs = autoCapture.governorMs;
            }
            dlog('capture', `attack rejected (124 ret ${ret124}) for ${pend124.name || pend124.guid}`, { retcode: ret124, guid: pend124.guid, rpcId: pend124.rpcId });
            pushEvent('capture', `attack rejected (ret ${ret124}) for ${pend124.name || pend124.guid}`);
            pushCaptureLog({ ok: false, status: 'rejected', name: pend124.name || ('#' + pend124.guid), guid: pend124.guid, configId: pend124.configId, rpcId: pend124.rpcId, detail: `attack rejected retcode ${ret124}` });
          }
        }
      }
      if (starEventOnCatchAck(ret124, objGuid124)) return;
      try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
      try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      return;
    }
    if (cmd === 909 && direction === 's2c') {
      // SceneEntityDropNotify: f1 = dropSource { guid, configId, pos, rot },
      // f4 = dropEntityList (same EntityData layout as 5018: guid, type=101,
      // configId, pos). New floor drops become pickup targets; a dropSource
      // matching the pending chop target means the node broke.
      try {
        const root = parseDeep(frame.body);
        let srcGuid = null;
        const src = pfield(root, 1);
        if (src && src.m) srcGuid = varintBigOf(pfield(src.m, 1));
        let added = 0;
        for (const de of pfields(root, 4)) {
          if (!de.m) continue;
          const node = gatherNodeFromEntityData(de.m, 'drop');
          if (node) {
            node.sourceGuid = srcGuid !== null ? srcGuid.toString() : null;
            node.fromDropNotify = true;
            trackGatherNode(node);
            added += 1;
          }
        }
        if (added > 0) {
          stateDirty = true;
          dlog('gather', `${added} floor drop(s) appeared near ${srcGuid !== null ? 'entity ' + srcGuid : 'unknown source'}`);
        }
        toolJobOnDropNotify(srcGuid);
        const pg = autoGather.pending;
        if (pg && pg.cmd === 992 && srcGuid !== null && String(srcGuid) === pg.guid) {
          finishGatherPending('chopped'); // node broke and dropped its loot
        }
      } catch { /* malformed 909 */ }
      return;
    }
    if (cmd === 944 && direction === 's2c') {
      // PickUpEntityRsp: f1 retcode (0 omitted), f2 entityGuid.
      try {
        const root = parseDeep(frame.body);
        const retRaw = numOf(pfield(root, 1));
        const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
        const guid = varintBigOf(pfield(root, 2));
        if (starEventOnPickAck(ret, guid)) return;
        if (toolJobOnPickup(ret, guid)) return;
        const pg = autoGather.pending;
        if (pg && pg.cmd === 943 && (guid === null || String(guid) === pg.guid)) {
          if (ret === 0) {
            finishGatherPending('picked');
          } else {
            gatherNodes.delete(pg.guid); // unusable drop (expired / too far)
            failGatherPending(`pickup rejected (retcode ${ret})`, pg);
          }
        }
      } catch { /* malformed 944 */ }
      return;
    }
    if (cmd === 993 && direction === 's2c') {
      // InteractEntityStartRsp: f1 retcode, f2 = echoed InteractEntityStartReq.
      try {
        const root = parseDeep(frame.body);
        const ret = numOf(pfield(root, 1));
        const reqE = pfield(root, 2);
        const guid = reqE && reqE.m ? varintBigOf(pfield(reqE.m, 1)) : null;
        const pg = autoGather.pending;
        if (pg && pg.cmd === 992 && (guid === null || String(guid) === pg.guid)) {
          if (ret === null || ret === undefined || ret === 0) {
            pg.acked = true;
            if (pg.templateKey) markGatherTemplateResult(pg.templateKey, true);
            pg.nextSwingAt = Date.now() + Math.max(120, autoGather.swingMs || 350);
            dlog('gather', `swing ${pg.swings} accepted on ${pg.name || pg.guid}`);
          } else {
            // Rejected: remember this variant as bad and let the next attempt
            // try another learned signature instead of giving up entirely.
            if (pg.templateKey) markGatherTemplateResult(pg.templateKey, false);
            autoGather.verbatim.delete(pg.guid); // a rejected exact replay is no longer trustworthy
            gatherAttempted.delete(pg.guid); // retry immediately with the next variant
            failGatherPending(`interaction rejected (retcode ${ret})`, pg);
          }
        }
      } catch { /* malformed 993 */ }
      return;
    }
    if (cmd === 3602 && direction === 's2c') {
      // HarvestPlantRsp: f1 retcode, f2 = echoed HarvestPlantReq.
      try {
        const root = parseDeep(frame.body);
        const ret = numOf(pfield(root, 1));
        const reqE = pfield(root, 2);
        const guid = reqE && reqE.m ? varintBigOf(pfield(reqE.m, 1)) : null;
        const pg = autoGather.pending;
        if (pg && pg.cmd === 3601 && (guid === null || String(guid) === pg.guid)) {
          if (ret === null || ret === undefined || ret === 0) {
            markGatherTemplateResult(pg.actionKey || 'plant:3601', true);
            finishGatherPending('harvested');
          } else {
            markGatherTemplateResult(pg.actionKey || 'plant:3601', false);
            failGatherPending(`harvest rejected (retcode ${ret})`, pg);
          }
        }
      } catch { /* malformed 3602 */ }
      return;
    }
    if (cmd === 1670 && direction === 's2c') {
      applyOwnedNotify(frame.body);
      try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
      try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      return;
    }
    if (commandSchemas.has(cmd)) {
      const schema = commandSchemas.get(cmd);
      try {
        const fieldsDeep = parseDeep(frame.body);
        schema({ frame, fields: fieldsDeep, semantic, counters, log, decoder: api });
      } catch (error) {
        counters.decodeErrors += 1;
        log(`[decoder] schema for cmd ${cmd} failed: ${error.message}`);
      }
    }
  };

  // Build a cmd 125 (MapPlayAttackReq) body for `creature`, reusing the field
  // layout of the last real request (only objGUID changes).
  const buildAttackBody = (creature) => {
    const tpl = attackTemplate;
    const parts = [];
    const extra = { f2: 192, f11: 1 };
    const have = new Set();
    if (tpl) {
      for (const e of tpl) {
        if (e.f === 3) { parts.push(pbVarint(3, creature.guid)); have.add(3); }
        else if (e.f === 1) {
          // playerGuid is per-account: use the live one, not the template bytes
          parts.push(playerGuid !== null ? pbVarint(1, playerGuid) : e.raw);
          have.add(1);
        }
        else { parts.push(e.raw); have.add(e.f); }
      }
    }
    if (!have.has(1) && playerGuid !== null) parts.push(pbVarint(1, playerGuid));
    if (!have.has(2)) parts.push(pbVarint(2, extra.f2));
    if (!have.has(3)) parts.push(pbVarint(3, creature.guid));
    if (!have.has(11)) parts.push(pbVarint(11, extra.f11));
    if (!have.has(14)) {
      const plane = creature.plane;
      if (plane) parts.push(pbMessage(14, [pbVarint(1, plane.x), pbVarint(2, plane.y), pbVarint(3, plane.dir || 1)]));
      else parts.push(pbMessage(14, [pbVarint(1, 855), pbVarint(2, 416), pbVarint(3, 1)])); // fallback mypos guess
    }
    return Buffer.concat(parts);
  };

  const sendCaptureRequest = (creature) => {
    if (!isValidCaptureTemplate(attackTemplate)) {
      const msg = 'no valid capture template (catch one creature manually)';
      if (autoCapture.lastError !== msg) {
        autoCapture.lastError = msg;
        dlog('capture', msg);
        pushEvent('capture', msg);
      }
      return false;
    }
    if (typeof onInject !== 'function') {
      autoCapture.lastError = 'no injector';
      return false;
    }
    headState.rpcId += 1;
    headState.clientSequenceId += 1;
    const rpcId = headState.rpcId;
    const head = buildHead({ rpcId, clientSequenceId: headState.clientSequenceId, sentMs: Date.now() });
    const body = buildAttackBody(creature);
    const frame = buildFrame(125, head, body);
    onInject(frame);
    autoCapture.attempts += 1;
    const pend = {
      guid: creature.guid, configId: creature.configId, name: creature.name,
      rpcId, at: Date.now(), ackedAt: 0,
    };
    autoCapture.pendings.set(String(creature.guid), pend);
    autoCapture.pending = pend;
    autoCapture.currentTarget = { guid: creature.guid, name: creature.name, configId: creature.configId };
    attempted.set(String(creature.guid), Date.now());
    dlog('inject', `capture 125 rpc=${rpcId} guid=${creature.guid} cfg=${creature.configId} name=${creature.name || '?'}`, {
      rpcId, guid: creature.guid, configId: creature.configId, dist: distanceToCreature(creature),
    });
    pushEvent('attack', `sent capture request for ${creature.name || creature.guid} (rpc ${rpcId})`);
    return true;
  };

  const distanceToCreature = (c) => {
    if (c.x === null || c.z === null) return Infinity;
    if (!playerPos || typeof playerPos.x !== 'number') return 0;
    const dx = c.x - playerPos.x;
    const dz = c.z - playerPos.z;
    return Math.hypot(dx, dz);
  };

  let lastManualCaptureAt = 0;
  const captureOnce = (guid, opts = {}) => {
    const key = String(guid);
    const creature = creatures.get(key);
    if (!creature) return { ok: false, error: 'unknown creature guid ' + key };
    const now = Date.now();
    if (sceneLoadBusy(now)) return { ok: false, error: 'scene is loading, try again in a moment' };
    if (autoCapture.pendings.has(key)) return { ok: false, error: 'capture already in flight for this creature' };
    if (!isValidCaptureTemplate(attackTemplate)) return { ok: false, error: 'no valid capture template (catch one creature manually first)' };
    if (!opts.force && now - lastManualCaptureAt < 500) {
      return { ok: false, error: 'capture cooldown (500ms)', retryInMs: 500 - (now - lastManualCaptureAt) };
    }
    const sent = sendCaptureRequest(creature);
    if (!sent) return { ok: false, error: autoCapture.lastError || 'could not send capture request' };
    lastManualCaptureAt = now;
    const pend = autoCapture.pending;
    return { ok: true, guid: creature.guid, name: creature.name, configId: creature.configId, rpcId: pend ? pend.rpcId : null };
  };

  const creatureRarity = (c) => {
    const info = creatureInfo(c.configId);
    return info && info.rarity ? Number(info.rarity) : null;
  };

  const autoCaptureTick = () => {
    if (!autoCapture.enabled) { ddecision('autoCapture', 'disabled'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') { ddecision('autoCapture', 'blocked by refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoCapture', 'scene loading'); return; }

    // Expire each in-flight attack independently.
    for (const pend of [...autoCapture.pendings.values()]) {
      const waitMs = pend.ackedAt ? 80 : 1200;
      if (now - (pend.ackedAt || pend.at) < waitMs) continue;
      clearCapturePending(pend.guid);
      autoCapture.failed += 1;
      const wasAcked = !!pend.ackedAt;
      let strikes = ghostStrikes.get(String(pend.guid)) || 0;
      if (!wasAcked) {
        strikes += 1;
        ghostStrikes.set(String(pend.guid), strikes);
        // An unanswered pipelined attack usually means the server processes
        // one attack at a time for this command: collapse the pipeline.
        if (autoCapture.depth > 1) autoCapture.depth -= 1;
      }
      dlog('capture', `no confirmation for ${pend.name || pend.guid} after ${now - pend.at}ms${wasAcked ? ' (attack was accepted)' : ''} (rpc ${pend.rpcId})`, { guid: pend.guid, rpcId: pend.rpcId });
      pushEvent('capture', `no confirmation for ${pend.name || pend.guid}`);
      pushCaptureLog({ ok: false, status: 'timeout', name: pend.name || ('#' + pend.guid), guid: pend.guid, configId: pend.configId, rpcId: pend.rpcId, detail: `no reward packet after ${now - pend.at}ms${wasAcked ? ' (attack accepted)' : ''}` });
      if (strikes >= 2 && creatures.delete(String(pend.guid))) {
        ghostStrikes.delete(String(pend.guid));
        attempted.delete(String(pend.guid));
        dlog('capture', `evicted ghost creature ${pend.name || pend.guid} (guid ${pend.guid}) after ${strikes} unanswered attempts`, { guid: pend.guid, configId: pend.configId });
        pushEvent('capture', `removed stale creature ${pend.name || pend.guid} - server no longer has it`);
        pushCaptureLog({ ok: false, status: 'evicted', name: pend.name || ('#' + pend.guid), guid: pend.guid, configId: pend.configId, rpcId: pend.rpcId, detail: `removed after ${strikes} unanswered attempts (server no longer has this entity)` });
      }
    }

    if (autoCapture.pendings.size >= Math.max(1, autoCapture.depth)) {
      ddecision('autoCapture', 'pipeline full', `${autoCapture.pendings.size}/${autoCapture.depth}`);
      return;
    }
    if (now < autoCapture.nextAt) { ddecision('autoCapture', 'governor cooldown', `${autoCapture.nextAt - now}ms left`); return; }
    const all = [...creatures.values()];
    const positionsReady = all.filter((c) => c.kind !== 'shell' && c.x !== null && c.z !== null
      && !autoCapture.pendings.has(String(c.guid))
      && !(autoCapture.skipOneStar && creatureRarity(c) === 1));
    const candidates = positionsReady;
    if (!candidates.length) {
      ddecision('autoCapture', 'no capturable creatures', `total=${all.length} positioned=${positionsReady.length}`);
      return;
    }
    candidates.sort((a, b) => distanceToCreature(a) - distanceToCreature(b));
    const retryMs = Math.max(5000, autoCapture.governorMs * 20);
    const pick = candidates.find((c) => now - (attempted.get(String(c.guid)) || 0) >= retryMs);
    if (!pick) { ddecision('autoCapture', 'all creatures in retry cooldown', `candidates=${candidates.length} retryMs=${retryMs}`); return; }
    if (sendCaptureRequest(pick)) {
      autoCapture.nextAt = now + autoCapture.governorMs;
      ddecision('autoCapture', 'sent capture request', `${pick.name || pick.guid} cfg=${pick.configId} dist=${Math.round(distanceToCreature(pick))} governor=${autoCapture.governorMs} depth=${autoCapture.depth}`);
    }
  };

  const autoEatTick = () => {
    if (!autoEat.enabled) { ddecision('autoEat', 'disabled'); return; }
    if (autoRefresh.phase !== 'idle') { ddecision('autoEat', 'blocked by refresh phase', autoRefresh.phase); return; }
    const now = Date.now();
    if (sceneLoadBusy(now)) { ddecision('autoEat', 'scene loading'); return; }
    if (semantic.staminaPoints === null) { ddecision('autoEat', 'waiting for stamina packet'); return; }
    if (now < (autoEat.offUntil || 0)) { ddecision('autoEat', 'circuit breaker', `paused ${Math.ceil((autoEat.offUntil - now) / 1000)}s`); return; }
    if (autoEat.pendingGuid) {
      const age = now - (autoEat.pendingSentAt || now);
      if (age < 3000) { ddecision('autoEat', 'waiting stamina confirm', `${age}ms`); return; }
      const failedGuid = String(autoEat.pendingGuid);
      autoEat.pendingUntil = 0; autoEat.pendingGuid = null; autoEat.preparedGuid = null;
      badFoodUntil.set(failedGuid, now + 20000);
      autoEat.failCount = (autoEat.failCount || 0) + 1;
      if (autoEat.failCount >= 2) {
        autoEat.failCount = 0;
        autoEat.offUntil = now + 60000;
        autoEat.lastError = 'auto eat paused for 60s after 2 unconfirmed eats';
        pushEvent('eat', autoEat.lastError);
        ddecision('autoEat', 'circuit breaker', '2 unconfirmed eats');
      } else {
        autoEat.lastError = 'eat did not raise stamina (+3 within 3s); trying another food';
        autoEat.nextAt = now + 1000;
        ddecision('autoEat', 'unconfirmed eat', failedGuid);
      }
      return;
    }
    const threshold = Number.isFinite(Number(autoEat.threshold)) ? Math.max(0, Math.min(50, Number(autoEat.threshold))) : 5;
    if (semantic.staminaPoints > threshold) { ddecision('autoEat', 'stamina ok', `${semantic.staminaPoints}/${semantic.staminaLimit ?? '?'} (eat at <=${threshold})`); return; }
    if (!autoEat.preparedGuid && (now < autoEat.nextAt || now - (autoEat.lastSentAt || 0) < 2000)) { ddecision('autoEat', 'cooldown', `${Math.max(autoEat.nextAt - now, 2000 - (now - (autoEat.lastSentAt || 0)))}ms left`); return; }
    if (eatCmd === null || !eatTemplate) {
      if (autoEat.lastError !== 'no PlayEateReq seen yet (eat a food item once)') {
        autoEat.lastError = 'no PlayEateReq seen yet (eat a food item once)';
        dlog('eat', 'no eat template learned yet');
        pushEvent('eat', 'no food packet yet - eat one food item in game once');
      }
      ddecision('autoEat', 'no eat packet template');
      return;
    }
    if (typeof onInject !== 'function') { autoEat.lastError = 'no injector'; return; }
    if (autoEat.preparedGuid) {
      if (autoEat.useTemplateNext) {
        const waited = now - autoEat.preparedAt;
        const acked = autoEat.quickbarAckAt >= autoEat.preparedAt;
        if (!acked && waited < 600) return;
        if (!acked && autoEat.quickbarRetries < 2) {
          autoEat.quickbarRetries += 1;
          const guid = autoEat.preparedGuid;
          injectCommand(3932, buildQuickBarSetBody(guid));
          autoEat.preparedAt = now; autoEat.nextAt = now + 400;
          return;
        }
      }
      const guid = autoEat.preparedGuid;
      const body = autoEat.useTemplateNext
        ? buildEatBodyForGuid(guid)
        : Buffer.concat([pbVarint(1, BigInt(guid)), pbVarint(2, 1), pbVarint(3, 2)]);
      autoEat.useTemplateNext = false;
      autoEat.food = { ...(autoEat.food || {}), guid };
      headState.rpcId += 1; headState.clientSequenceId += 1;
      const head = buildHead({ rpcId: headState.rpcId, clientSequenceId: headState.clientSequenceId, sentMs: now });
      const frame = buildFrame(eatCmd, head, body);
      onInject(frame);
      autoEat.attempts += 1;
      autoEat.nextAt = now + 2000;
      autoEat.lastSentAt = now;
      autoEat.pendingUntil = now + 10000;
      autoEat.pendingCur = semantic.staminaPoints ?? 0;
      autoEat.pendingSentAt = now;
      autoEat.pendingGuid = guid;
      autoEat.preparedGuid = null;
      autoEat.quickbarRetries = 0;
      autoEat.lastError = null;
      dlog('eat', `sent direct eat cmd=${eatCmd} guid=${guid} rpc=${headState.rpcId}`);
      pushEvent('eat', `sent eat request (cmd ${eatCmd}, guid ${guid})`);
      return;
    }
    const pick = pickFoodCandidate(now);
    if (!pick) {
      const msg = 'no food item in bag/quickbar slots 0-2 (eat/cook once to resync)';
      if (autoEat.lastError !== msg) { autoEat.lastError = msg; pushEvent('eat', msg); }
      autoEat.nextAt = now + 2000;
      ddecision('autoEat', 'no food candidate', `bag=${itemBag.size} quick=${quickFoodSlots.size}`);
      return;
    }
    if (autoEat.useTemplateNext) {
      const slot0 = quickFoodSlots.get(0);
      if (slot0 && slot0.guid === pick.guid) {
        autoEat.preparedGuid = pick.guid; autoEat.preparedAt = now; autoEat.quickbarAckAt = now; autoEat.quickbarRetries = 0; autoEat.nextAt = 0;
        return;
      }
      injectCommand(3932, buildQuickBarSetBody(pick.guid));
      autoEat.food = { ...(autoEat.food || {}), guid: pick.guid };
      autoEat.preparedGuid = pick.guid; autoEat.preparedAt = now; autoEat.quickbarAckAt = 0; autoEat.quickbarRetries = 0; autoEat.nextAt = now + 500;
      return;
    }
    autoEat.food = { ...(autoEat.food || {}), guid: pick.guid };
    autoEat.preparedGuid = pick.guid;
    autoEat.preparedAt = now;
    autoEat.quickbarAckAt = now;
    autoEat.quickbarRetries = 0;
    autoEat.nextAt = 0;
  };

  const cookFoodInBag = (cfg) => {
    if (cfg === null || cfg === undefined) return null;
    let total = 0;
    for (const it of itemBag.values()) {
      if (it && it.configId === Number(cfg) && it.count > 0) total += it.count;
    }
    return total;
  };

  const pickCookIngredients = () => {
    const allocated = new Map(); // live bag guid -> count already reserved this request
    const sourceGroups = autoCook.mode === 'batch'
      ? (autoCook.groups.length ? autoCook.groups : [autoCook.ingredients])
      : [autoCook.ingredients];
    const outGroups = [];
    for (const group of sourceGroups) {
      const outGroup = [];
      for (const ing of group) {
        const need = Math.max(1, Math.floor(Number(ing.count) || 1));
        if (ing.configId === null || ing.configId === undefined) {
          const it = itemBag.get(ing.guid);
          if (it) ing.configId = it.configId;
        }
        const cfg = ing.configId !== null && ing.configId !== undefined ? Number(ing.configId) : null;
        let remaining = need;
        if (cfg !== null) {
          while (remaining > 0) {
            const cands = [];
            for (const it of itemBag.values()) {
              if (!it || it.count <= 0 || it.configId !== cfg) continue;
              if (bagItemIsShiny(it)) continue;
              const avail = it.count - (allocated.get(it.guid) || 0);
              if (avail <= 0) continue;
              cands.push({ it, avail });
            }
            if (!cands.length) break;
            cands.sort((a, b) => {
              const ag = a.it.guid === ing.guid ? 0 : 1;
              const bg = b.it.guid === ing.guid ? 0 : 1;
              if (ag !== bg) return ag - bg;
              return (b.avail - a.avail) || ((b.it.at || 0) - (a.it.at || 0));
            });
            const pick = cands[0];
            const take = Math.min(remaining, pick.avail);
            allocated.set(pick.it.guid, (allocated.get(pick.it.guid) || 0) + take);
            outGroup.push({ guid: pick.it.guid, count: take });
            remaining -= take;
          }
        } else {
          const it = itemBag.get(ing.guid);
          if (it) {
            const avail = bagItemIsShiny(it) ? 0 : it.count - (allocated.get(it.guid) || 0);
            if (avail >= need) {
              allocated.set(it.guid, (allocated.get(it.guid) || 0) + need);
              outGroup.push({ guid: it.guid, count: need });
              remaining = 0;
            }
          } else if (!removedBagGuids.has(ing.guid)) {
            allocated.set(ing.guid, (allocated.get(ing.guid) || 0) + need);
            outGroup.push({ guid: ing.guid, count: need });
            remaining = 0;
          }
        }
        if (remaining > 0) {
          return {
            ok: false,
            error: cfg !== null
              ? `ingredient config ${cfg} x${need} not in bag`
              : `ingredient ${ing.guid} x${need} not in bag`,
          };
        }
      }
      outGroups.push(outGroup);
    }
    return { ok: true, groups: outGroups, pairs: outGroups.flat() };
  };

  const autoCookTick = () => {
    if (!autoCook.enabled) { ddecision('autoCook', 'disabled'); return; }
    const now = Date.now();
    if (autoCook.cmd === null || autoCook.recipeId === null || !autoCook.ingredients.length) {
      autoCook.lastError = autoCook.lastError || 'cook meal once manually to learn the recipe';
      const msg = 'cook one dish manually once to learn the recipe request';
      if (autoCook.lastError !== msg) {
        autoCook.lastError = msg;
        dlog('cook', msg);
        pushEvent('cook', msg);
      }
      ddecision('autoCook', 'waiting for manual cook', 'no cook request learned yet');
      return;
    }
    if (autoRefresh.phase !== 'idle') { ddecision('autoCook', 'blocked by refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoCook', 'scene loading'); return; }
    if (autoCook.pending) {
      if (now < autoCook.pendingUntil) {
        ddecision('autoCook', 'waiting for cook result', `${now - autoCook.pendingAt}ms`);
        return;
      }
      finishAutoCookAttempt(now, false, 'cook result timeout');
      return;
    }
    // Cooking requires the stove scene/entity where the manual cook happened.
    if (autoCook.sceneId !== null && semantic.sceneId !== null && semantic.sceneId !== autoCook.sceneId) {
      ddecision('autoCook', 'wrong scene', `cook learned in ${autoCook.sceneId}, current ${semantic.sceneId}`);
      return;
    }
    if (!autoCook.stovePos && autoCook.stoveGuid !== null) {
      const stoveEnt = entities.get(String(autoCook.stoveGuid));
      if (stoveEnt && typeof stoveEnt.x === 'number' && typeof stoveEnt.z === 'number') {
        autoCook.stovePos = { x: stoveEnt.x, y: stoveEnt.y, z: stoveEnt.z };
        stateDirty = true;
      }
    }
    if (autoCook.stovePos && playerPos && typeof playerPos.x === 'number' && typeof playerPos.z === 'number') {
      const dx = playerPos.x - autoCook.stovePos.x;
      const dz = playerPos.z - autoCook.stovePos.z;
      const dist = Math.sqrt(dx * dx + dz * dz);
      if (dist > 15) {
        ddecision('autoCook', 'too far from stove', `${dist.toFixed(1)}m away`);
        return;
      }
    }
    if (now < autoCook.nextAt) { ddecision('autoCook', 'cooldown', `${autoCook.nextAt - now}ms left`); return; }
    // Replenish mode: keep one portion in reserve and cook once it is low.
    // Only trust the food config learned from an actual cook result. If it is
    // not known yet, cook a batch now to learn what this recipe produces
    // instead of defaulting to auto-eat's stale/wrong food config.
    const targetCfg = autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined
      ? Number(autoCook.outputConfigId)
      : null;
    if (targetCfg !== null) {
      const foodCount = cookFoodInBag(targetCfg);
      // Keep one portion in reserve: start the next batch when only one is left.
      if (foodCount > 1) {
        ddecision('autoCook', 'waiting for food to run low', `config=${targetCfg} count=${foodCount}`);
        return;
      }
    } else {
      ddecision('autoCook', 'cooking to learn meal config', `recipe=${autoCook.recipeId}`);
    }
    if (typeof onInject !== 'function') { autoCook.lastError = 'no injector'; return; }
    const selection = pickCookIngredients();
    if (!selection.ok) {
      const msg = selection.error;
      if (autoCook.lastError !== msg) {
        autoCook.lastError = msg;
        dlog('cook', `waiting for ingredients: ${msg}`, undefined, 'warn');
        pushEvent('cook', msg);
      }
      autoCook.nextAt = now + 2000;
      ddecision('autoCook', 'missing ingredients', msg);
      return;
    }
    const parts = [];
    if (autoCook.mode === 'batch') {
      // CookFinishBatchReq: f1 stoveGuid, repeated f2 ingredientData, f3 recipeId, f4 freeMode
      parts.push(pbVarint(1, BigInt(autoCook.stoveGuid)));
      if (autoCook.wireStyle === 'direct') {
        for (const p of selection.pairs) {
          parts.push(pbMessage(2, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
        }
      } else {
        for (const group of selection.groups) {
          const groupParts = [];
          for (const p of group) {
            groupParts.push(pbMessage(1, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
          }
          if (groupParts.length) parts.push(pbMessage(2, groupParts));
        }
      }
      parts.push(pbVarint(3, autoCook.recipeId));
      if (autoCook.isFreeMode || autoCook.hadFreeModeField) {
        parts.push(pbVarint(4, autoCook.isFreeMode ? 1 : 0));
      }
    } else {
      for (const p of selection.pairs) {
        parts.push(pbMessage(1, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
      }
      if (autoCook.isFreeMode || autoCook.hadFreeModeField) {
        parts.push(pbVarint(2, autoCook.isFreeMode ? 1 : 0));
      }
      parts.push(pbVarint(3, autoCook.recipeId));
      parts.push(pbVarint(4, BigInt(autoCook.stoveGuid)));
    }
    const body = Buffer.concat(parts);
    const res = injectCommand(autoCook.cmd, body);
    if (!res) { autoCook.lastError = 'no injector'; return; }
    // Aggregate repeated stack guids (batch portions share ingredient stacks).
    const needByGuid = new Map();
    for (const p of selection.pairs) {
      needByGuid.set(p.guid, (needByGuid.get(p.guid) || 0) + p.count);
    }
    const pendingPairs = [];
    const before = {};
    for (const [guid, count] of needByGuid) {
      pendingPairs.push({ guid, count });
      const it = itemBag.get(guid);
      before[guid] = it ? it.count : 0;
    }
    autoCook.attempts += 1;
    autoCook.pendingAt = now;
    autoCook.pendingUntil = now + 6000;
    autoCook.pending = {
      recipeId: autoCook.recipeId,
      stoveGuid: autoCook.stoveGuid,
      pairs: pendingPairs,
      groups: selection.groups.map((g) => g.map((p) => ({ ...p }))),
      before,
      rpcId: res.rpcId,
    };
    autoCook.nextAt = now + autoCook.intervalMs;
    autoCook.lastError = null;
    dlog('cook', `sent cook cmd=${autoCook.cmd} rpc=${res.rpcId} recipe=${autoCook.recipeId} stove=${autoCook.stoveGuid} groups=${selection.groups.length} pairs=${selection.pairs.map((p) => p.guid + 'x' + p.count).join(',')}`, {
      cmdId: autoCook.cmd, rpcId: res.rpcId, recipeId: autoCook.recipeId, groups: selection.groups, pairs: selection.pairs,
    });
    pushEvent('cook', `sent cook request recipe ${autoCook.recipeId} (${selection.groups.length} portions)`);
    ddecision('autoCook', 'sent cook request', `recipe=${autoCook.recipeId} groups=${selection.groups.length} pairs=${selection.pairs.length}`);
  };

  const injectCommand = (cmdId, body) => {
    if (typeof onInject !== 'function') return null;
    headState.rpcId += 1;
    headState.clientSequenceId += 1;
    const rpcId = headState.rpcId;
    const head = buildHead({
      rpcId,
      clientSequenceId: headState.clientSequenceId,
      sentMs: Date.now(),
    });
    const frame = buildFrame(Number(cmdId), head, body);
    dlog('inject', `cmd=${cmdId} rpc=${rpcId} len=${frame.length}${body && body.length ? ' body=' + Buffer.from(body).subarray(0, 24).toString('hex') : ''}`, {
      cmdId: Number(cmdId), rpcId, bytes: frame.length,
    });
    onInject(frame);
    return { cmdId: Number(cmdId), rpcId, bytes: frame.length };
  };

  const findCookStoveGuid = () => {
    if (cookStoves.size) {
      let best = null;
      let bestD = Infinity;
      const hasPlayer = playerPos && typeof playerPos.x === 'number' && typeof playerPos.z === 'number';
      for (const s of cookStoves.values()) {
        if (hasPlayer && typeof s.x === 'number' && typeof s.z === 'number') {
          const dx = playerPos.x - s.x;
          const dz = playerPos.z - s.z;
          const d = dx * dx + dz * dz;
          if (d < bestD) { bestD = d; best = s; }
        } else if (!best) {
          best = s;
        }
      }
      if (best) return best.guid;
    }
    if (autoCook.stoveGuid !== null && autoCook.stoveGuid !== undefined) return String(autoCook.stoveGuid);
    return null;
  };

  const selectCookIngredients = (food, quantity, recipeId) => {
    const slots = parseIngredientSlots(food.ingredients);
    let template = null;
    if (!slots.length) {
      if (autoCook.recipeId !== null && Number(autoCook.recipeId) === Number(recipeId) && autoCook.groups.length) {
        template = autoCook.groups[0].map((p) => ({
          configId: p.configId,
          count: Math.max(1, Math.floor(Number(p.count) || 1)),
        }));
      } else {
        return { ok: false, error: 'ingredient list unknown for this recipe (cook it once manually to learn it)' };
      }
    }
    const avail = new Map();
    for (const it of itemBag.values()) {
      if (it && it.count > 0) avail.set(it.guid, it.count);
    }
    const groups = [];
    for (let g = 0; g < quantity; g += 1) {
      const groupSlots = template || slots;
      const groupPairs = [];
      for (const slot of groupSlots) {
        let pick = null;
        if (template) {
          const need = Math.max(1, slot.count || 1);
          let tmplBest = null;
          let tmplScore = Infinity;
          for (const [guid, count] of avail) {
            if (count < need) continue;
            const it = itemBag.get(guid);
            if (!it || it.configId !== slot.configId) continue;
            if (bagItemIsShiny(it)) continue;
            let score = 0;
            if (typeof it.sellPrice !== 'number' || it.sellPrice <= 0) score += 50;
            if (it.uid !== undefined && it.uid !== null && playerUid !== null
                && Number(it.uid) !== Number(playerUid)) score += 100000;
            if (score < tmplScore) { tmplScore = score; tmplBest = { guid, count: need }; }
          }
          pick = tmplBest;
          if (!pick) return { ok: false, error: `missing ingredient config ${slot.configId} x${need} for portion ${g + 1}` };
        } else {
          let best = null;
          let bestScore = Infinity;
          for (const [guid, count] of avail) {
            if (count <= 0) continue;
            const it = itemBag.get(guid);
            if (!it) continue;
            if (bagItemIsShiny(it)) continue;
            const ing = ingredientInfo(it.configId);
            if (!ing || !ingredientMatchesSlot(ing, slot)) continue;
            const ig = Number(ing.grade) || 1;
            if (slot.grade && ig < slot.grade) continue;
            let score = 0;
            if (slot.grade) score += Math.abs(ig - slot.grade) * 1000;
            else score += ig * 100;
            // Prefer stacks whose sellPrice is confirmed by the server (fresh
            // bag sync); legacy cached stacks can belong to an old account.
            if (typeof it.sellPrice !== 'number' || it.sellPrice <= 0) score += 50;
            if (it.uid !== undefined && it.uid !== null && playerUid !== null
                && Number(it.uid) !== Number(playerUid)) score += 100000;
            score -= Math.min(count, 50) * 0.01;
            if (score < bestScore) { bestScore = score; best = { guid, count: 1 }; }
          }
          if (!best) return { ok: false, error: `missing ingredient ${slot.label} for portion ${g + 1}` };
          pick = best;
        }
        avail.set(pick.guid, (avail.get(pick.guid) || 0) - pick.count);
        const existing = groupPairs.find((p) => p.guid === pick.guid);
        if (existing) existing.count += pick.count;
        else groupPairs.push({ guid: pick.guid, count: pick.count });
      }
      groups.push(groupPairs);
    }
    const byGuid = new Map();
    for (const group of groups) {
      for (const p of group) byGuid.set(p.guid, (byGuid.get(p.guid) || 0) + p.count);
    }
    const pairs = [];
    for (const [guid, count] of byGuid) pairs.push({ guid, count });
    return { ok: true, groups, pairs };
  };

  const sendCookAnywhere = (opts = {}) => {
    const now = Date.now();
    const quantity = Number(opts.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      return { ok: false, error: 'quantity must be an integer between 1 and 50' };
    }
    const foodCfgRaw = opts.foodConfigId !== undefined ? opts.foodConfigId : opts.foodId;
    const foodCfg = Number(foodCfgRaw);
    if (!Number.isFinite(foodCfg)) return { ok: false, error: 'pick a food first' };
    const food = foodInfo(foodCfg);
    if (!food) return { ok: false, error: 'unknown food recipe' };
    if (cookAnywhere.pending) return { ok: false, error: 'already cooking' };
    const recipeId = (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined
      && Number(autoCook.outputConfigId) === foodCfg && autoCook.recipeId)
      ? Number(autoCook.recipeId)
      : Number(opts.recipeId || food.cookRecipeId || (foodCfg + 100000));
    if (!Number.isInteger(recipeId) || recipeId <= 0) return { ok: false, error: 'recipe id unknown' };
    const selection = selectCookIngredients(food, quantity, recipeId);
    if (!selection.ok) return { ok: false, error: selection.error };
    if (typeof onInject !== 'function') return { ok: false, error: 'no injector' };
    const stoveGuid = findCookStoveGuid();
    if (!stoveGuid) return { ok: false, error: 'no stove found; cook one dish manually once so the tool learns your stove' };
    let stoveBig = 0n;
    try { stoveBig = BigInt(stoveGuid); } catch { return { ok: false, error: 'invalid stove guid' }; }
    if (stoveBig <= 0n) return { ok: false, error: 'invalid stove guid' };
    const parts = [pbVarint(1, stoveBig)];
    if (autoCook.wireStyle === 'direct') {
      for (const p of selection.pairs) {
        parts.push(pbMessage(2, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
      }
    } else {
      for (const group of selection.groups) {
        const groupParts = group.map((p) => pbMessage(1, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
        if (groupParts.length) parts.push(pbMessage(2, groupParts));
      }
    }
    parts.push(pbVarint(3, recipeId));
    if (autoCook.isFreeMode || autoCook.hadFreeModeField) {
      parts.push(pbVarint(4, autoCook.isFreeMode ? 1 : 0));
    }
    const body = Buffer.concat(parts);
    const res = injectCommand(3935, body);
    if (!res) return { ok: false, error: 'no injector' };
    const before = {};
    for (const p of selection.pairs) {
      const it = itemBag.get(p.guid);
      before[p.guid] = it ? it.count : 0;
    }
    cookAnywhere.attempts += 1;
    cookAnywhere.pending = {
      recipeId,
      foodConfigId: foodCfg,
      quantity,
      stoveGuid,
      pairs: selection.pairs,
      groups: selection.groups,
      before,
      rpcId: res.rpcId,
      at: now,
      until: now + 8000,
    };
    cookAnywhere.lastError = null;
    dlog('cook', `cook anywhere sent cmd=3935 rpc=${res.rpcId} recipe=${recipeId} food=${foodCfg} qty=${quantity} stove=${stoveGuid} groups=${selection.groups.length}`, {
      recipeId, foodConfigId: foodCfg, quantity, stoveGuid,
      pairs: selection.pairs, groups: selection.groups,
    });
    pushEvent('cook', `cook anywhere sent ${food.name} x${quantity}`);
    stateDirty = true;
    return { ok: true, cookAnywhere: api.cookAnywhereState };
  };

  const scheduleAutoUnstuck = (reason) => {
    if (typeof onInject !== 'function') return;
    if (autoUnstuckTimer) clearTimeout(autoUnstuckTimer);
    autoUnstuck.scheduledAt = Date.now() + AUTO_UNSTUCK_DELAY_MS;
    autoUnstuck.reason = reason;
    autoUnstuckTimer = setTimeout(() => {
      autoUnstuckTimer = null;
      autoUnstuck.scheduledAt = 0;
      if (typeof onInject !== 'function') return;
      const res = injectCommand(5030, Buffer.alloc(0));
      if (!res) return;
      autoUnstuck.pending = true;
      autoUnstuck.attempts += 1;
      autoUnstuck.lastAt = Date.now();
      autoUnstuck.reason = reason;
      stateDirty = true;
      dlog('cook', `auto I'm Stuck (5030) sent after ${reason} rpc=${res.rpcId}`, { reason, rpcId: res.rpcId });
      pushEvent('cook', `auto I'm Stuck sent after ${reason}`);
      const t = setTimeout(() => {
        if (autoUnstuck.pending) {
          autoUnstuck.pending = false;
          autoUnstuck.ok = false;
          autoUnstuck.lastError = "I'm Stuck response timeout";
          stateDirty = true;
        }
      }, 4000);
      t.unref?.();
    }, AUTO_UNSTUCK_DELAY_MS);
    autoUnstuckTimer.unref?.();
    dlog('cook', `scheduled auto I'm Stuck in ${AUTO_UNSTUCK_DELAY_MS}ms after ${reason}`);
  };

  // ---- auto sell (PlaySellReq cmd 178, creatures only, batches of 99) -----
  const sellItemName = (configId) => {
    const info = creatureInfo(configId) || foodInfo(configId) || ingredientInfo(configId);
    return info && info.name ? info.name : ('#' + configId);
  };
  const sellNpcLabel = (npcId) => {
    const ent = resolveEntityCfg(npcId);
    return ent && ent.name ? ent.name : ('NPC #' + npcId);
  };
  const findSellNpcForItem = (configId) => {
    const learned = autoSell.learnedNpcConfigId;
    if (learned !== null && learned !== undefined) {
      const prices = sellNpcs.get(learned);
      if (prices && prices.has(configId)) return learned;
    }
    for (const [npcId, prices] of sellNpcs.entries()) {
      if (prices && prices.has(configId)) return npcId;
    }
    if (sellNpcs.size === 0 && learned !== null && learned !== undefined) return learned;
    return null;
  };
  const finishAutoSell = (ok, detail) => {
    autoSell.running = false;
    autoSell.pending = null;
    autoSell.current = null;
    autoSell.queue = [];
    autoSell.nextAt = 0;
    autoSell.lastAt = Date.now();
    autoSell.last = {
      ok,
      detail,
      batches: autoSell.batches,
      soldUnits: autoSell.soldUnits,
      completedItems: autoSell.completedItems,
      failedItems: autoSell.failedItems,
      skippedUnsellable: autoSell.skippedUnsellable,
      rejectedItems: autoSell.rejectedItems,
      at: autoSell.lastAt,
    };
    if (!ok) autoSell.lastError = detail;
    stateDirty = true;
    dlog('sell', `auto sell finished: ${detail}`, autoSell.last, ok ? undefined : 'warn');
    pushEvent('sell', `auto sell finished: ${detail}`);
  };
  const autoSellTick = () => {
    if (!autoSell.running) return;
    const now = Date.now();
    if (autoSell.pending) {
      if (now < autoSell.pending.until) return;
      const p = autoSell.pending;
      const cur = autoSell.current;
      autoSell.pending = null;
      autoSell.failedItems += 1;
      autoSell.consecutiveFailures += 1;
      const nm = cur ? cur.name : sellItemName(p.configId);
      autoSell.lastError = `sell response timeout (${nm})`;
      autoSell.last = { ok: false, guid: p.guid, configId: p.configId, name: nm, count: p.count, detail: autoSell.lastError, at: now };
      autoSell.current = null;
      stateDirty = true;
      dlog('sell', autoSell.lastError, { guid: p.guid, configId: p.configId, count: p.count }, 'warn');
      pushEvent('sell', autoSell.lastError);
      if (autoSell.consecutiveFailures >= 3) {
        finishAutoSell(false, `stopped after ${autoSell.consecutiveFailures} failures: ${autoSell.lastError}`);
      } else {
        autoSell.nextAt = now + autoSell.delayMs;
      }
      return;
    }
    if (now < autoSell.nextAt) return;
    if (!autoSell.current) {
      while (autoSell.queue.length) {
        const next = autoSell.queue.shift();
        const it = itemBag.get(next.guid);
        if (!it || it.count <= 0) continue;
        if (!creatureInfo(it.configId)) { autoSell.skippedUnsellable += 1; continue; }
        if (it.isTakeOn || sellUnsellableConfigs.has(Number(it.configId))) { autoSell.skippedUnsellable += 1; continue; }
        next.remaining = Math.min(next.remaining, it.count);
        if (next.remaining <= 0) continue;
        autoSell.current = next;
        break;
      }
      if (!autoSell.current) {
        const parts = [`sold ${autoSell.soldUnits} unit(s) in ${autoSell.batches} batch(es)`];
        if (autoSell.completedItems) parts.push(`from ${autoSell.completedItems} item stack(s)`);
        if (autoSell.failedItems) parts.push(`${autoSell.failedItems} failed`);
        if (autoSell.skippedUnsellable) parts.push(`${autoSell.skippedUnsellable} unsellable skipped`);
        finishAutoSell(autoSell.failedItems === 0, parts.join('; '));
        return;
      }
    }
    const cur = autoSell.current;
    const it = itemBag.get(cur.guid);
    if (!it || it.count <= 0) {
      autoSell.completedItems += 1;
      autoSell.current = null;
      autoSell.consecutiveFailures = 0;
      autoSell.nextAt = now;
      return;
    }
    if (!creatureInfo(it.configId)) {
      autoSell.skippedUnsellable += 1;
      autoSell.current = null;
      autoSell.nextAt = now;
      return;
    }
    if (it.isTakeOn || sellUnsellableConfigs.has(Number(it.configId))) {
      autoSell.skippedUnsellable += 1;
      autoSell.current = null;
      autoSell.nextAt = now;
      return;
    }
    cur.remaining = Math.min(cur.remaining, it.count);
    if (cur.remaining <= 0) {
      autoSell.completedItems += 1;
      autoSell.current = null;
      autoSell.nextAt = now;
      return;
    }
    const npcConfigId = findSellNpcForItem(cur.configId) || cur.npcConfigId;
    if (!npcConfigId) {
      autoSell.skippedUnsellable += 1;
      autoSell.current = null;
      autoSell.nextAt = now;
      return;
    }
    if (typeof onInject !== 'function') {
      finishAutoSell(false, 'no injector');
      return;
    }
    const count = Math.min(autoSell.batchSize, cur.remaining);
    let guidBig;
    try { guidBig = BigInt(cur.guid); } catch { guidBig = null; }
    if (guidBig === null || guidBig <= 0n) {
      autoSell.failedItems += 1;
      autoSell.current = null;
      autoSell.nextAt = now + autoSell.delayMs;
      return;
    }
    const body = Buffer.concat([
      pbMessage(1, [pbVarint(1, guidBig), pbVarint(2, count)]),
      pbVarint(2, npcConfigId),
    ]);
    const res = injectCommand(178, body);
    if (!res) { finishAutoSell(false, 'no injector'); return; }
    autoSell.attempts += 1;
    autoSell.pending = {
      guid: cur.guid,
      configId: cur.configId,
      count,
      npcConfigId,
      beforeCount: it.count,
      rpcId: res.rpcId,
      at: now,
      until: now + 5000,
    };
    cur.npcConfigId = npcConfigId;
    stateDirty = true;
    dlog('sell', `sell req cmd=178 rpc=${res.rpcId} ${cur.name} cfg=${cur.configId} guid=${cur.guid} count=${count} remain=${cur.remaining} npc=${npcConfigId}`, {
      rpcId: res.rpcId, guid: cur.guid, configId: cur.configId, count, remaining: cur.remaining, npcConfigId,
    });
  };
  const startAutoSellAll = () => {
    const now = Date.now();
    if (autoSell.running) return { ok: false, error: 'auto sell already running' };
    if (!itemBag.size) {
      autoSell.lastError = 'bag is empty (waiting for bag sync)';
      autoSell.last = { ok: false, detail: autoSell.lastError, at: now };
      stateDirty = true;
      return { ok: false, error: autoSell.lastError };
    }
    const hasSceneNpcs = sellNpcs.size > 0;
    if (!hasSceneNpcs && (autoSell.learnedNpcConfigId === null || autoSell.learnedNpcConfigId === undefined)) {
      autoSell.lastError = 'no shop NPC known yet; visit a shop/market or sell one item manually once so the tool learns the NPC';
      autoSell.last = { ok: false, detail: autoSell.lastError, at: now };
      stateDirty = true;
      dlog('sell', `auto sell blocked: ${autoSell.lastError}`, { bag: itemBag.size }, 'warn');
      pushEvent('sell', autoSell.lastError);
      return { ok: false, error: autoSell.lastError };
    }
    const items = [];
    let skippedUnsellable = 0;
    for (const it of itemBag.values()) {
      if (!it || it.count <= 0) continue;
      if (!creatureInfo(it.configId)) { skippedUnsellable += 1; continue; }
      if (it.isTakeOn || sellUnsellableConfigs.has(Number(it.configId))) { skippedUnsellable += 1; continue; }
      const npcId = findSellNpcForItem(it.configId);
      if (npcId === null) { skippedUnsellable += 1; continue; }
      if (!hasSceneNpcs && typeof it.sellPrice === 'number' && it.sellPrice <= 0) {
        skippedUnsellable += 1;
        continue;
      }
      const count = Math.floor(Number(it.count) || 0);
      if (count <= 0) continue;
      items.push({
        guid: it.guid,
        configId: it.configId,
        name: sellItemName(it.configId),
        total: count,
        remaining: count,
        sold: 0,
        npcConfigId: npcId,
        sellPrice: it.sellPrice === undefined ? null : it.sellPrice,
      });
    }
    // Try stacks with a known positive sell price first so a bad NPC/shop is
    // obvious immediately instead of burning rejections on edge-case items.
    items.sort((a, b) => ((b.sellPrice > 0 ? 1 : 0) - (a.sellPrice > 0 ? 1 : 0))
      || (a.configId - b.configId) || String(a.guid).localeCompare(String(b.guid)));
    autoSell.queue = items;
    autoSell.current = null;
    autoSell.pending = null;
    autoSell.batches = 0;
    autoSell.attempts = 0;
    autoSell.soldUnits = 0;
    autoSell.completedItems = 0;
    autoSell.failedItems = 0;
    autoSell.consecutiveFailures = 0;
    autoSell.rejectedItems = 0;
    autoSell.consecutiveRejects = 0;
    autoSell.skippedUnsellable = skippedUnsellable;
    autoSell.last = null;
    autoSell.lastAt = 0;
    autoSell.lastError = null;
    if (!items.length) {
      const why = 'no sellable items in bag';
      autoSell.lastError = why;
      autoSell.last = { ok: false, detail: why, at: now, skippedUnsellable };
      stateDirty = true;
      dlog('sell', `auto sell: ${why}`, { skippedUnsellable, bag: itemBag.size, sceneNpcs: sellNpcs.size }, 'warn');
      pushEvent('sell', why);
      return { ok: false, error: why };
    }
    autoSell.running = true;
    autoSell.nextAt = now;
    stateDirty = true;
    const totalUnits = items.reduce((sum, i) => sum + i.total, 0);
    dlog('sell', `auto sell started: ${items.length} stack(s), ${totalUnits} unit(s), batches of ${autoSell.batchSize}`, {
      items: items.map((i) => ({ configId: i.configId, count: i.total, npcConfigId: i.npcConfigId })),
      skippedUnsellable,
    });
    pushEvent('sell', `auto sell started (${items.length} stack(s), batches of ${autoSell.batchSize})`);
    autoSellTick();
    return { ok: true, autoSell: api.autoSellState };
  };
  const autoSellPeriodicTick = () => {
    if (!autoSellPeriodic.enabled) return;
    const now = Date.now();
    if (!autoSellPeriodic.nextAt) {
      autoSellPeriodic.nextAt = now + autoSellPeriodicDelay();
      stateDirty = true;
      return;
    }
    if (now < autoSellPeriodic.nextAt) return;
    // Schedule the next window first; if a sell run is already in progress
    // skip this window instead of stacking an immediate extra sell after it.
    autoSellPeriodic.nextAt = now + autoSellPeriodicDelay();
    autoSellPeriodic.lastAttemptAt = now;
    stateDirty = true;
    if (autoSell.running) {
      dlog('sell', `periodic auto sell skipped: manual/previous auto sell is still running (next in ${autoSellPeriodic.hours}h)`);
      return;
    }
    const r = startAutoSellAll();
    if (r && r.ok) {
      autoSellPeriodic.lastRunAt = now;
      autoSellPeriodic.lastError = null;
      dlog('sell', `periodic auto sell started (every ${autoSellPeriodic.hours}h)`);
    } else {
      autoSellPeriodic.lastError = (r && r.error) || 'auto sell start failed';
      dlog('sell', `periodic auto sell failed: ${autoSellPeriodic.lastError} (next in ${autoSellPeriodic.hours}h)`, {}, 'warn');
    }
  };
  const setAutoSellPeriodic = (opts = {}) => {
    const wasEnabled = autoSellPeriodic.enabled;
    let scheduleChanged = false;
    if (typeof opts.enabled === 'boolean') autoSellPeriodic.enabled = opts.enabled;
    const hoursRaw = Number(opts.hours !== undefined ? opts.hours : opts.intervalHours);
    if (Number.isFinite(hoursRaw)) {
      const nextHours = Math.max(1, Math.min(10, Math.round(hoursRaw)));
      if (nextHours !== autoSellPeriodic.hours) {
        autoSellPeriodic.hours = nextHours;
        scheduleChanged = true;
      }
    }
    if (!autoSellPeriodic.enabled) {
      autoSellPeriodic.nextAt = 0;
      autoSellPeriodic.lastError = null;
    } else if (!wasEnabled || scheduleChanged || !autoSellPeriodic.nextAt) {
      autoSellPeriodic.nextAt = Date.now() + autoSellPeriodicDelay();
      autoSellPeriodic.lastError = null;
    }
    stateDirty = true;
    dlog('sell', `periodic auto sell ${autoSellPeriodic.enabled ? `enabled (every ${autoSellPeriodic.hours}h)` : 'disabled'}`, {
      enabled: autoSellPeriodic.enabled, hours: autoSellPeriodic.hours, nextAt: autoSellPeriodic.nextAt,
    });
    return api.autoSellState;
  };
  const applySellResponse = (body) => {
    const root = parseDeep(body);
    const retRaw = numOf(pfield(root, 1));
    const ret = retRaw === null || retRaw === undefined ? 0 : retRaw;
    const pend = autoSell.pending;
    if (!pend) {
      dlog('sell', `observed sell response retcode=${ret} (no pending auto sell)`, { retcode: ret });
      return;
    }
    const now = Date.now();
    autoSell.pending = null;
    const cur = autoSell.current;
    if (ret === 0) {
      const it = itemBag.get(pend.guid);
      const before = Number(pend.beforeCount) || 0;
      const expected = Math.max(0, before - pend.count);
      if (it && (Number(it.count) || 0) > expected) {
        it.count = expected;
        if (it.count <= 0) { itemBag.delete(pend.guid); removedBagGuids.add(pend.guid); }
      }
      autoSell.batches += 1;
      autoSell.soldUnits += pend.count;
      autoSell.consecutiveFailures = 0;
      autoSell.consecutiveRejects = 0;
      autoSell.lastError = null;
      autoSell.delayMs = Math.max(100, Math.round((autoSell.delayMs || 100) * 0.85));
      if (cur) {
        cur.sold += pend.count;
        cur.remaining = Math.max(0, cur.remaining - pend.count);
        const live = itemBag.get(pend.guid);
        if (live) cur.remaining = Math.min(cur.remaining, live.count);
        else cur.remaining = 0;
        if (cur.remaining <= 0 || !live || live.count <= 0) {
          autoSell.completedItems += 1;
          autoSell.current = null;
        }
      }
      const nm = cur ? cur.name : sellItemName(pend.configId);
      autoSell.last = {
        ok: true, guid: pend.guid, configId: pend.configId, name: nm,
        count: pend.count, soldUnits: autoSell.soldUnits, batches: autoSell.batches, at: now,
      };
      stateDirty = true;
      dlog('sell', `sell accepted rpc=${pend.rpcId} ${nm} x${pend.count} (total ${autoSell.soldUnits})`, {
        rpcId: pend.rpcId, guid: pend.guid, configId: pend.configId, count: pend.count, total: autoSell.soldUnits,
      });
      autoSell.nextAt = now + autoSell.delayMs;
      autoSellTick();
    } else if (ret === 620 || ret === 601) {
      // Item-level rejection (e.g. 620 = cannot sell this item). Mark the
      // config unsellable and move on to the next stack instead of aborting
      // the whole batch. Still stop if nothing succeeds (wrong NPC/shop).
      const nm = cur ? cur.name : sellItemName(pend.configId);
      sellUnsellableConfigs.add(Number(pend.configId));
      autoSell.rejectedItems += 1;
      autoSell.skippedUnsellable += 1;
      autoSell.consecutiveRejects += 1;
      autoSell.lastError = `item rejected retcode ${ret} (${nm})`;
      autoSell.last = {
        ok: false, skipped: true, guid: pend.guid, configId: pend.configId,
        name: nm, count: pend.count, retcode: ret, detail: autoSell.lastError, at: now,
      };
      autoSell.current = null;
      stateDirty = true;
      dlog('sell', `sell skipped retcode=${ret} ${nm} cfg=${pend.configId} (unsellable)`, {
        rpcId: pend.rpcId, guid: pend.guid, configId: pend.configId, count: pend.count, retcode: ret,
      }, 'warn');
      if (autoSell.soldUnits === 0 && autoSell.consecutiveRejects >= 5) {
        finishAutoSell(false, `stopped: server rejected ${autoSell.consecutiveRejects} items with retcode ${ret} (check the sell NPC / shop)`);
      } else {
        autoSell.nextAt = now + autoSell.delayMs;
        autoSellTick();
      }
    } else {
      autoSell.failedItems += 1;
      autoSell.consecutiveFailures += 1;
      const nm = cur ? cur.name : sellItemName(pend.configId);
      autoSell.lastError = `sell rejected retcode ${ret} (${nm})`;
      autoSell.last = { ok: false, guid: pend.guid, configId: pend.configId, name: nm, count: pend.count, retcode: ret, detail: autoSell.lastError, at: now };
      autoSell.current = null;
      stateDirty = true;
      dlog('sell', `sell rejected retcode=${ret} ${nm} cfg=${pend.configId}`, {
        rpcId: pend.rpcId, guid: pend.guid, configId: pend.configId, count: pend.count, retcode: ret,
      }, 'warn');
      pushEvent('sell', `sell rejected retcode ${ret} (${nm})`);
      if (autoSell.consecutiveFailures >= 3) {
        finishAutoSell(false, `stopped after ${autoSell.consecutiveFailures} rejections: ${autoSell.lastError}`);
      } else {
        autoSell.nextAt = now + autoSell.delayMs;
        autoSellTick();
      }
    }
  };

  const pickEnterRequest = (targetScene) => {
    const targetBody = targetScene !== null && targetScene !== undefined ? refreshBodies.get(targetScene) : null;
    const targetHex = targetBody ? targetBody.toString('hex') : null;
    const valid = (id, body) => id !== targetScene && body && body.toString('hex') !== targetHex;
    let aux = auxSceneId;
    if (aux === targetScene) aux = null;
    let enter = aux !== null ? refreshBodies.get(aux) : null;
    if (aux === null || !valid(aux, enter)) {
      aux = null;
      enter = null;
      // Prefer the well-known 10030 aux scene when it has a distinct body.
      if (valid(10030, refreshBodies.get(10030))) {
        aux = 10030;
        enter = refreshBodies.get(10030);
      } else {
        for (const [id, body] of refreshBodies) {
          if (valid(id, body)) { aux = id; enter = body; break; }
        }
      }
    }
    return enter ? { aux, body: enter } : null;
  };

  const pickReturnRequest = (targetScene) => {
    if (targetScene !== null && refreshBodies.has(targetScene)) return refreshBodies.get(targetScene);
    if (refreshBodies.has(10000040)) return refreshBodies.get(10000040);
    return null;
  };

  const refreshDelayMs = () => Math.max(500, Math.min(15000, Number(autoRefresh.delayMs) || 2000));
  const pickSameSceneRequest = (scene) => {
    if (scene === null || scene === undefined) return null;
    return refreshBodies.get(scene) || null;
  };
  const startSwitchRefresh = (now, target, reason = '') => {
    if (target === null || target === undefined) return false;
    const req = pickEnterRequest(target);
    if (!req) return false;
    autoRefresh.targetScene = target;
    if (req.aux !== null && req.aux !== undefined) auxSceneId = req.aux;
    injectCommand(902, req.body);
    autoRefresh.phase = 'waiting_enter';
    autoRefresh.phaseAt = now;
    autoRefresh.attempts += 1;
    autoRefresh.emptySince = 0;
    autoRefresh.lastError = null;
    dlog('refresh', `start switch enter aux=${auxSceneId} target=${target}${reason ? ' (' + reason + ')' : ''}`, { aux: auxSceneId, target, reason });
    pushEvent('refresh', `refreshing scene ${target}: entering ${auxSceneId}${reason ? ' (' + reason + ')' : ''}`);
    return true;
  };
  // Same-scene full 5001 sync without switching scenes:
  // cmd 5026 (empty body) makes the server send a fresh SelfEnterSceneNotify
  // (5001 SceneAllData) for the current scene. Replaying cmd 902 for the
  // current scene is rejected by the server (903 retcode 582), so resync and
  // rapid 5001 use 5026 instead.
  const SAME_SCENE_SYNC_CMD = 5026;
  const SAME_SCENE_SYNC_BODY = Buffer.alloc(0);
  // Do not burn a scene refresh every few ms when the scene is empty: the
  // server keeps spawning, and hammering 5026 both starves spawns and floods
  // the stream. Wait before asking again.
  const EMPTY_SCENE_WAIT_MS = 7000;
  const startResyncRefresh = (now, target, reason = '') => {
    if (target === null || target === undefined) return false;
    if (!key || !liveInWorld) return false;
    sceneSyncPendingAt = now;
    // Start hiding scene-related s2c packets immediately: 5040/5041/5027 can
    // arrive BEFORE the fresh 5001 and would make the client show loading.
    stealthHide = true;
    stealthHideAt = now;
    injectCommand(SAME_SCENE_SYNC_CMD, SAME_SCENE_SYNC_BODY);
    autoRefresh.targetScene = target;
    autoRefresh.resyncSeq = sceneLoadSeq;
    autoRefresh.phase = 'waiting_resync';
    autoRefresh.phaseAt = now;
    autoRefresh.attempts += 1;
    autoRefresh.emptySince = 0;
    autoRefresh.lastError = null;
    dlog('refresh', `start resync scene=${target} seq=${autoRefresh.resyncSeq} cmd=${SAME_SCENE_SYNC_CMD}${reason ? ' (' + reason + ')' : ''}`, { target, reason, seq: autoRefresh.resyncSeq });
    pushEvent('refresh', `resyncing scene ${target} in place via cmd ${SAME_SCENE_SYNC_CMD}${reason ? ' (' + reason + ')' : ''}`);
    return true;
  };
  const startRefresh = (now, target, requestedMode, allowFallback = true) => {
    const mode = requestedMode === 'switch' || requestedMode === 'resync' ? requestedMode : autoRefresh.mode;
    if (mode === 'resync' && now - autoRefresh.resyncFailedAt > 60000) {
      if (startResyncRefresh(now, target)) return true;
    }
    if (!allowFallback && mode === 'resync') return false;
    return startSwitchRefresh(now, target, mode === 'resync' ? 'resync unavailable, using aux scene' : '');
  };

  const triggerRapidSync = (now) => {
    if (typeof onInject !== 'function') { rapidSync.lastError = 'no injector'; return false; }
    const scene = semantic.sceneId;
    if (scene === null || scene === undefined) {
      if (rapidSync.lastError !== 'no current scene yet') {
        rapidSync.lastError = 'no current scene yet';
        pushEvent('sync', rapidSync.lastError);
      }
      rapidSync.nextAt = now + 1000;
      return false;
    }
    if (!key) {
      if (rapidSync.lastError !== 'no XOR key yet') {
        rapidSync.lastError = 'no XOR key yet';
        pushEvent('sync', rapidSync.lastError);
      }
      rapidSync.nextAt = now + 500;
      return false;
    }
    if (!liveInWorld) {
      if (rapidSync.lastError !== 'waiting for client to enter world') {
        rapidSync.lastError = 'waiting for client to enter world';
        dlog('sync', rapidSync.lastError);
      }
      rapidSync.nextAt = now + 500;
      return false;
    }
    sceneSyncPendingAt = now;
    stealthHide = true;
    stealthHideAt = now;
    injectCommand(SAME_SCENE_SYNC_CMD, SAME_SCENE_SYNC_BODY);
    rapidSync.sent += 1;
    rapidSync.lastAt = now;
    rapidSync.waitingSeq = sceneLoadSeq;
    rapidSync.waitingAt = now;
    rapidSync.nextAt = now + Math.max(0, Number(rapidSync.intervalMs) || 0);
    rapidSync.lastError = null;
    dlog('sync', `rapid trigger scene=${scene} sent=${rapidSync.sent} waitSeq=${rapidSync.waitingSeq}`, { scene, sent: rapidSync.sent, waitSeq: rapidSync.waitingSeq });
    return true;
  };

  // Aggressive same-scene 5001 loop: wait for the 5001 handshake to finish,
  // then immediately capture every available creature before replaying 902
  // again. This is the fastest safe cadence the client handshake supports.
  const rapidSyncTick = () => {
    if (!rapidSync.enabled) { ddecision('rapidSync', 'disabled'); return; }
    if (typeof onInject !== 'function') { rapidSync.lastError = 'no injector'; ddecision('rapidSync', 'no injector'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') {
      // Rapid sync supersedes any half-finished auto-refresh cycle.
      dlog('sync', `rapid cleared stale refresh phase=${autoRefresh.phase}`);
      autoRefresh.phase = 'idle';
      autoRefresh.emptySince = 0;
      autoRefresh.targetScene = null;
    }
    if (sceneLoadBusy(now)) { ddecision('rapidSync', 'scene loading'); return; }
    if (!liveInWorld) { ddecision('rapidSync', 'waiting for client world load'); return; }
    if (!key) { ddecision('rapidSync', 'no XOR key yet'); return; }
    if (semantic.sceneId === null) { ddecision('rapidSync', 'no current scene yet'); return; }
    if (clientSceneIntentAt && now - clientSceneIntentAt < CLIENT_SCENE_INTENT_MS) {
      ddecision('rapidSync', 'client scene change pending');
      return;
    }
    if (rapidSync.waitingAt) {
      if (sceneLoadSeq > rapidSync.waitingSeq) {
        rapidSync.completed += 1;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        dlog('sync', `rapid round completed (seq=${sceneLoadSeq})`, { completed: rapidSync.completed });
      } else if (now - rapidSync.waitingAt > 3500) {
        rapidSync.failures += 1;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        rapidSync.lastError = 'no fresh 5001 within 3500ms';
        rapidSync.nextAt = now + 1000;
        clearStealth('rapid sync timeout');
        dlog('sync', rapidSync.lastError, { seq: sceneLoadSeq, sent: rapidSync.sent, failures: rapidSync.failures });
        pushEvent('sync', rapidSync.lastError);
        ddecision('rapidSync', 'waiting for 5001 timed out');
        return;
      } else {
        ddecision('rapidSync', 'waiting for fresh 5001', `waitSeq=${rapidSync.waitingSeq} curSeq=${sceneLoadSeq} age=${now - rapidSync.waitingAt}ms`);
        return;
      }
    }
    if (now < rapidSync.nextAt) { ddecision('rapidSync', 'gap wait', `${rapidSync.nextAt - now}ms left`); return; }
    if (autoCapture.enabled) {
      autoCaptureTick();
      if (autoCapture.pending) {
        ddecision('rapidSync', 'blocked by pending capture', `${autoCapture.pending.name || autoCapture.pending.guid}`);
        return;
      }
    }
    const liveCreatures = [...creatures.values()].filter((c) => c.kind !== 'shell'
      && c.x !== null && c.z !== null);
    if (liveCreatures.length === 0) {
      if (!rapidSync.emptySince) {
        rapidSync.emptySince = now;
        dlog('sync', 'scene empty - waiting before next resync', { waitMs: EMPTY_SCENE_WAIT_MS });
        ddecision('rapidSync', 'empty scene wait', `${EMPTY_SCENE_WAIT_MS}ms`);
        return;
      }
      const emptyFor = now - rapidSync.emptySince;
      if (emptyFor < EMPTY_SCENE_WAIT_MS) {
        ddecision('rapidSync', 'empty wait', `${EMPTY_SCENE_WAIT_MS - emptyFor}ms left of ${EMPTY_SCENE_WAIT_MS}ms`);
        return;
      }
      rapidSync.emptySince = 0;
    } else {
      rapidSync.emptySince = 0;
    }
    if (triggerRapidSync(now)) ddecision('rapidSync', 'sent 5026 resync', `sent=${rapidSync.sent}`);
  };

  const autoRefreshTick = () => {
    if (rapidSync.enabled) {
      if (autoRefresh.phase !== 'idle') {
        dlog('refresh', `auto refresh phase=${autoRefresh.phase} reset because rapid sync is on`);
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
        autoRefresh.targetScene = null;
      }
      ddecision('autoRefresh', 'rapid sync owns scene');
      return;
    }
    if (typeof onInject !== 'function') { ddecision('autoRefresh', 'no injector'); return; }
    const now = Date.now();
    const scene = semantic.sceneId;
    const target = lastCreatureSceneId;

    if (autoRefresh.phase === 'waiting_resync') {
      const tgt = autoRefresh.targetScene;
      if (sceneLoadSeq > autoRefresh.resyncSeq && scene === tgt) {
        if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'waiting_resync: scene loading', `seq=${sceneLoadSeq}`); return; }
        if (sceneReadyAt && now - sceneReadyAt < 400) { ddecision('autoRefresh', 'waiting_resync: settle after 5015', `${now - sceneReadyAt}ms`); return; }
        autoRefresh.phase = 'idle';
        autoRefresh.completed += 1;
        autoRefresh.lastAt = now;
        autoRefresh.nextAt = now + 900;
        autoRefresh.lastError = null;
        autoRefresh.emptySince = 0;
        dlog('refresh', `resync complete scene=${scene} seq=${sceneLoadSeq} nextIn=900ms`, { completed: autoRefresh.completed });
        pushEvent('refresh', `scene ${scene} resynced in place`);
        ddecision('autoRefresh', 'resync complete', `scene=${scene}`);
        return;
      }
      if (now - autoRefresh.phaseAt > 7000) {
        autoRefresh.failures += 1;
        autoRefresh.resyncFailedAt = now;
        autoRefresh.lastError = 'same-scene resync timed out';
        dlog('refresh', `waiting_resync timed out after ${now - autoRefresh.phaseAt}ms (seq=${autoRefresh.resyncSeq}/${sceneLoadSeq} scene=${scene}/${tgt}); fallback to switch`, {
          resyncSeq: autoRefresh.resyncSeq, sceneLoadSeq, scene, tgt,
        });
        clearStealth('resync timeout fallback');
        pushEvent('refresh', autoRefresh.lastError);
        if (!startSwitchRefresh(now, tgt, 'resync timed out, fallback')) {
          autoRefresh.phase = 'idle';
          autoRefresh.nextAt = now + 2500;
        }
      } else {
        ddecision('autoRefresh', 'waiting_resync', `seq=${autoRefresh.resyncSeq}/${sceneLoadSeq} scene=${scene}/${tgt} age=${now - autoRefresh.phaseAt}ms`);
      }
      return;
    }
    if (autoRefresh.phase === 'waiting_enter') {
      if (scene !== null && scene !== autoRefresh.targetScene) {
        autoRefresh.phase = 'settle_enter';
        autoRefresh.phaseAt = now;
        dlog('refresh', `entered aux scene ${scene}, returning to ${autoRefresh.targetScene}`);
        pushEvent('refresh', `entered scene ${scene}, returning to ${autoRefresh.targetScene}`);
      } else if (now - autoRefresh.phaseAt > 6000) {
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = now + 5000;
        autoRefresh.lastError = 'scene refresh enter timed out';
        dlog('refresh', 'waiting_enter timed out', { phaseAt: autoRefresh.phaseAt, target: autoRefresh.targetScene, scene });
        pushEvent('refresh', 'scene refresh enter timed out');
      } else {
        ddecision('autoRefresh', 'waiting_enter', `target=${autoRefresh.targetScene} scene=${scene} age=${now - autoRefresh.phaseAt}ms`);
      }
      return;
    }
    if (autoRefresh.phase === 'settle_enter') {
      if (now - autoRefresh.phaseAt < 600) { ddecision('autoRefresh', 'settle_enter', `${now - autoRefresh.phaseAt}ms/600ms`); return; }
      if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'settle_enter: scene loading'); return; }
      if (sceneReadyAt && now - sceneReadyAt < 500) { ddecision('autoRefresh', 'settle_enter: settle 5015', `${now - sceneReadyAt}ms`); return; }
      const body = pickReturnRequest(autoRefresh.targetScene);
      if (!body) {
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = now + 5000;
        autoRefresh.lastError = 'no return request for scene ' + autoRefresh.targetScene;
        dlog('refresh', autoRefresh.lastError);
        pushEvent('refresh', autoRefresh.lastError);
        return;
      }
      autoRefresh.resyncSeq = sceneLoadSeq;
      injectCommand(902, body);
      autoRefresh.phase = 'waiting_return';
      autoRefresh.phaseAt = now;
      dlog('refresh', `sent return 902 target=${autoRefresh.targetScene} seq=${autoRefresh.resyncSeq}`, { target: autoRefresh.targetScene, body: Buffer.from(body).toString('hex') });
      pushEvent('refresh', `sent return request to scene ${autoRefresh.targetScene}`);
      return;
    }
    if (autoRefresh.phase === 'waiting_return') {
      if (scene === autoRefresh.targetScene && sceneLoadSeq > autoRefresh.resyncSeq) {
        if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'waiting_return: scene loading'); return; }
        if (sceneReadyAt && now - sceneReadyAt < 400) { ddecision('autoRefresh', 'waiting_return: settle after 5015', `${now - sceneReadyAt}ms`); return; }
        autoRefresh.phase = 'idle';
        autoRefresh.completed += 1;
        autoRefresh.lastAt = now;
        autoRefresh.nextAt = now + 900;
        autoRefresh.lastError = null;
        autoRefresh.emptySince = 0;
        dlog('refresh', `switch refresh complete scene=${scene} seq=${sceneLoadSeq}`);
        pushEvent('refresh', `scene ${scene} refreshed`);
        ddecision('autoRefresh', 'switch refresh complete', `scene=${scene}`);
      } else if (now - autoRefresh.phaseAt > 6000) {
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = now + 2500;
        autoRefresh.lastError = 'scene refresh return timed out';
        dlog('refresh', 'waiting_return timed out', { phaseAt: autoRefresh.phaseAt, target: autoRefresh.targetScene, scene, seq: autoRefresh.resyncSeq, sceneLoadSeq });
        pushEvent('refresh', 'scene refresh return timed out');
      } else {
        ddecision('autoRefresh', 'waiting_return', `target=${autoRefresh.targetScene} scene=${scene} seq=${autoRefresh.resyncSeq}/${sceneLoadSeq} age=${now - autoRefresh.phaseAt}ms`);
      }
      return;
    }

    // idle: only auto-refresh while auto capture is on and every creature is gone
    if (!autoRefresh.enabled) { ddecision('autoRefresh', 'disabled'); autoRefresh.emptySince = 0; return; }
    if (!autoCapture.enabled) { ddecision('autoRefresh', 'auto capture is off'); autoRefresh.emptySince = 0; return; }
    if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'scene loading'); autoRefresh.emptySince = 0; return; }
    if (sceneReadyAt && now - sceneReadyAt < 400) { ddecision('autoRefresh', 'settle 5015', `${now - sceneReadyAt}ms`); autoRefresh.emptySince = 0; return; }
    if (autoCapture.pending || creatures.size > 0) {
      ddecision('autoRefresh', 'creatures remain / capture pending', `creatures=${creatures.size} pending=${!!autoCapture.pending}`);
      autoRefresh.emptySince = 0;
      return;
    }
    if (now < autoRefresh.nextAt) { ddecision('autoRefresh', 'nextAt cooldown', `${autoRefresh.nextAt - now}ms`); return; }
    if (scene === null || target === null) { ddecision('autoRefresh', 'scene/target unknown', `scene=${scene} target=${target}`); autoRefresh.emptySince = 0; return; }
    const delay = refreshDelayMs();

    // already in the small scene (e.g. previous return was dropped): just go back
    if (scene !== target) {
      if (scene !== auxSceneId) { ddecision('autoRefresh', 'in unknown scene', `scene=${scene} target=${target} aux=${auxSceneId}`); autoRefresh.emptySince = 0; return; }
      const body = pickReturnRequest(target);
      if (!body) { ddecision('autoRefresh', 'no return body', `target=${target}`); return; }
      if (!autoRefresh.emptySince) autoRefresh.emptySince = now;
      if (now - autoRefresh.emptySince < delay) { ddecision('autoRefresh', 'in aux scene, empty delay', `${now - autoRefresh.emptySince}ms/${delay}ms`); return; }
      autoRefresh.resyncSeq = sceneLoadSeq;
      injectCommand(902, body);
      autoRefresh.targetScene = target;
      autoRefresh.phase = 'waiting_return';
      autoRefresh.phaseAt = now;
      autoRefresh.attempts += 1;
      autoRefresh.emptySince = 0;
      dlog('refresh', `returning from aux scene ${scene} to ${target}`, { body: Buffer.from(body).toString('hex') });
      pushEvent('refresh', `returning from scene ${scene} to ${target}`);
      return;
    }

    if (!autoRefresh.emptySince) autoRefresh.emptySince = now;
    if (now - autoRefresh.emptySince < delay) { ddecision('autoRefresh', 'empty delay', `${now - autoRefresh.emptySince}ms/${delay}ms`); return; }
    const started = startRefresh(now, target, autoRefresh.mode);
    if (!started) {
      autoRefresh.lastError = 'no scene refresh request learned yet';
      dlog('refresh', autoRefresh.lastError, { mode: autoRefresh.mode, target });
    }
  };

  // CN clients protect their process memory, so the XOR table cannot be read
  // by RVA there. The server delivers the same 4096-byte session key K0 in
  // cmd 102 field 25 under the fixed bootstrap key K1. Try K1 only when the
  // current key cannot frame a message, then switch to K0 once decoded.
  const extractTrafficKey = (fields) => {
    if (!fields || !fields.length) return null;
    const tryEntry = (e) => {
      if (!e || e.w !== 2 || !e.raw || e.raw.length < 5000 || e.raw.length > 6200) return null;
      const text = e.raw.toString('ascii').replace(/\s+/g, '');
      if (!text || !/^[A-Za-z0-9+/=]+$/.test(text)) return null;
      try {
        const buf = Buffer.from(text, 'base64');
        if (buf.length === 4096) return buf;
      } catch { /* ignore */ }
      return null;
    };
    for (const e of pfields(fields, 25)) { const k = tryEntry(e); if (k) return k; }
    for (const e of fields) { if (e.f === 25) continue; const k = tryEntry(e); if (k) return k; }
    return null;
  };
  const maybeLearnTrafficKey = (direction, frame) => {
    if (direction !== 's2c' || !frame || frame.cmdId !== 102) return null;
    let fields = null;
    try { fields = parseDeep(frame.body); } catch { return null; }
    const nextKey = extractTrafficKey(fields);
    if (!nextKey) return null;
    // Manual key lock: user-imported key must not be overwritten by traffic-derived K0.
    if (manualKeyLock) return key;
    if (key && key.equals(nextKey)) { derivedK0 = true; return nextKey; }
    key = nextKey;
    keySource = 'traffic';
    derivedK0 = true;
    log('[decoder] derived session key K0 from cmd 102 field 25 (' + nextKey.length + 'B)');
    pushEvent('key', 'derived session key K0 from server key-delivery message');
    if (typeof options.onKeyDerived === 'function') { try { options.onKeyDerived(nextKey); } catch { /* ignore */ } }
    return nextKey;
  };

  function handle(direction, info) {
    if (direction === 's2c') suppressServerPacket = false;
    if (direction === 'c2s' && info.dst) {
      if (serverHost !== info.dst || serverPort !== info.dport) stateDirty = true;
      serverHost = info.dst;
      serverPort = Number.isInteger(info.dport) ? info.dport : serverPort;
    }
    const stream = streams[direction];
    const peer = streams[direction === 'c2s' ? 's2c' : 'c2s'];
    const messages = stream.feed(info.payload, peer);
    for (const rawMessage of messages) {
      let message = xorKeystream(rawMessage, key);
      let frame = findFrame(message);
      if (!frame && bootstrapKey && (!key || !key.equals(bootstrapKey))) {
        const viaBootstrap = xorKeystream(rawMessage, bootstrapKey);
        const bootFrame = findFrame(viaBootstrap);
        if (bootFrame) { message = viaBootstrap; frame = bootFrame; }
      }
      if (!frame) {
        semantic.opaqueSync += 1;
        counters.opaqueSync = semantic.opaqueSync;
        if (verbose) log(`[decoder] ${direction} opaque ${message.length}B ${message.subarray(0, 24).toString('hex')}`);
        continue;
      }
      maybeLearnTrafficKey(direction, frame);
      counters.gameFrames += 1;
      const cmd = String(frame.cmdId);
      counters.commands[cmd] = (counters.commands[cmd] || 0) + 1;
      try { observeCookPacket(direction, frame); } catch (error) {
        if (debugInfo.enabled) dlog('cook', `observe failed: ${error.message}`, undefined, 'warn');
      }
      try { trackDailyTraffic(direction, frame.cmdId, frame.body); } catch { /* daily state tracking is best-effort */ }
      const isSceneCmd = (frame.cmdId >= 5000 && frame.cmdId < 5100) || frame.cmdId === 902 || frame.cmdId === 903;
      if (debugInfo.enabled && (debugInfo.tracePackets
          || (isSceneCmd && frame.cmdId !== 5001 && frame.cmdId !== 5015 && frame.cmdId !== 5017 && frame.cmdId !== 5018))) {
        // Dedicated full-body capture for protocol research / daily-state learning:
      // skips chatty heartbeats and position ticks so the file stays compact.
      if (debugInfo.enabled && debugInfo.tracePackets) {
        try {
          const skipCap = frame.cmdId === 5 || frame.cmdId === 6 || frame.cmdId === 150 || frame.cmdId === 10327 || frame.cmdId === 10328 || frame.cmdId === 4329 || frame.cmdId === 4330;
          const capFile = path.join(HEREDIR, '..', 'packet-capture.jsonl');
          if (packetCaptureSizeBytes < 0) packetCaptureSizeBytes = fs.existsSync(capFile) ? fs.statSync(capFile).size : 0;
          if (!skipCap && packetCaptureSizeBytes < 32 * 1024 * 1024) {
            const lineText = JSON.stringify({ at: Date.now(), dir: direction, cmdId: frame.cmdId, bodyHex: frame.body.toString('hex'), head: decodeHead(frame.head) }) + '\n';
            fs.appendFileSync(capFile, lineText, 'utf8');
            packetCaptureSizeBytes += Buffer.byteLength(lineText);
          }
        } catch { /* capture is best-effort */ }
      }
      const traceFields = decodeMessage(frame.body) || [];
        const cookTraceCmd = frame.cmdId === 3935 || frame.cmdId === 3936
          || (frame.cmdId >= 3931 && frame.cmdId <= 3936)
          || frame.cmdId === 3902 || frame.cmdId === 1631 || frame.cmdId === 1619 || frame.cmdId === 1620;
        dlog('frame', `${direction} cmd=${cmd} body=${frame.bodyLen}B head=${frame.headLen}B ${summarize(traceFields, 10)}`, {
          dir: direction, cmdId: frame.cmdId, bodyLen: frame.bodyLen,
          body: frame.bodyLen <= (cookTraceCmd ? 512 : 64) ? frame.body.toString('hex') : undefined,
        });
      }
      // Note: some bodies are not plain protobuf (e.g. cmd 5001 is a "ZSTD"
      // container), so semantic extraction runs even when the cheap summary
      // parser cannot list fields.
      // Suppress scene-related server packets while a stealth resync is in
      // flight -- including empty-body ones that skip applySemantic below.
      if (direction === 's2c' && stealthHide) {
        if (Date.now() - stealthHideAt > 6000) stealthHide = false;
        else if (frame.cmdId !== 5017 && frame.cmdId !== 5018
            && ((frame.cmdId >= 5000 && frame.cmdId < 5100) || frame.cmdId === 903)) {
          suppressServerPacket = true;
        }
      }
      const fields = decodeMessage(frame.body) || [];
      // An empty body is a valid complete protobuf message (all fields at
      // their defaults, e.g. cmd 124/2406 acks), not a decode error. Only
      // count real parse failures as decodeErrors/unhandled commands.
      if (!fields.length && frame.bodyLen > 0 && !SEMANTIC_CMDS.has(frame.cmdId)) {
        counters.decodeErrors += 1;
        counters.unhandledCommands[cmd] = (counters.unhandledCommands[cmd] || 0) + 1;
        continue;
      }
      const head = decodeHead(frame.head);
      if (direction === 'c2s' && head) {
        if (typeof head.clientSequenceId === 'number' && head.clientSequenceId > headState.clientSequenceId) {
          headState.clientSequenceId = head.clientSequenceId;
        }
        if (typeof head.rpcId === 'number' && head.rpcId > headState.rpcId) headState.rpcId = head.rpcId;
      }
      const entry = {
        at: Date.now(),
        dir: direction,
        cmdId: frame.cmdId,
        cmdName: cmdName(frame.cmdId),
        headLen: frame.headLen,
        bodyLen: frame.bodyLen,
        head,
        fields,
        body: frame.body,
      };
      try { applySemantic(direction, frame); } catch (error) {
        if (verbose) log(`[decoder] semantic ${cmd} failed: ${error.message}`);
      }
      stateDirty = true;
      entry.entities = entities.size;
      entry.creatures = creatures.size;
      recentFrames.push(entry);
      if (recentFrames.length > 200) recentFrames.shift();
      if (verbose) {
        const nm = cmdName(frame.cmdId);
        log(`[decoder] ${direction} ${nm ? nm + ' ' : ''}cmd=${frame.cmdId} body=${frame.bodyLen}B head=${frame.headLen}B ${summarize(fields, 12)}`);
      }
      if (onFrame) { try { onFrame(entry); } catch { /* analysis hook errors ignored */ } }
    }
    syncStats();
  }

  function syncStats() {
    counters.kcpPackets = streams.c2s.stats.packets + streams.s2c.stats.packets;
    counters.kcpMessages = streams.c2s.stats.messages + streams.s2c.stats.messages;
    counters.kcpPending = streams.c2s.stats.pending + streams.s2c.stats.pending;
    counters.kcpResyncs = streams.c2s.stats.resyncs + streams.s2c.stats.resyncs;
    counters.kcpAckSkips = streams.c2s.stats.ackSkips + streams.s2c.stats.ackSkips;
  }

  // ---- auto gather / auto water engine ------------------------------
  // Actions are learned from the real client. 943 (pickup) and 3601 (harvest)
  // are synthesized; 992 (tool interaction) and 1619 (watering can) carry
  // signatures that must be replayed. Every manual use refreshes the learned
  // action, and rejected 992 variants are demoted so another is tried.
  const GATHER_CATEGORIES = new Set(['drop', 'shell', 'plant', 'tree', 'mineral', 'chest', 'mound']);

  const readVarintList = (fields, fieldNo) => {
    const out = [];
    for (const e of pfields(fields, fieldNo)) {
      if (e.w === 0 && e.v !== undefined) { out.push(BigInt(e.v)); continue; }
      if (e.w !== 2 || !e.raw) continue;
      let pos = 0;
      while (pos < e.raw.length) {
        const v = readVarintBig(e.raw, pos);
        if (!v) break;
        pos = v.pos;
        out.push(v.value);
      }
    }
    return out;
  };

  const learnWaterTemplate = (body) => {
    try {
      const root = parseDeep(body);
      const detail = pfield(root, 101);
      if (!detail || !detail.m) return false;
      const targets = readVarintList(detail.m, 1);
      const itemGuid = varintBigOf(pfield(root, 1));
      if (!targets.length || itemGuid === null) return false;
      const itemNum = numOf(pfield(root, 2), 1);
      const itemF3 = numOf(pfield(root, 3), 2);
      autoWater.itemGuid = itemGuid.toString();
      autoWater.itemNum = itemNum || 1;
      autoWater.itemF3 = itemF3 === null ? 2 : itemF3;
      autoWater.templateHex = body.toString('hex');
      autoWater.learnedAt = Date.now();
      autoWater.lastError = null;
      if (autoGather.learn.category === 'water') {
        autoGather.learn.done = 'water';
        autoGather.learn.category = null;
      }
      stateDirty = true;
      dlog('water', `learned watering action (item ${autoWater.itemGuid}, ${targets.length} target(s))`, { itemGuid: autoWater.itemGuid, targets: targets.map(String) });
      pushGatherLog({ ok: true, status: 'learned', name: 'watering can', guid: '', detail: `watering learned (${targets.length} target sample)` });
      return true;
    } catch { return false; }
  };

  const markGatherTemplateResult = (key, ok) => {
    if (!key) return;
    const category = key.slice(0, key.lastIndexOf(':'));
    const list = autoGather.actions.get(category);
    if (!list) return;
    const tpl = list.find((t) => t.key === key);
    if (!tpl) return;
    if (ok) tpl.wins += 1;
    else tpl.losses += 1;
    tpl.at = Date.now();
    stateDirty = true;
  };

  const learnGatherTemplate = (cmd, body) => {
    try {
      if (cmd === 1619) {
        if (pfield(parseDeep(body), 101)) learnWaterTemplate(body);
        return;
      }
      const root = parseDeep(body);
      let guids = [];
      if (cmd === 990) {
        guids = readVarintList(root, 1);
      } else {
        const g = varintBigOf(pfield(root, 1));
        if (g !== null) guids.push(g);
      }
      if (!guids.length) return;
      const g0 = guids[0].toString();
      const node = gatherNodes.get(g0);
      let category = node ? node.category : null;
      if (autoGather.learn.category && autoGather.learn.category !== 'water') category = autoGather.learn.category;
      if (!category) {
        if (cmd === 943) category = node?.category === 'shell' ? 'shell' : 'drop';
        else if (cmd === 3601) category = 'plant';
        // A 992 for an untracked entity cannot be classified; ignore it rather
        // than polluting a generic bucket that might be replayed on trees.
      }
      if (!category || !GATHER_CATEGORIES.has(category)) return;

      let sig = { slot: null, tag: null, check: null };
      if (cmd === 992) {
        const slot = numOf(pfield(root, 2));
        const tag = numOf(pfield(root, 3));
        const check = varintBigOf(pfield(root, 5));
        if (slot === null || tag === null || check === null) return;
        sig = { slot, tag, check: check.toString() };
      }
      const sigText = cmd === 992 ? `992|${sig.slot}|${sig.tag}|${sig.check}` : `${cmd}`;
      const key = category + ':' + sigText;
      const list = autoGather.actions.get(category) || [];
      const existing = list.find((t) => t.key === key);
      const hex = body.toString('hex');
      if (existing) {
        existing.bodyHex = hex;
        existing.targetGuid = g0;
        existing.at = Date.now();
        existing.wins = 0;
        existing.losses = 0;
      } else {
        list.unshift({
          key, cmd, category, sig, bodyHex: hex, targetGuid: g0,
          at: Date.now(), wins: 0, losses: 0,
        });
        while (list.length > 8) list.pop();
      }
      autoGather.actions.set(category, list);
      if (cmd === 992) autoGather.verbatim.set(g0, hex);

      const armed = autoGather.learn.category === category;
      if (armed) {
        autoGather.learn.done = category;
        autoGather.learn.category = null;
        autoGather.lastError = null;
      }
      stateDirty = true;
      dlog('gather', `learned ${cmdName(cmd) || cmd} for ${category} (guid ${g0})${armed ? ' [learn run]' : ''}`);
      pushGatherLog({ ok: true, status: 'learned', name: cmdName(cmd) || String(cmd), guid: g0, detail: `${category} action learned` });
    } catch { /* malformed gather request */ }
  };

  // Replace the first varint field `fieldNo` in a raw protobuf body. This is a
  // byte-level splice: every other field (including fixed32/64 values and big
  // u64 guids that lose precision when parsed) is preserved verbatim.
  const substituteVarintField = (bodyHex, fieldNo, valueBig) => {
    const buf = Buffer.from(bodyHex, 'hex');
    const parts = [];
    let pos = 0;
    let done = false;
    while (pos < buf.length) {
      const tag = readVarintBig(buf, pos);
      if (!tag) break;
      const field = Number(tag.value / 8n);
      const wire = Number(tag.value % 8n);
      if (!done && field === fieldNo && wire === 0) {
        const v = readVarintBig(buf, tag.pos);
        if (!v) break;
        parts.push(pbVarint(fieldNo, valueBig));
        pos = v.pos;
        done = true;
        continue;
      }
      parts.push(buf.subarray(pos, tag.pos)); // tag bytes
      if (wire === 0) {
        const v = readVarintBig(buf, tag.pos);
        if (!v) break;
        parts.push(buf.subarray(tag.pos, v.pos));
        pos = v.pos;
      } else if (wire === 5) {
        if (tag.pos + 4 > buf.length) break;
        parts.push(buf.subarray(tag.pos, tag.pos + 4));
        pos = tag.pos + 4;
      } else if (wire === 1) {
        if (tag.pos + 8 > buf.length) break;
        parts.push(buf.subarray(tag.pos, tag.pos + 8));
        pos = tag.pos + 8;
      } else if (wire === 2) {
        const l = readVarintBig(buf, tag.pos);
        if (!l) break;
        const end = l.pos + Number(l.value);
        if (end > buf.length) break;
        parts.push(buf.subarray(tag.pos, end));
        pos = end;
      } else {
        break;
      }
    }
    return Buffer.concat(parts);
  };

  const distanceToNode = (n) => {
    if (n.x === null || n.z === null) return Infinity;
    if (!playerPos || typeof playerPos.x !== 'number') return 0;
    return Math.hypot(n.x - playerPos.x, n.z - playerPos.z);
  };

  const GATHER_RETRY_MS = 6000; // per-node cooldown after one attempt

  const setGatherLearnError = (category) => {
    const hint = {
      tree: 'chop one tree manually in game (or use Learn > Chop tree)',
      mineral: 'mine one deposit manually in game (or use Learn > Mine ore)',
      chest: 'open one chest manually in game (or use Learn > Open chest)',
      plant: 'pick one flower manually in game (or use Learn > Pick flower)',
      mound: 'dig one mound manually in game',
    }[category] || `perform one ${category} gather manually in game`;
    const msg = `no ${category} action learned yet - ${hint}`;
    if (autoGather.lastError !== msg) {
      autoGather.lastError = msg;
      dlog('gather', msg);
    }
  };

  const finishGatherPending = (status) => {
    const pg = autoGather.pending;
    if (!pg) return;
    autoGather.pending = null;
    autoGather.nextAt = Date.now();
    autoGather.lastError = null;
    if (status === 'picked') autoGather.picked += 1;
    else if (status === 'chopped') autoGather.chopped += 1;
    else if (status === 'harvested') autoGather.harvested += 1;
    gatherNodes.delete(pg.guid);
    gatherAttempted.delete(pg.guid);
    stateDirty = true;
    dlog('gather', `${status} ${pg.name || pg.guid} (guid ${pg.guid})`);
    pushGatherLog({ ok: true, status, name: pg.name || ('#' + pg.guid), guid: pg.guid, detail: pg.cmd === 992 ? `${pg.swings} swing(s)` : `cmd ${pg.cmd}` });
  };

  const failGatherPending = (detail, pg = autoGather.pending) => {
    if (!pg) return;
    autoGather.pending = null;
    autoGather.failed += 1;
    autoGather.nextAt = Date.now() + 250 + (autoGather.paceMs || 0);
    dlog('gather', `${detail} on ${pg.name || pg.guid} (guid ${pg.guid})`);
    pushGatherLog({ ok: false, status: 'failed', name: pg.name || ('#' + pg.guid), guid: pg.guid, detail });
  };

  const bestGatherAction = (category) => {
    const list = autoGather.actions.get(category);
    const usable = (list || []).filter((t) => t.losses - t.wins < 3);
    usable.sort((a, b) => (b.wins - b.losses) - (a.wins - a.losses) || b.at - a.at);
    if (category === 'plant') {
      // HarvestPlantReq is synthesizable and has no checkValue, so it is the
      // default. Only switch to a 992 variant once it has actually succeeded.
      const win992 = usable.find((t) => t.cmd === 992 && t.wins > 0);
      const learned3601 = usable.find((t) => t.cmd === 3601);
      if (win992 && (!learned3601 || win992.wins >= learned3601.wins)) return win992;
      return learned3601 || { cmd: 3601, synthesized: true, key: 'plant:3601' };
    }
    const tpl = usable.find((t) => t.cmd === 992 && t.sig) || null;
    return tpl;
  };

  const gatherNodeEligible = (node, now) => {
    if (node.x === null || node.z === null) return false;
    if (now - (gatherAttempted.get(node.guid) || 0) < GATHER_RETRY_MS) return false;
    if (node.category === 'plant' && node.flower && node.flower.harvested === true) return false;
    return true;
  };

  const pickGatherNode = (categories, now) => {
    const range = Number(autoGather.rangeM) || 0;
    let best = null;
    let bestD = Infinity;
    for (const node of gatherNodes.values()) {
      if (!categories.includes(node.category)) continue;
      if (!gatherNodeEligible(node, now)) continue;
      const d = distanceToNode(node);
      if (d === Infinity) continue;
      if (range > 0 && d > range) continue;
      if (d < bestD) { best = node; bestD = d; }
    }
    return best;
  };

  const actionKeyForBody = (category, bodyHex) => {
    try {
      const root = parseDeep(Buffer.from(bodyHex, 'hex'));
      const slot = numOf(pfield(root, 2));
      const tag = numOf(pfield(root, 3));
      const check = varintBigOf(pfield(root, 5));
      if (slot === null || tag === null || check === null) return null;
      const key = `${category}:992|${slot}|${tag}|${check}`;
      const list = autoGather.actions.get(category) || [];
      return list.some((t) => t.key === key) ? key : null;
    } catch { return null; }
  };

  const sendGatherRequest = (node, cmd, swingPend = null) => {
    if (typeof onInject !== 'function') { autoGather.lastError = 'no injector'; return false; }
    let body = null;
    let templateKey = null;
    if (cmd === 992) {
      const act = bestGatherAction(node.category);
      const verbatimHex = autoGather.verbatim.get(node.guid);
      let source = null;
      if (verbatimHex) {
        source = { bodyHex: verbatimHex, key: null };
        templateKey = actionKeyForBody(node.category, verbatimHex);
      } else if (act) { source = act; templateKey = act.key; }
      if (!source) { setGatherLearnError(node.category); return false; }
      body = substituteVarintField(source.bodyHex, 1, BigInt(node.guid));
      if (playerGuid !== null) body = substituteVarintField(body.toString('hex'), 4, playerGuid);
    } else if (cmd === 943) {
      body = pbVarint(1, BigInt(node.guid));
    } else if (cmd === 3601) {
      if (semantic.sceneId === null) return false;
      body = Buffer.concat([pbVarint(1, BigInt(node.guid)), pbVarint(2, BigInt(semantic.sceneId))]);
      const act = bestGatherAction('plant');
      templateKey = act && act.key ? act.key : 'plant:3601';
    } else {
      return false;
    }
    const r = injectCommand(cmd, body);
    if (!r) return false;
    autoGather.attempts += 1;
    autoGather.lastCategory = node.category;
    gatherAttempted.set(node.guid, Date.now());
    if (swingPend) {
      swingPend.swings += 1;
      swingPend.at = Date.now();
      swingPend.acked = false;
      swingPend.nextSwingAt = 0;
      autoGather.pending = swingPend;
    } else {
      autoGather.pending = {
        cmd, guid: node.guid, category: node.category, name: node.name,
        configId: node.configId, rpcId: r.rpcId, at: Date.now(),
        swings: cmd === 992 ? 1 : 0, acked: false, nextSwingAt: 0, templateKey,
      };
      dlog('gather', `${cmd === 943 ? 'pick up' : cmd === 3601 ? 'harvest' : 'interact with'} ${node.name || node.guid} (${node.category}, guid ${node.guid})`);
    }
    autoGather.nextAt = Date.now() + (cmd === 992 ? Math.max(120, autoGather.swingMs || 280) : 180) + (autoGather.paceMs || 0);
    return true;
  };

  const autoGatherTick = () => {
    if (!autoGather.enabled) { ddecision('autoGather', 'disabled'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') { ddecision('autoGather', 'refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoGather', 'scene loading'); return; }
    const pg = autoGather.pending;
    if (pg) {
      if (pg.cmd === 992) {
        if (pg.acked) {
          if (pg.swings >= 80) { finishGatherPending(pg.category === 'plant' ? 'harvested' : 'chopped'); return; }
          if (now >= (pg.nextSwingAt || 0)) {
            const node = gatherNodes.get(pg.guid);
            if (node) sendGatherRequest(node, 992, pg);
            else finishGatherPending(pg.category === 'plant' ? 'harvested' : 'chopped');
          }
          return;
        }
        if (now - pg.at > 1400) failGatherPending('no interaction response', pg);
        return;
      }
      if (now - pg.at > 1000) failGatherPending('no response', pg);
      return;
    }
    if (now < autoGather.nextAt) return;

    // Fair priority: drops first (they expire), then flowers, trees, ores.
    // A category with no learned action falls through instead of stalling.
    const order = [];
    if (autoGather.drops) order.push(['drop']);
    if (autoGather.shells) order.push(['shell']);
    if (autoGather.plants) order.push(['plant']);
    if (autoGather.trees) order.push(['tree']);
    if (autoGather.minerals) order.push(['mineral']);
    if (autoGather.chests) order.push(['chest']);
    for (const cats of order) {
      const node = pickGatherNode(cats, now);
      if (!node) continue;
      const cmd = node.category === 'drop' || node.category === 'shell' ? 943
        : node.category === 'plant' ? (bestGatherAction('plant')?.cmd || 3601)
          : 992;
      if (sendGatherRequest(node, cmd)) {
        ddecision('autoGather', 'sent', `${node.category} ${node.name || node.guid}`);
        return;
      }
    }
    ddecision('autoGather', 'no eligible node');
  };

  const buildWaterBody = (guids) => {
    const packed = [];
    for (const g of guids) writeVarint(packed, BigInt(g));
    const param = Buffer.concat([
      pbBytes(1, Buffer.from(packed)),
      pbBytes(2, Buffer.from([0])),
    ]);
    return Buffer.concat([
      pbVarint(1, BigInt(autoWater.itemGuid)),
      pbVarint(2, autoWater.itemNum || 1),
      pbVarint(3, autoWater.itemF3 ?? 2),
      pbBytes(101, param),
    ]);
  };

  const pickWaterTargets = (now) => {
    const range = Math.max(1, Number(autoWater.rangeM) || 8);
    const batch = Math.max(1, Math.min(30, Number(autoWater.batch) || 10));
    const out = [];
    for (const n of gatherNodes.values()) {
      if (n.category !== 'plant' || !n.flower) continue;
      if (n.flower.watered !== false) continue;
      if (n.x === null || n.z === null) continue;
      const last = autoWater.wateredGuids.get(n.guid) || 0;
      if (now - last < 5000) continue;
      const d = distanceToNode(n);
      if (d === Infinity || d > range) continue;
      out.push({ node: n, d });
    }
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, batch).map((x) => x.node);
  };

  const autoWaterTick = () => {
    if (!autoWater.enabled) { ddecision('autoWater', 'disabled'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') { ddecision('autoWater', 'refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoWater', 'scene loading'); return; }
    if (semantic.sceneId === null) return;
    if (!autoWater.itemGuid || !autoWater.templateHex) {
      if (autoWater.lastError !== 'no watering learned - use Learn > Water flowers') {
        autoWater.lastError = 'no watering learned - use Learn > Water flowers';
        pushEvent('gather', autoWater.lastError);
      }
      ddecision('autoWater', 'no template');
      return;
    }
    if (autoWater.pending) {
      if (now - autoWater.pending.at > 1600) {
        autoWater.failed += 1;
        autoWater.pending = null;
        autoWater.nextAt = now + 600;
        autoWater.lastError = 'no watering response';
      }
      return;
    }
    if (now < autoWater.nextAt) { ddecision('autoWater', 'cooldown', `${autoWater.nextAt - now}ms`); return; }
    const targets = pickWaterTargets(now);
    if (!targets.length) { ddecision('autoWater', 'no unwatered flowers in range'); return; }
    if (typeof onInject !== 'function') { autoWater.lastError = 'no injector'; return; }
    const body = buildWaterBody(targets.map((n) => n.guid));
    const r = injectCommand(1619, body);
    if (!r) return;
    autoWater.attempts += 1;
    autoWater.pending = { guids: targets.map((n) => n.guid), at: now, rpcId: r.rpcId };
    autoWater.nextAt = now + Math.max(120, autoWater.intervalMs || 350);
    autoWater.lastError = null;
    dlog('water', `watering ${targets.length} flower(s) rpc=${r.rpcId}`, { guids: targets.map((n) => n.guid) });
    ddecision('autoWater', 'sent', `${targets.length} target(s)`);
  };


  const saveState = () => {
    if (!STATE_FILE) return;
    stateDirty = false;
    lastStateSave = Date.now();
    try {
      const data = {
        at: lastStateSave,
        playerUid, playerName,
        playerGuid: playerGuid !== null ? playerGuid.toString() : null,
        playerPos,
        sceneId: semantic.sceneId,
        sceneEntities,
        creatures: [...creatures.values()],
        attackTemplate: attackTemplate ? attackTemplate.map((e) => ({ f: e.f, raw: e.raw.toString('hex') })) : null,
        dailyLearnedSamples: [...dailyLearnedSamples.entries()].map(([cmd, set]) => [cmd, [...set]]),
        dailyStateCache: {
          codex: [...dailyCodexCache.entries()].map(([sub, lv]) => [sub, [...lv.entries()]]),
          express: dailyExpressCache ? { level: dailyExpressCache.level, claimed: [...dailyExpressCache.claimed] } : null,
          chefLevel: dailyChefLevelCache || 0,
        },
        toolSwingTemplates: learnedSwingTemplates,
        attackTemplateAt,
        eatCmd,
        eatTemplate: eatTemplate ? eatTemplate.toString('hex') : null,
        autoEatFood: autoEat.food,
        bagOwnerUid: playerUid,
        bagItems: [...itemBag.values()].filter((it) => it && it.count > 0).map((it) => ({
          guid: it.guid, configId: it.configId, count: it.count, at: it.at,
          uid: it.uid ?? playerUid,
          colorVariantId: it.colorVariantId || 0,
          starLevel: it.starLevel || 0,
          sellPrice: it.sellPrice === undefined ? null : it.sellPrice,
          isTakeOn: it.isTakeOn === true,
        })),
        quickFoodSlots: [...quickFoodSlots].map(([idx, slot]) => [idx, slot.guid, slot.at]),
        autoSellNpcConfigId: autoSell.learnedNpcConfigId,
        autoSellNpcsSceneId: sellNpcsSceneId,
        autoSellNpcs: [...sellNpcs].map(([id, prices]) => [id, [...prices]]),
        autoSellPeriodicEnabled: autoSellPeriodic.enabled,
        autoSellPeriodicHours: autoSellPeriodic.hours,
        autoSellPeriodicNextAt: autoSellPeriodic.nextAt,
        autoSellPeriodicLastRunAt: autoSellPeriodic.lastRunAt,
        autoSellPeriodicLastError: autoSellPeriodic.lastError,
        autoCaptureEnabled: autoCapture.enabled,
        autoCaptureIntervalMs: autoCapture.intervalMs,
        autoCaptureSkipOneStar: autoCapture.skipOneStar === true,
        autoEatEnabled: autoEat.enabled,
        autoEatThreshold: autoEat.threshold,
        autoCookEnabled: autoCook.enabled,
        autoCookIntervalMs: autoCook.intervalMs,
        autoCook: {
          cmd: autoCook.cmd,
          responseCmd: autoCook.responseCmd,
          mode: autoCook.mode,
          wireStyle: autoCook.wireStyle,
          recipeId: autoCook.recipeId,
          stoveGuid: autoCook.stoveGuid,
          sceneId: autoCook.sceneId,
          stovePos: autoCook.stovePos,
          isFreeMode: autoCook.isFreeMode,
          hadFreeModeField: autoCook.hadFreeModeField,
          groups: autoCook.groups,
          ingredients: autoCook.ingredients,
          outputConfigId: autoCook.outputConfigId,
          outputCount: autoCook.outputCount,
          templateHex: autoCook.templateHex,
          learnedAt: autoCook.learnedAt,
          learnedFrom: autoCook.learnedFrom,
        },
        autoRefreshEnabled: autoRefresh.enabled,
        autoRefreshMode: autoRefresh.mode,
        autoRefreshDelayMs: autoRefresh.delayMs,
        rapidSyncEnabled: rapidSync.enabled,
        rapidSyncIntervalMs: rapidSync.intervalMs,
        debugEnabled: debugInfo.enabled,
        debugTracePackets: debugInfo.tracePackets,
        lastCreatureSceneId,
        auxSceneId,
        refreshBodies: [...refreshBodies].map(([id, body]) => [id, body.toString('hex')]),
        fastTravel: [...fastTravel.points.values()].map((p) => ({
          pointId: p.pointId, pointGuid: p.pointGuid, label: p.label,
          sceneId: p.sceneId, count: p.count, lastAt: p.lastAt, bodyHex: p.bodyHex,
        })),
        autoGather: {
          enabled: autoGather.enabled,
          drops: autoGather.drops,
          shells: autoGather.shells,
          trees: autoGather.trees,
          plants: autoGather.plants,
          minerals: autoGather.minerals,
          chests: autoGather.chests,
          rangeM: autoGather.rangeM,
          swingMs: autoGather.swingMs,
          paceMs: autoGather.paceMs,
          picked: autoGather.picked,
          chopped: autoGather.chopped,
          harvested: autoGather.harvested,
          failed: autoGather.failed,
          attempts: autoGather.attempts,
          actions: [...autoGather.actions.entries()].map(([category, list]) => ({
            category,
            list: list.map((t) => ({
              key: t.key, cmd: t.cmd, sig: t.sig, bodyHex: t.bodyHex,
              targetGuid: t.targetGuid, at: t.at, wins: t.wins, losses: t.losses,
            })),
          })),
          verbatim: [...autoGather.verbatim.entries()],
        },
        autoWater: {
          enabled: autoWater.enabled,
          rangeM: autoWater.rangeM,
          batch: autoWater.batch,
          intervalMs: autoWater.intervalMs,
          itemGuid: autoWater.itemGuid,
          itemNum: autoWater.itemNum,
          itemF3: autoWater.itemF3,
          templateHex: autoWater.templateHex,
          learnedAt: autoWater.learnedAt,
          watered: autoWater.watered,
          failed: autoWater.failed,
        },
        autoCaptureGovernor: {
          governorMs: autoCapture.governorMs,
          depth: autoCapture.depth,
        },
        headState: { ...headState },
      };
      fs.writeFileSync(STATE_FILE, JSON.stringify(data));
    } catch { /* cache is best-effort */ }
  };

  const loadState = () => {
    if (!STATE_FILE) return;
    try {
      const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (!data || typeof data !== 'object') return;
      if (data.at && Date.now() - data.at > 12 * 60 * 60 * 1000) return;
      if (typeof data.playerUid === 'number') { playerUid = data.playerUid; counters.playerUid = data.playerUid; }
      if (typeof data.playerName === 'string') { playerName = data.playerName; counters.playerName = data.playerName; }
      if (typeof data.playerGuid === 'string' && /^\d+$/.test(data.playerGuid)) playerGuid = BigInt(data.playerGuid);
      if (data.playerPos && typeof data.playerPos.x === 'number' && typeof data.playerPos.z === 'number') playerPos = data.playerPos;
      if (Number.isFinite(data.sceneId)) { semantic.sceneId = data.sceneId; counters.sceneId = data.sceneId; }
      if (Number.isFinite(data.sceneEntities)) sceneEntities = data.sceneEntities;
      // Saved creatures are intentionally NOT restored: entity guids from a
      // previous connection session no longer exist on the server (ghost
      // targets that time out forever). The fresh 5001/5018 on reconnect
      // repopulates the live creature set. attackTemplate / eatTemplate /
      // cook knowledge / bag items are stable and safe to restore.
      if (Array.isArray(data.attackTemplate) && data.attackTemplate.length) {
        const restored = data.attackTemplate
          .filter((e) => e && Number.isFinite(e.f) && typeof e.raw === 'string')
          .map((e) => ({ f: e.f, raw: Buffer.from(e.raw, 'hex') }));
        if (isValidCaptureTemplate(restored)) {
          attackTemplate = restored;
          attackTemplateAt = Number(data.attackTemplateAt) || Date.now();
        } else {
          attackTemplate = null;
          attackTemplateAt = 0;
          log('[decoder] ignored invalid saved attack template (missing posInList/playGUID)');
        }
      }
      if (Array.isArray(data.toolSwingTemplates)) {
        for (const t of data.toolSwingTemplates) {
          if (!t || (t.kind !== 'chop' && t.kind !== 'mine') || !Number.isFinite(t.f2) || !Array.isArray(t.f14Offsets)) continue;
          const clean = learnedSwingTemplates.findIndex((x) => x.kind === t.kind && x.f2 === t.f2 && x.isShovel === !!t.isShovel);
          if (clean >= 0) learnedSwingTemplates[clean] = { ...t, isShovel: !!t.isShovel };
          else learnedSwingTemplates.push({ ...t, isShovel: !!t.isShovel });
        }
      }
      if (Array.isArray(data.dailyLearnedSamples)) {
        for (const pair of data.dailyLearnedSamples) {
          if (Array.isArray(pair) && Number.isInteger(pair[0]) && Array.isArray(pair[1])) {
            const hexes = pair[1].filter((h) => typeof h === 'string').slice(0, 4);
            if (hexes.length) dailyLearnedSamples.set(pair[0], new Set(hexes));
          }
        }
      }
      if (data.dailyStateCache && typeof data.dailyStateCache === 'object') {
        const dc = data.dailyStateCache;
        if (Array.isArray(dc.codex) && dc.codex.length) {
          dailyCodexCache.clear();
          for (const pair of dc.codex) {
            if (Array.isArray(pair) && Array.isArray(pair[1])) dailyCodexCache.set(Number(pair[0]), new Map(pair[1]));
          }
        }
        if (dc.express && Number.isFinite(Number(dc.express.level))) {
          dailyExpressCache = { level: Number(dc.express.level), claimed: new Set(Array.isArray(dc.express.claimed) ? dc.express.claimed : []), at: Date.now() };
        }
        if (Number.isFinite(Number(dc.chefLevel))) dailyChefLevelCache = Number(dc.chefLevel) || 0;
      }
      if (Number.isInteger(data.eatCmd)) eatCmd = data.eatCmd;
      if (typeof data.eatTemplate === 'string' && data.eatTemplate.length >= 2) eatTemplate = Buffer.from(data.eatTemplate, 'hex');
      if (data.autoEatFood && typeof data.autoEatFood === 'object') autoEat.food = data.autoEatFood;
      if (Array.isArray(data.bagItems)) {
        const ownerUid = Number(data.bagOwnerUid);
        const ownerMismatch = Number.isFinite(ownerUid) && ownerUid > 0 && playerUid !== null && ownerUid !== Number(playerUid);
        if (!ownerMismatch) {
          let bagRows = data.bagItems.filter((it) => it && typeof it.guid === 'string' && Number.isFinite(Number(it.configId)));
          // Legacy cache (no bagOwnerUid / per-item uid): if two accounts got
          // mixed into the saved bag, tools exist in duplicate stacks spaced
          // far apart in time. Keep only items belonging to the newest
          // account (from the newest tool stack onward).
          const legacy = !(Number.isFinite(ownerUid) && ownerUid > 0)
            && bagRows.some((it) => it.uid === undefined || it.uid === null);
          if (legacy) {
            const toolCfg = new Set([20001, 20003, 20004, 20005, 20006, 20012, 20014, 20015, 21500, 21501, 21502, 21503, 21504, 21505, 21506]);
            const toolsByCfg = new Map();
            for (const it of bagRows) {
              const cfg = Number(it.configId);
              if (!toolCfg.has(cfg)) continue;
              const at = Number(it.at) || 0;
              if (!toolsByCfg.has(cfg)) toolsByCfg.set(cfg, []);
              toolsByCfg.get(cfg).push({ guid: it.guid, at });
            }
            const newToolAts = [];
            for (const rows of toolsByCfg.values()) {
              if (rows.length < 2) continue;
              rows.sort((a, b) => b.at - a.at);
              const newest = rows[0].at;
              const oldest = rows[rows.length - 1].at;
              if (newest - oldest > 30 * 60 * 1000) newToolAts.push(newest);
            }
            if (newToolAts.length) {
              const cutoff = Math.min(...newToolAts) - 60 * 1000;
              const before = bagRows.length;
              bagRows = bagRows.filter((it) => (Number(it.at) || 0) >= cutoff);
              dlog('session', `legacy bag cache: dropped ${before - bagRows.length} stale item(s) from previous account`, {
                before, after: bagRows.length, cutoff,
              }, 'warn');
            }
          }
          for (const it of bagRows) {
            if (it.uid !== undefined && it.uid !== null && playerUid !== null && Number(it.uid) !== Number(playerUid)) continue;
            const count = Number(it.count) || 0;
            if (count > 0) {
              const sp = it.sellPrice === null || it.sellPrice === undefined ? null : Number(it.sellPrice);
              itemBag.set(it.guid, {
                guid: it.guid,
                configId: Number(it.configId),
                count,
                at: Number(it.at) || 0,
                uid: (it.uid !== undefined && it.uid !== null) ? Number(it.uid) : playerUid,
                colorVariantId: Number(it.colorVariantId) || 0,
                starLevel: Number(it.starLevel) || 0,
                sellPrice: Number.isFinite(sp) ? sp : null,
                isTakeOn: it.isTakeOn === true,
              });
            }
          }
        }
      }
      if (Number.isFinite(Number(data.autoSellNpcConfigId)) && Number(data.autoSellNpcConfigId) > 0) {
        autoSell.learnedNpcConfigId = Math.floor(Number(data.autoSellNpcConfigId));
      }
      if (typeof data.autoSellPeriodicEnabled === 'boolean') autoSellPeriodic.enabled = data.autoSellPeriodicEnabled;
      if (Number.isFinite(Number(data.autoSellPeriodicHours))) {
        autoSellPeriodic.hours = Math.max(1, Math.min(10, Math.round(Number(data.autoSellPeriodicHours))));
      }
      if (Number.isFinite(Number(data.autoSellPeriodicNextAt)) && Number(data.autoSellPeriodicNextAt) > 0) {
        autoSellPeriodic.nextAt = Number(data.autoSellPeriodicNextAt);
      }
      if (Number.isFinite(Number(data.autoSellPeriodicLastRunAt)) && Number(data.autoSellPeriodicLastRunAt) > 0) {
        autoSellPeriodic.lastRunAt = Number(data.autoSellPeriodicLastRunAt);
      }
      if (typeof data.autoSellPeriodicLastError === 'string') autoSellPeriodic.lastError = data.autoSellPeriodicLastError;
      if (autoSellPeriodic.enabled && !autoSellPeriodic.nextAt) {
        autoSellPeriodic.nextAt = Date.now() + autoSellPeriodicDelay();
      }
      if (Number.isFinite(Number(data.autoSellNpcsSceneId)) && semantic.sceneId !== null
          && Number(data.autoSellNpcsSceneId) === Number(semantic.sceneId) && Array.isArray(data.autoSellNpcs)) {
        for (const entry of data.autoSellNpcs) {
          if (!Array.isArray(entry) || entry.length < 2) continue;
          const npcId = Number(entry[0]);
          if (!Number.isFinite(npcId)) continue;
          const prices = new Map();
          for (const pair of (Array.isArray(entry[1]) ? entry[1] : [])) {
            if (!Array.isArray(pair) || pair.length < 1) continue;
            const cfg = Number(pair[0]);
            if (Number.isFinite(cfg)) prices.set(cfg, Number(pair[1]) || 0);
          }
          sellNpcs.set(npcId, prices);
          sellNpcsSceneId = semantic.sceneId;
        }
      }
      if (Array.isArray(data.quickFoodSlots)) {
        for (const slot of data.quickFoodSlots) {
          if (!Array.isArray(slot) || slot.length < 2) continue;
          const idx = Number(slot[0]);
          const guid = String(slot[1] || '');
          if (Number.isFinite(idx) && /^\d+$/.test(guid)) {
            quickFoodSlots.set(idx, { guid, at: Number(slot[2]) || 0 });
          }
        }
      }
      if (data.autoCaptureEnabled === true) autoCapture.enabled = true;
      if (data.autoCaptureSkipOneStar === true) autoCapture.skipOneStar = true;
      if (Number.isFinite(data.autoCaptureIntervalMs)) {
        const loadedInterval = Math.round(data.autoCaptureIntervalMs);
        // Migrate the old 250 ms floor to the new fastest default.
        autoCapture.intervalMs = Math.max(50, Math.min(15000, loadedInterval === 250 ? 50 : loadedInterval));
      }
      if (data.autoEatEnabled === true) autoEat.enabled = true;
      if (Number.isFinite(Number(data.autoEatThreshold))) autoEat.threshold = Math.max(0, Math.min(50, Number(data.autoEatThreshold)));
      if (data.autoCookEnabled === true) autoCook.enabled = true;
      if (Number.isFinite(Number(data.autoCookIntervalMs))) {
        autoCook.intervalMs = Math.max(200, Math.min(15000, Math.round(Number(data.autoCookIntervalMs))));
      }
      if (data.autoCook && typeof data.autoCook === 'object') {
        const c = data.autoCook;
        if (Number.isInteger(c.cmd) && c.cmd > 0 && c.cmd <= 65535) autoCook.cmd = c.cmd;
        if (Number.isInteger(c.responseCmd) && c.responseCmd > 0 && c.responseCmd <= 65535) autoCook.responseCmd = c.responseCmd;
        if (Number.isInteger(c.recipeId) && c.recipeId > 0) autoCook.recipeId = c.recipeId;
        if (typeof c.stoveGuid === 'string' && /^\d+$/.test(c.stoveGuid) && /^[1-9]/.test(c.stoveGuid)) autoCook.stoveGuid = c.stoveGuid;
        if (Number.isInteger(c.sceneId) && c.sceneId > 0) autoCook.sceneId = c.sceneId;
        if (c.stovePos && typeof c.stovePos === 'object'
            && Number.isFinite(Number(c.stovePos.x)) && Number.isFinite(Number(c.stovePos.z))) {
          autoCook.stovePos = { x: Number(c.stovePos.x), y: Number(c.stovePos.y) || 0, z: Number(c.stovePos.z) };
        }
        autoCook.isFreeMode = c.isFreeMode === true;
        autoCook.hadFreeModeField = c.hadFreeModeField === true;
        autoCook.mode = c.mode === 'single' ? 'single' : 'batch';
        autoCook.wireStyle = c.wireStyle === 'direct' ? 'direct' : (autoCook.mode === 'single' ? 'flat' : 'grouped');
        if (Number.isInteger(c.outputConfigId) && c.outputConfigId > 0) autoCook.outputConfigId = c.outputConfigId;
        if (Number.isFinite(Number(c.outputCount))) autoCook.outputCount = Math.max(0, Math.floor(Number(c.outputCount)));
        if (typeof c.templateHex === 'string' && /^[0-9a-f]+$/i.test(c.templateHex)) autoCook.templateHex = c.templateHex;
        if (Number.isFinite(Number(c.learnedAt))) autoCook.learnedAt = Number(c.learnedAt) || 0;
        if (typeof c.learnedFrom === 'string') autoCook.learnedFrom = c.learnedFrom;
        const cleanIng = (ing) => {
          if (!ing || typeof ing.guid !== 'string' || !/^\d+$/.test(ing.guid)) return null;
          const count = Math.floor(Number(ing.count));
          if (!Number.isFinite(count) || count <= 0) return null;
          const cfg = ing.configId === null || ing.configId === undefined ? null : Number(ing.configId);
          return { guid: ing.guid, count, configId: Number.isFinite(cfg) ? cfg : null };
        };
        if (Array.isArray(c.groups) && c.groups.length) {
          autoCook.groups = [];
          for (const g of c.groups) {
            if (!Array.isArray(g)) continue;
            const clean = g.map(cleanIng).filter(Boolean);
            if (clean.length) autoCook.groups.push(clean);
          }
          autoCook.ingredients = autoCook.groups.flat();
        } else if (Array.isArray(c.ingredients)) {
          autoCook.ingredients = c.ingredients.map(cleanIng).filter(Boolean);
          if (!c.mode && autoCook.ingredients.length) autoCook.mode = 'single';
          autoCook.groups = autoCook.ingredients.length ? [autoCook.ingredients] : [];
        } else {
          autoCook.ingredients = [];
          autoCook.groups = [];
        }
        if (autoCook.cmd === null || autoCook.recipeId === null
            || autoCook.stoveGuid === null || !autoCook.ingredients.length) {
          autoCook.cmd = null;
          autoCook.recipeId = null;
          autoCook.stoveGuid = null;
          autoCook.ingredients = [];
          autoCook.groups = [];
          autoCook.outputConfigId = null;
          autoCook.outputCount = 0;
        }
      }
      // Cooked meal config is authoritative for auto-eat too.
      if (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined) {
        if (!autoEat.food || Number(autoEat.food.configId) !== Number(autoCook.outputConfigId)) {
          autoEat.food = { ...(autoEat.food || {}), guid: null, configId: Number(autoCook.outputConfigId) };
        }
      }
      if (data.autoRefreshEnabled === false) autoRefresh.enabled = false;
      if (data.autoRefreshMode === 'resync' || data.autoRefreshMode === 'switch') {
        // Default to no-loading-screen same-scene resync on startup; the
        // 10030 round-trip switch mode is still selectable in the UI for the
        // current session, but a stale persisted "switch" must not cause
        // loading screens after a restart.
        autoRefresh.mode = 'resync';
      }
      if (Number.isFinite(Number(data.autoRefreshDelayMs))) {
        autoRefresh.delayMs = Math.max(500, Math.min(15000, Math.round(Number(data.autoRefreshDelayMs))));
      }
      // Same-scene 5026 resync is the fastest way to discover new creatures
      // without a loading screen/switch, so it is active whenever auto capture
      // is on. It supersedes the slower auto-refresh cycle below.
      if (data.rapidSyncEnabled === true || autoCapture.enabled) rapidSync.enabled = true;
      if (Number.isFinite(Number(data.rapidSyncIntervalMs))) {
        rapidSync.intervalMs = Math.max(0, Math.min(5000, Math.round(Number(data.rapidSyncIntervalMs))));
      }
      if (data.debugEnabled === true) debugInfo.enabled = true;
      if (data.debugTracePackets === true) debugInfo.tracePackets = true;
      if (rapidSync.enabled) {
        // Rapid sync owns the scene; don't leave a stale auto-refresh phase.
        autoRefresh.enabled = false;
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
        autoRefresh.targetScene = null;
      }
      if (Array.isArray(data.refreshBodies)) {
        for (const entry of data.refreshBodies) {
          if (!Array.isArray(entry) || entry.length < 2) continue;
          const sceneId = Number(entry[0]);
          const hex = String(entry[1] || '');
          if (Number.isFinite(sceneId) && /^[0-9a-f]+$/i.test(hex)) {
            refreshBodies.set(sceneId, Buffer.from(hex, 'hex'));
          }
        }
      }
      if (Array.isArray(data.fastTravel)) {
        for (const p of data.fastTravel) {
          if (!p || !Number.isFinite(Number(p.pointId)) || typeof p.bodyHex !== 'string') continue;
          if (!/^[0-9a-f]+$/i.test(p.bodyHex)) continue;
          const key = Number(p.pointId);
          const rec = fastTravel.points.get(key) || {
            pointId: key, pointGuid: null, label: '', sceneId: null, count: 0, lastAt: 0,
            bodyHex: p.bodyHex,
          };
          if (p.pointGuid !== undefined && p.pointGuid !== null) rec.pointGuid = String(p.pointGuid);
          if (typeof p.label === 'string') rec.label = p.label.slice(0, 40);
          if (p.sceneId !== null && p.sceneId !== undefined && Number.isFinite(Number(p.sceneId))) rec.sceneId = Number(p.sceneId);
          rec.count = Math.max(rec.count, Number(p.count) || 0);
          rec.lastAt = Math.max(rec.lastAt, Number(p.lastAt) || 0);
          rec.bodyHex = p.bodyHex;
          fastTravel.points.set(key, rec);
        }
      }
      if (data.autoGather && typeof data.autoGather === 'object') {
        const g = data.autoGather;
        if (typeof g.enabled === 'boolean') autoGather.enabled = g.enabled;
        for (const k of ['drops', 'shells', 'trees', 'plants', 'minerals', 'chests']) {
          if (typeof g[k] === 'boolean') autoGather[k] = g[k];
        }
        if (Number.isFinite(Number(g.rangeM))) autoGather.rangeM = Math.max(0, Math.min(500, Number(g.rangeM)));
        if (Number.isFinite(Number(g.swingMs))) autoGather.swingMs = Math.max(120, Math.min(2000, Number(g.swingMs)));
        if (Number.isFinite(Number(g.paceMs))) autoGather.paceMs = Math.max(0, Math.min(1500, Number(g.paceMs)));
        for (const k of ['picked', 'chopped', 'harvested', 'failed', 'attempts']) {
          if (Number.isFinite(Number(g[k]))) autoGather[k] = Number(g[k]);
        }
        const addAction = (category, t) => {
          if (!category || !Number.isFinite(Number(t.cmd)) || typeof t.bodyHex !== 'string') return;
          if (!/^[0-9a-f]+$/i.test(t.bodyHex)) return;
          const cmd = Number(t.cmd);
          let sig = t.sig && typeof t.sig === 'object' ? {
            slot: Number(t.sig.slot), tag: Number(t.sig.tag), check: String(t.sig.check),
          } : null;
          if (cmd === 992 && !sig) {
            const parsed = parseDeep(Buffer.from(t.bodyHex, 'hex'));
            const slot = numOf(pfield(parsed, 2));
            const tag = numOf(pfield(parsed, 3));
            const check = varintBigOf(pfield(parsed, 5));
            if (slot === null || tag === null || check === null) return;
            sig = { slot, tag, check: check.toString() };
          }
          const key = category + ':' + (cmd === 992 ? `992|${sig.slot}|${sig.tag}|${sig.check}` : String(cmd));
          const list = autoGather.actions.get(category) || [];
          if (!list.some((x) => x.key === key)) {
            list.push({
              key, cmd, category, sig, bodyHex: t.bodyHex,
              targetGuid: t.targetGuid != null ? String(t.targetGuid) : null,
              at: Number(t.at) || 0, wins: Number(t.wins) || 0, losses: Number(t.losses) || 0,
            });
            autoGather.actions.set(category, list);
          }
        };
        if (Array.isArray(g.actions)) {
          for (const grp of g.actions) {
            if (!grp || !Array.isArray(grp.list)) continue;
            for (const t of grp.list) addAction(grp.category, t);
          }
        }
        if (Array.isArray(g.templates)) { // migration from v2 state
          // v2 only actually replayed 992 for trees/ores/chests. Its "plant"
          // and "drop" 992 templates were accidental (often watering-can
          // interactions), so do not promote them to harvest actions.
          for (const t of g.templates) {
            if (!t) continue;
            const category = t.category || 'unknown';
            if (category === 'plant' || category === 'drop' || category === 'shell') continue;
            addAction(category, t);
          }
        }
        if (Array.isArray(g.verbatim)) {
          for (const [guid, hex] of g.verbatim) {
            if (guid != null && typeof hex === 'string' && /^[0-9a-f]+$/i.test(hex)) {
              autoGather.verbatim.set(String(guid), hex);
            }
          }
        }
      }
      if (data.autoWater && typeof data.autoWater === 'object') {
        const w = data.autoWater;
        if (typeof w.enabled === 'boolean') autoWater.enabled = w.enabled;
        if (Number.isFinite(Number(w.rangeM))) autoWater.rangeM = Math.max(1, Math.min(60, Number(w.rangeM)));
        if (Number.isFinite(Number(w.batch))) autoWater.batch = Math.max(1, Math.min(30, Number(w.batch)));
        if (Number.isFinite(Number(w.intervalMs))) autoWater.intervalMs = Math.max(120, Math.min(5000, Number(w.intervalMs)));
        if (typeof w.itemGuid === 'string' && /^\d+$/.test(w.itemGuid)) autoWater.itemGuid = w.itemGuid;
        if (Number.isFinite(Number(w.itemNum))) autoWater.itemNum = Number(w.itemNum);
        if (Number.isFinite(Number(w.itemF3))) autoWater.itemF3 = Number(w.itemF3);
        if (autoWater.itemF3 === undefined) autoWater.itemF3 = 2;
        if (typeof w.templateHex === 'string' && /^[0-9a-f]+$/i.test(w.templateHex)) autoWater.templateHex = w.templateHex;
        if (Number.isFinite(Number(w.learnedAt))) autoWater.learnedAt = Number(w.learnedAt);
        if (Number.isFinite(Number(w.watered))) autoWater.watered = Number(w.watered);
        if (Number.isFinite(Number(w.failed))) autoWater.failed = Number(w.failed);
      }
      if (data.autoCaptureGovernor && typeof data.autoCaptureGovernor === 'object') {
        const gv = data.autoCaptureGovernor;
        if (Number.isFinite(Number(gv.governorMs))) {
          autoCapture.governorMs = Math.max(autoCapture.minGapMs, Math.min(autoCapture.maxGapMs, Number(gv.governorMs)));
        }
        if (Number.isFinite(Number(gv.depth))) autoCapture.depth = Math.max(1, Math.min(autoCapture.maxDepth, Number(gv.depth)));
      }
      if (Number.isFinite(data.auxSceneId)) auxSceneId = data.auxSceneId;
      if (Number.isFinite(data.lastCreatureSceneId)) lastCreatureSceneId = data.lastCreatureSceneId;
      else if (Number.isFinite(semantic.sceneId) && (sceneEntities > 500 || creatures.size > 0)) {
        lastCreatureSceneId = semantic.sceneId;
      }
      // Repair corrupted refresh bodies: two scene ids must not share the same
      // cmd 902 enter body. Older builds could pair a stale real 902 body with
      // a hidden resync 5001, which made switch-refresh send the current
      // scene's body (server rejects with 903 retcode 582).
      let repairedCache = false;
      const byBodyHex = new Map();
      for (const [id, body] of [...refreshBodies.entries()]) {
        const hex = body.toString('hex');
        if (!byBodyHex.has(hex)) byBodyHex.set(hex, []);
        byBodyHex.get(hex).push(id);
      }
      for (const ids of byBodyHex.values()) {
        if (ids.length <= 1) continue;
        let keep = ids[0];
        if (semantic.sceneId !== null && ids.includes(Number(semantic.sceneId))) keep = Number(semantic.sceneId);
        else if (lastCreatureSceneId !== null && ids.includes(lastCreatureSceneId)) keep = lastCreatureSceneId;
        else if (ids.includes(10030)) keep = 10030;
        for (const id of ids) if (id !== keep) { refreshBodies.delete(id); repairedCache = true; }
      }
      const targetBody = lastCreatureSceneId !== null ? refreshBodies.get(lastCreatureSceneId) : null;
      const targetHex = targetBody ? targetBody.toString('hex') : null;
      const auxBody = refreshBodies.get(auxSceneId);
      if (auxSceneId === lastCreatureSceneId || !auxBody || (targetHex !== null && auxBody.toString('hex') === targetHex)) {
        const candidate = [...refreshBodies.entries()].find(([id, body]) => id !== lastCreatureSceneId
          && (targetHex === null || body.toString('hex') !== targetHex));
        if (candidate && candidate[0] !== auxSceneId) { auxSceneId = candidate[0]; repairedCache = true; }
      }
      if (repairedCache) {
        stateDirty = true;
        pushEvent('refresh', `repaired scene refresh cache: target=${lastCreatureSceneId} aux=${auxSceneId} scenes=${[...refreshBodies.keys()].join(',')}`);
      }
      if (data.headState && Number.isFinite(data.headState.rpcId)) {
        headState = {
          clientSequenceId: Number(data.headState.clientSequenceId) || 0,
          rpcId: Number(data.headState.rpcId) || 0,
        };
      }
    } catch { /* first run / corrupt cache */ }
  };
  loadState();
  // Auto gather / auto water are not part of the dashboard anymore. Keep the
  // engines dormant regardless of what an older state-cache.json saved.
  autoGather.enabled = false;
  autoGather.pending = null;
  autoWater.enabled = false;
  autoWater.pending = null;
  // Auto scene refresh is only hidden in the dashboard: its saved enabled
  // state and functionality stay intact.
  const seedFile = path.join(HEREDIR, '..', 'bag-seed.json');
  if (itemBag.size === 0) {
    try {
      const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
      const arr = Array.isArray(seed) ? seed : (Array.isArray(seed?.items) ? seed.items : []);
      for (const it of arr) {
        if (!it || typeof it.guid !== 'string' || !Number.isFinite(Number(it.configId))) continue;
        const count = Number(it.count) || 1;
        itemBag.set(it.guid, {
          guid: it.guid,
          configId: Number(it.configId),
          count,
          at: Number(it.at) || Date.now(),
        });
      }
    } catch { /* optional */ }
  }

  // ---- protocol tool jobs: full-map tree chop & ore mining -----------------
  // Ported from yoko008/petit-pro work/net/{chop,mining,posync}.py + console
  // chop_ops/mining_ops: 0x0096 stand report, 0x007d axe/pickaxe/shovel,
  // 0x038d drop + 0x03af pickup, 0x1399/5017 removal, 0x1398/5016 updates.
  // ---- Tool jobs: tree chop / ore mining (protocol-only) -------------------
  // Design follows Photon (xLua) verified behaviour where applicable:
  //   * default local-range selection around the REAL player position (no
  //     cross-map position spoofing; Manhattan <= rangeM, default 6.8m within
  //     the server's ~7.6m Manhattan tree-chop range threshold);
  //   * swing templates learned from real manual cmd 125 tool swings (f2/f16
  //     differ by client/tool version on CN; built-in default measured live:
  //     f2=1960, f16=2333, 4xf14 + 21xf15 cells), plus optional position-report
  //     teleport (0x0096) kept as an explicit opt-in switch;
  //   * job acks/evidence isolated from autoCapture and star events.
  const TOOL_AXE = 796;
  const TOOL_SHOVEL = 5628;
  const ORE_CONFIG_IDS = new Set(Array.from({ length: 11 }, (_, i) => 39000 + i));
  const LANDING_SCALE = 3.0;
  const LANDING_OFFSET_X = 47.4;
  const LANDING_OFFSET_Z = 28.2;
  const JOB_GRID_SCALE = 10;
  const JOB_GRID_OFFSET_X = 989;
  const JOB_GRID_OFFSET_Z = 509;
  const float32LE = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(Number(v) || 0, 0); return b; };
  const cellForLanding = (x, z) => {
    const rx = (Number(x) - LANDING_OFFSET_X) / LANDING_SCALE;
    const rz = (Number(z) - LANDING_OFFSET_Z) / LANDING_SCALE;
    return [Math.floor(rx * JOB_GRID_SCALE + 0.5) + JOB_GRID_OFFSET_X, Math.floor(rz * JOB_GRID_SCALE + 0.5) + JOB_GRID_OFFSET_Z, 1];
  };
  const manhattanFrom = (node, p) => (node && p && node.x !== null && node.z !== null && p.x !== null && p.z !== null)
    ? Math.abs(Number(node.x) - Number(p.x)) + Math.abs(Number(node.z) - Number(p.z)) : Infinity;

  function isToolSwing125(parsed) {
    if (!Array.isArray(parsed) || !parsed.length) return false;
    let hasSpan = false, hasF16 = false;
    for (const e of parsed) {
      if (!e) continue;
      if (e.f === 4) hasSpan = true;
      if (e.f === 16) hasF16 = true;
    }
    return hasSpan || hasF16;
  }

  function makeBuiltinChopTemplate() {
    // Captured live CN client manual tree swing: f2=1960, f16=2333, 4 f14 + 21 f15 cells on a 5x5 step-2 grid.
    const primaryKeys = new Set(['0,0', '2,0', '-2,0', '0,2']);
    const f14Offsets = [], f15Offsets = [];
    for (const dz of [-4, -2, 0, 2, 4]) {
      for (const dx of [-4, -2, 0, 2, 4]) {
        (primaryKeys.has(dx + ',' + dz) ? f14Offsets : f15Offsets).push([dx, dz, 1]);
      }
    }
    return { kind: 'chop', isShovel: false, f2: 1960, f4: 8, f5: 2, f6: 8, f7: 2, f11: 1, f16: 2333, f14Offsets, f15Offsets, learnedAt: 0, builtin: true };
  }
  const builtinChopTemplate = makeBuiltinChopTemplate();

  function learnToolSwingTemplate(rawChunks) {
    try {
      const body = Buffer.concat(rawChunks.map((e) => Buffer.from(e.raw)));
      const root = parseDeep(body);
      const f2 = numOf(pfield(root, 2));
      const targetId = numOf(pfield(root, 3));
      if (f2 === null || f2 === undefined) return;
      const node = targetId !== null && targetId !== undefined ? gatherNodes.get(String(targetId)) : null;
      let kind = 'chop';
      if (node && node.category === 'mineral') kind = 'mine';
      else {
        const existing = learnedSwingTemplates.find((t) => t.f2 === f2);
        if (existing) kind = existing.kind;
      }
      const isShovel = !!(node && isShovelOre(node));
      const c14raw = [], c15raw = [];
      for (const e of pfields(root, 14)) {
        if (e.m) { const gx = numOf(pfield(e.m, 1)), gz = numOf(pfield(e.m, 2)); if (gx != null && gz != null) c14raw.push([gx, gz, numOf(pfield(e.m, 3), 1) || 1]); }
      }
      for (const e of pfields(root, 15)) {
        if (e.m) { const gx = numOf(pfield(e.m, 1)), gz = numOf(pfield(e.m, 2)); if (gx != null && gz != null) c15raw.push([gx, gz, numOf(pfield(e.m, 3), 1) || 1]); }
      }
      const all = [...c14raw, ...c15raw];
      const cg = all.length ? Math.round(all.reduce((sum, c) => sum + c[0], 0) / all.length) : 0;
      const cz = all.length ? Math.round(all.reduce((sum, c) => sum + c[1], 0) / all.length) : 0;
      const f14Offsets = c14raw.length ? c14raw.map((c) => [c[0] - cg, c[1] - cz, c[2]]) : [[0, 0, 1]];
      const f15Offsets = c15raw.map((c) => [c[0] - cg, c[1] - cz, c[2]]);
      const tpl = {
        kind, isShovel, f2,
        f4: numOf(pfield(root, 4)), f5: numOf(pfield(root, 5)), f6: numOf(pfield(root, 6)), f7: numOf(pfield(root, 7)),
        f11: numOf(pfield(root, 11)), f16: numOf(pfield(root, 16)),
        f14Offsets, f15Offsets, learnedAt: Date.now(), builtin: false,
      };
      const idx = learnedSwingTemplates.findIndex((t) => t.kind === kind && t.f2 === f2 && t.isShovel === isShovel);
      if (idx >= 0) learnedSwingTemplates[idx] = tpl; else learnedSwingTemplates.push(tpl);
      if (learnedSwingTemplates.length > 16) learnedSwingTemplates.splice(0, learnedSwingTemplates.length - 16);
      stateDirty = true;
      dlog('gather', 'learned ' + kind + ' swing template f2=' + f2 + ' cells=' + f14Offsets.length + '/' + f15Offsets.length + ' (target category=' + (node ? node.category : '?') + ')');
    } catch (err) {
      dlog('gather', 'failed to learn tool swing template: ' + (err && err.message));
    }
  }

  const pickSwingTemplate = (kind, target) => {
    const wantShovel = kind === 'mine' && isShovelOre(target);
    const matches = learnedSwingTemplates.filter((t) => t.kind === kind && t.isShovel === wantShovel);
    if (matches.length) return matches[matches.length - 1];
    if (kind === 'chop') return builtinChopTemplate;
    return null; // mining without learned template uses legacy petit-pro fallback
  };

  const buildTemplateSwingBody = (tpl, target, anchor) => {
    const pg = playerGuid !== null ? playerGuid : 0n;
    const parts = [pbVarint(1, pg), pbVarint(2, tpl.f2), pbVarint(3, BigInt(String(target.guid)))];
    if (tpl.f4 != null) parts.push(pbVarint(4, tpl.f4));
    if (tpl.f5 != null) parts.push(pbVarint(5, tpl.f5));
    if (tpl.f6 != null) parts.push(pbVarint(6, tpl.f6));
    if (tpl.f7 != null) parts.push(pbVarint(7, tpl.f7));
    if (tpl.f11 != null) parts.push(pbVarint(11, tpl.f11));
    const center = cellForLanding(anchor.x, anchor.z);
    const cellMsg = (off) => pbMessage(14, [pbVarint(1, center[0] + off[0]), pbVarint(2, center[1] + off[1]), pbVarint(3, off[2] || 1)]);
    for (const off of (tpl.f14Offsets && tpl.f14Offsets.length ? tpl.f14Offsets : [[0, 0, 1]])) {
      parts.push(pbMessage(14, [pbVarint(1, center[0] + off[0]), pbVarint(2, center[1] + off[1]), pbVarint(3, off[2] || 1)]));
    }
    for (const off of (tpl.f15Offsets || [])) {
      parts.push(pbMessage(15, [pbVarint(1, center[0] + off[0]), pbVarint(2, center[1] + off[1]), pbVarint(3, off[2] || 1)]));
    }
    if (tpl.f16 != null) parts.push(pbVarint(16, tpl.f16));
    return parts;
  };

  const jobPosBody = (x, y, z) => {
    const gx = Math.floor((Number(x) - LANDING_OFFSET_X) / 0.3) + 990;
    const gz = Math.floor((Number(z) - LANDING_OFFSET_Z) / 0.3) + 510;
    const f6 = Buffer.concat([
      Buffer.from([0x0d]), float32LE(x),
      Buffer.from([0x15]), float32LE(y),
      Buffer.from([0x1d]), float32LE(z),
      pbVarint(4, 13369),
    ]);
    return Buffer.concat([
      pbMessage(2, [pbVarint(1, gx), pbVarint(2, gz)]),
      pbVarint(3, playerGuid),
      pbBytes(6, f6),
      pbVarint(10, 2),
      pbVarint(12, 1),
    ]);
  };
  const jobAttackBody = (target, cells, tool, style = 'extended') => {
    if (style === 'dig') {
      return Buffer.concat([
        pbVarint(1, playerGuid), pbVarint(2, tool), pbVarint(3, target.guid),
        pbVarint(11, 1),
        pbMessage(14, [pbVarint(1, 889), pbVarint(2, 441), pbVarint(3, 1)]),
      ]);
    }
    const parts = [
      pbVarint(1, playerGuid), pbVarint(2, tool), pbVarint(3, target.guid),
      pbVarint(4, 8), pbVarint(5, 2), pbVarint(6, 8), pbVarint(7, 2), pbVarint(11, 1),
    ];
    for (let i = 0; i < cells.length; i += 1) {
      const c = cells[i];
      parts.push(pbMessage(i === 0 ? 14 : 15, [pbVarint(1, c[0]), pbVarint(2, c[1]), pbVarint(3, c[2] || 1)]));
    }
    parts.push(pbVarint(16, 2013));
    return Buffer.concat(parts);
  };

  const isOreNode = (n) => n && n.category === 'mineral' && ORE_CONFIG_IDS.has(Number(n.configId));
  const isShovelOre = (target) => Number(target && target.configId) === 39009 || /陨星|meteor/i.test(String(target && target.name || ''));
  const liveJobNodes = (kind) => {
    const out = [];
    for (const n of gatherNodes.values()) {
      if (kind === 'chop' ? n.category !== 'tree' : !isOreNode(n)) continue;
      if (n.x === null || n.z === null) continue;
      out.push(n);
    }
    const pp = playerPos;
    out.sort((a, b) => manhattanFrom(a, pp) - manhattanFrom(b, pp) || String(a.guid).localeCompare(String(b.guid)));
    return out;
  };
  const inRangeJobNodes = (kind, rangeM) => {
    if (!playerPos) return [];
    return liveJobNodes(kind).filter((n) => manhattanFrom(n, playerPos) <= rangeM);
  };
  const newToolStats = () => ({
    trees: 0, ores: 0, hits: 0, drops: 0, picks: 0, gains: 0, refused: 0, teleports: 0, skippedFar: 0, skippedUnavailable: 0,
  });
  const toolLastRuns = { chop: null, mine: null };
  const toolJob = {
    active: false, kind: null, phase: 'idle', targets: [], index: 0, target: null,
    rangeM: 120, gatherRangeM: 6.5, standoffM: 2.0, settleMs: 350, teleport: true, stands: [], standIndex: 0, stand: null,
    maxHits: 4, hitsThisTarget: 0, swing: null, pick: null, lastPickAt: 0, onlyMeteorite: false,
    knownDrops: new Set(), countedDrops: new Set(), cooldowns: new Map(),
    realPos: null, serverPos: null, stats: newToolStats(), startedAt: 0, nextAt: 0,
    lastSwingAt: 0, swingGapMs: 900, collectUntil: 0, targetGone: false, digFallback: false,
    refuseStreak: 0, reason: null, lastError: null, lastRet: null,
  };
  const standCandidatesFor = (target, fromPos, offset = 1.8) => {
    const tx = Number(target.x), tz = Number(target.z);
    const fx = fromPos ? Number(fromPos.x) : tx, fz = fromPos ? Number(fromPos.z) : tz;
    const dx = fx - tx, dz = fz - tz;
    const base = (Math.abs(dx) + Math.abs(dz)) > 1e-6 ? Math.atan2(dz, dx) : 0;
    const out = [];
    for (const deg of [0, 60, -60, 120, -120, 180]) {
      const a = base + deg * Math.PI / 180;
      out.push({ x: Math.round((tx + Math.cos(a) * offset) * 100) / 100, z: Math.round((tz + Math.sin(a) * offset) * 100) / 100 });
    }
    return out;
  };
  const jobTeleport = (pos, yOverride = null) => {
    if (!playerGuid || !pos) return false;
    let y = playerPos && Number.isFinite(Number(playerPos.y)) ? Number(playerPos.y) : 0;
    if (yOverride !== null && Number.isFinite(Number(yOverride))) y = Number(yOverride);
    const r = injectCommand(150, jobPosBody(pos.x, y, pos.z));
    if (!r) return false;
    toolJob.serverPos = { x: pos.x, z: pos.z };
    return true;
  };
  const jobDropCandidates = () => {
    const t = toolJob.target;
    if (!t || !playerPos) return [];
    const out = [];
    for (const n of gatherNodes.values()) {
      if (n.category !== 'drop' || toolJob.knownDrops.has(String(n.guid))) continue;
      const bySource = n.sourceGuid !== null && n.sourceGuid !== undefined && String(n.sourceGuid) === String(t.guid);
      const nearTarget = n.x !== null && n.z !== null && Math.hypot(n.x - t.x, n.z - t.z) <= 5.0;
      const nearPlayer = n.x !== null && n.z !== null && n.addedAt >= toolJob.startedAt - 1000
        && Math.hypot(n.x - playerPos.x, n.z - playerPos.z) <= 4.0;
      if (!bySource && !nearTarget && !nearPlayer) continue;
      if (!toolJob.countedDrops.has(String(n.guid))) {
        toolJob.countedDrops.add(String(n.guid));
        toolJob.stats.drops += 1;
      }
      out.push(n);
    }
    out.sort((a, b) => Math.hypot(a.x - playerPos.x, a.z - playerPos.z) - Math.hypot(b.x - playerPos.x, b.z - playerPos.z));
    return out;
  };
  const jobSendPickup = (node) => {
    if (!playerGuid || !node) return false;
    const now = Date.now();
    if (now - (toolJob.lastPickAt || 0) < 350) return false;
    const body = Buffer.concat([pbVarint(1, BigInt(node.guid)), pbVarint(3, playerGuid)]);
    const r = injectCommand(943, body);
    if (!r) return false;
    toolJob.lastPickAt = now;
    toolJob.pick = { guid: String(node.guid), at: now };
    dlog('gather', 'job pickup drop ' + node.guid);
    return true;
  };
  const jobFinish = (reason) => {
    if (!toolJob.active) return;
    const kind = toolJob.kind;
    if (toolJob.teleport && playerPos && playerPos.x !== null && playerPos.z !== null && playerGuid) {
      const ry = Number.isFinite(Number(playerPos.y)) ? Number(playerPos.y) : 0;
      if (injectCommand(150, jobPosBody(playerPos.x, ry, playerPos.z))) {
        dlog('gather', 'restored server position to real player pos (' + playerPos.x.toFixed(2) + ', ' + playerPos.z.toFixed(2) + ')');
      }
    }
    const stats = { ...(toolJob.stats || newToolStats()) };
    if (reason === 'done' || reason === 'cancelled') toolJob.lastError = null;
    const rec = { kind, at: Date.now(), reason: reason || 'done', rangeM: toolJob.rangeM, lastError: toolJob.lastError, stats, startedAt: toolJob.startedAt, elapsedMs: Date.now() - toolJob.startedAt, planned: toolJob.targets.length };
    toolLastRuns[kind] = rec;
    toolJob.active = false;
    toolJob.phase = 'done';
    toolJob.reason = reason || 'done';
    toolJob.swing = null;
    toolJob.pick = null;
    dlog('gather', 'job ' + kind + ' finished: ' + rec.reason + ' ' + JSON.stringify(stats));
    pushEvent('gather', (kind === 'chop' ? 'tree chop' : 'mining') + ' finished: ' + rec.reason + ' (hits ' + stats.hits + ', picks ' + stats.picks + ')');
    stateDirty = true;
  };
  const advanceToolTarget = (now) => {
    toolJob.index += 1;
    toolJob.target = null;
    toolJob.swing = null;
    toolJob.targetGone = false;
    toolJob.refuseStreak = 0;
    toolJob.digFallback = false;
    toolJob.phase = 'next';
    toolJob.nextAt = (now || Date.now()) + 60;
  };
  const startToolJob = (kind, opts = {}) => {
    if (toolJob.active) return { ok: false, error: 'Another chopping/mining job is already running' };
    if (!playerGuid || !playerPos || playerPos.x === null || playerPos.z === null) return { ok: false, error: 'Player position is not available yet; enter the game world first' };
    const rangeM = Number.isFinite(Number(opts.rangeM)) ? Math.max(5, Math.min(500, Number(opts.rangeM))) : 120; // seek_radius
    const gatherRangeM = Number.isFinite(Number(opts.gatherRangeM)) ? Math.max(1, Math.min(30, Number(opts.gatherRangeM))) : 6.5; // gather_range
    const settleMs = Number.isFinite(Number(opts.settleMs)) ? Math.max(100, Math.min(2000, Math.round(Number(opts.settleMs)))) : 350; // seek_settle_ms
    const standoffM = Number.isFinite(Number(opts.standoffM)) ? Math.max(0.8, Math.min(4, Number(opts.standoffM))) : 2.0; // standoff
    const teleport = opts.teleport !== false; // auto_seek teleport enabled by default
    const onlyMeteorite = kind === 'mine' && opts.onlyMeteorite === true;
    let pool = teleport
      ? liveJobNodes(kind).filter((n) => Math.hypot(Number(n.x) - Number(playerPos.x), Number(n.z) - Number(playerPos.z)) <= rangeM)
      : inRangeJobNodes(kind, gatherRangeM);
    if (onlyMeteorite) pool = pool.filter((n) => isShovelOre(n));
    if (!pool.length) {
      if (onlyMeteorite) return { ok: false, error: 'Search radius ' + (teleport ? rangeM : gatherRangeM) + ' m: no meteorite ore deposits (39009) found (' + liveJobNodes('mine').length + ' deposits in the current scene)' };
      return { ok: false, error: (teleport ? 'Search radius ' : 'Nearby range ') + (teleport ? rangeM : gatherRangeM) + ' m: no ' + (kind === 'chop' ? 'choppable trees' : 'mineable ore deposits') + ' (found ' + liveJobNodes(kind).length + ' in the current scene)' };
    }
    const maxTargets = Number.isFinite(Number(opts.maxTargets)) ? Math.max(0, Math.min(10000, Math.floor(Number(opts.maxTargets)))) : 0;
    let maxHits = kind === 'chop' ? 4 : 6;
    if (Number.isFinite(Number(opts.maxHits))) maxHits = Math.max(1, Math.min(30, Math.floor(Number(opts.maxHits))));
    const targets = (maxTargets > 0 ? pool.slice(0, maxTargets) : pool).map((n) => ({ guid: String(n.guid), configId: n.configId, name: n.name || '', x: n.x, z: n.z, category: n.category }));
    toolJob.active = true;
    toolJob.kind = kind;
    toolJob.phase = 'next';
    toolJob.targets = targets;
    toolJob.index = 0;
    toolJob.target = null;
    toolJob.rangeM = rangeM;
    toolJob.gatherRangeM = gatherRangeM;
    toolJob.settleMs = settleMs;
    toolJob.standoffM = standoffM;
    toolJob.teleport = teleport;
    toolJob.onlyMeteorite = onlyMeteorite;
    toolJob.stands = [];
    toolJob.standIndex = 0;
    toolJob.stand = null;
    toolJob.maxHits = maxHits;
    toolJob.hitsThisTarget = 0;
    toolJob.swing = null;
    toolJob.pick = null;
    toolJob.lastPickAt = 0;
    toolJob.cooldowns = new Map();
    toolJob.stats = newToolStats();
    toolJob.swingGapMs = kind === 'chop' ? 900 : 800;
    toolJob.startedAt = Date.now();
    toolJob.nextAt = Date.now() + 50;
    toolJob.lastSwingAt = 0;
    toolJob.collectUntil = 0;
    toolJob.targetGone = false;
    toolJob.digFallback = false;
    toolJob.refuseStreak = 0;
    toolJob.reason = null;
    toolJob.lastError = null;
    toolJob.lastRet = null;
    toolJob.realPos = { x: playerPos.x, z: playerPos.z };
    toolJob.serverPos = { x: playerPos.x, z: playerPos.z };
    toolJob.knownDrops = new Set([...gatherNodes.values()].filter((n) => n.category === 'drop').map((n) => String(n.guid)));
    toolJob.countedDrops = new Set();
    dlog('gather', 'job ' + kind + ' started: ' + targets.length + ' in-range target(s) (rangeM=' + rangeM + ' teleport=' + teleport + '), maxHits=' + maxHits);
    pushEvent('gather', (kind === 'chop' ? 'tree chop' : 'mining') + ' started: ' + targets.length + ' target(s)');
    stateDirty = true;
    return { ok: true, state: toolJobState(kind) };
  };
  const stopToolJob = (kind) => {
    if (!toolJob.active || (kind && toolJob.kind !== kind)) return { ok: false, error: 'No matching job is running' };
    jobFinish('cancelled');
    return { ok: true };
  };
  function toolJobOnAck(ret, objGuid, rpcId = null) {
    if (!toolJob.active || !toolJob.swing) return false;
    const sw = toolJob.swing;
    let matched = false;
    if (rpcId !== null && rpcId !== undefined && sw.rpcId !== null && Number(rpcId) === Number(sw.rpcId)) matched = true;
    else if (objGuid !== null && objGuid !== undefined && String(objGuid) === String(sw.guid)) matched = true;
    else if ((rpcId === null || rpcId === undefined) && (objGuid === null || objGuid === undefined)) matched = true;
    if (!matched) return false;
    if (sw.ack === null || sw.ack === undefined) { sw.ack = ret; sw.ackAt = Date.now(); }
    return true;
  }
  function toolJobOnPickup(ret, guid) {
    if (!toolJob.active || !toolJob.pick) return false;
    const p = toolJob.pick;
    if (guid !== null && guid !== undefined && String(guid) !== String(p.guid)) return false;
    if (ret === 0) {
      toolJob.stats.picks += 1;
      gatherNodes.delete(String(p.guid));
      toolJob.knownDrops.add(String(p.guid));
      dlog('gather', 'job picked drop ' + p.guid);
    } else {
      toolJob.knownDrops.add(String(p.guid));
      toolJob.pick.refused = ret;
    }
    toolJob.pick = null;
    return true;
  }
  function toolJobOnDropNotify(srcGuid) {
    if (!toolJob.active || !toolJob.swing || srcGuid === null || srcGuid === undefined) return;
    if (String(srcGuid) === String(toolJob.swing.guid)) toolJob.swing.evidence = true;
  }
  function toolJobOnStamina() {
    if (toolJob.active && toolJob.swing) toolJob.swing.evidence = true;
  }
  function toolJobOnEntityUpdate(guid) {
    if (toolJob.active && toolJob.swing && String(guid) === String(toolJob.swing.guid)) toolJob.swing.evidence = true;
  }
  function toolJobOnEntityRemove(body) {
    if (!toolJob.active) return;
    try {
      const root = parseDeep(body);
      for (const field of pfields(root, 1)) {
        if (!field.raw || !field.raw.length) continue;
        let pos = 0;
        while (pos < field.raw.length) {
          const v = readVarintBig(field.raw, pos);
          if (!v) break;
          pos = v.pos;
          const guid = v.value.toString();
          if (toolJob.target && guid === String(toolJob.target.guid)) toolJob.targetGone = true;
          if (toolJob.swing && guid === String(toolJob.swing.guid)) { toolJob.targetGone = true; toolJob.swing.evidence = true; }
          if (toolJob.pick && guid === String(toolJob.pick.guid)) {
            toolJob.stats.picks += 1;
            toolJob.knownDrops.add(guid);
            toolJob.pick = null;
          }
        }
      }
    } catch { /* ignore */ }
  }

  const toolJobTick = () => {
    if (!toolJob.active) return;
    const now = Date.now();
    if (sceneLoadBusy(now)) return;
    if (playerPos && playerPos.x !== null && playerPos.z !== null) {
      toolJob.realPos = { x: playerPos.x, z: playerPos.z };
    }
    if (toolJob.pick) {
      if (now - toolJob.pick.at > 1200) {
        toolJob.knownDrops.add(String(toolJob.pick.guid));
        toolJob.pick = null;
      }
    }
    if (toolJob.phase === 'next') {
      while (toolJob.index < toolJob.targets.length) {
        const t = toolJob.targets[toolJob.index];
        const guid = String(t.guid);
        const live = gatherNodes.get(guid);
        const cd = toolJob.cooldowns.get(guid) || 0;
        if (!live || live.x === null || live.z === null || cd > now) { toolJob.index += 1; continue; }
        const refPos = toolJob.teleport ? (toolJob.serverPos || playerPos) : playerPos;
        const needSeek = toolJob.teleport && manhattanFrom(live, refPos) > toolJob.gatherRangeM;
        if (!toolJob.teleport && manhattanFrom(live, playerPos) > toolJob.gatherRangeM + 0.5) {
          toolJob.stats.skippedFar += 1;
          toolJob.cooldowns.set(guid, now + 8000);
          toolJob.index += 1;
          continue;
        }
        if ((toolJob.cooldowns.get('seek:' + guid) || 0) > now && needSeek) { toolJob.index += 1; continue; }
        toolJob.target = { ...t, x: live.x, z: live.z, name: live.name || t.name };
        const dx = Number(refPos.x) - Number(live.x), dz = Number(refPos.z) - Number(live.z);
        const dLen = Math.hypot(dx, dz) || 1;
        const stand = {
          x: Math.round((Number(live.x) + (dx / dLen) * toolJob.standoffM) * 100) / 100,
          z: Math.round((Number(live.z) + (dz / dLen) * toolJob.standoffM) * 100) / 100,
        };
        toolJob.stands = [stand, ...standCandidatesFor(toolJob.target, refPos, toolJob.standoffM)];
        toolJob.standIndex = 0;
        toolJob.hitsThisTarget = 0;
        toolJob.targetGone = false;
        toolJob.digFallback = false;
        toolJob.refuseStreak = 0;
        if (needSeek) {
          toolJob.stand = stand;
          let baseY = playerPos && Number(playerPos.y) ? Number(playerPos.y) : 0;
          if (live.y !== null && live.y !== undefined && Number.isFinite(Number(live.y)) && Math.abs(Number(live.y)) > 0.001) baseY = Number(live.y);
          if (jobTeleport(stand, baseY + 0.25)) {
            toolJob.stats.teleports += 1;
            toolJob.cooldowns.set('seek:' + guid, now + 4000); // Photon seek_cd = 4s
            dlog('gather', 'auto_seek instant TP -> ' + (t.name || t.guid) + ' stand=(' + stand.x.toFixed(2) + ', ' + stand.z.toFixed(2) + ')');
          }
          toolJob.nextAt = now + toolJob.settleMs; // seek_settle_ms settle before acting
          toolJob.phase = 'swing';
          stateDirty = true;
          return;
        }
        // Already within gather_range: harvest in place without teleport (Photon gather_range=6.5)
        toolJob.stand = refPos ? { x: Number(refPos.x), z: Number(refPos.z) } : { x: Number(playerPos.x), z: Number(playerPos.z) };
        toolJob.nextAt = now + 100;
        toolJob.phase = 'swing';
        stateDirty = true;
        return;
      }
      jobFinish('done');
      return;
    }
    if (toolJob.phase === 'swing') {
      if (now < toolJob.nextAt || now - (toolJob.lastSwingAt || 0) < toolJob.swingGapMs) return;
      const t = toolJob.target;
      if (!t) { advanceToolTarget(now); return; }
      if (!gatherNodes.has(String(t.guid))) { toolJob.targetGone = true; toolJob.phase = 'collect'; toolJob.collectUntil = now + 1200; return; }
      if (toolJob.hitsThisTarget >= toolJob.maxHits) { toolJob.phase = 'collect'; toolJob.collectUntil = now + 2600; return; }
      const anchor = (toolJob.teleport && toolJob.stand) ? toolJob.stand : { x: Number(playerPos.x), z: Number(playerPos.z) };
      const tpl = pickSwingTemplate(toolJob.kind, t);
      let legacyTool = TOOL_AXE;
      if (toolJob.kind === 'mine' && isShovelOre(t)) legacyTool = TOOL_SHOVEL;
      const style = (!tpl && legacyTool === TOOL_SHOVEL && toolJob.digFallback) ? 'dig' : 'extended';
      let body, f2Used;
      if (tpl) {
        body = Buffer.concat(buildTemplateSwingBody(tpl, t, anchor));
        f2Used = tpl.f2;
      } else {
        const cells = [cellForLanding(anchor.x, anchor.z), cellForLanding(anchor.x + 0.6, anchor.z), cellForLanding(anchor.x, anchor.z + 0.6)];
        body = jobAttackBody(t, cells, legacyTool, style);
        f2Used = legacyTool;
      }
      const r = injectCommand(125, body);
      if (!r) { toolJob.lastError = 'no injector'; jobFinish('no-injector'); return; }
      toolJob.lastSwingAt = now;
      toolJob.swing = { guid: String(t.guid), rpcId: r.rpcId, at: now, style, tool: f2Used, usedTemplate: !!tpl, ack: null, ackAt: 0, evidence: false };
      toolJob.phase = 'wait';
      let swingModeLabel = ' (legacy)';
      if (tpl) swingModeLabel = tpl.builtin ? ' (builtin)' : ' (learned)';
      dlog('gather', 'job ' + toolJob.kind + ' swing ' + (t.name || t.guid) + ' f2=' + f2Used + swingModeLabel + ' rpc=' + r.rpcId);
      return;
    }
    if (toolJob.phase === 'wait') {
      const sw = toolJob.swing;
      if (!sw) { toolJob.phase = 'swing'; toolJob.nextAt = now; return; }
      const timedOut = now - sw.at > 1800;
      if (sw.ack === null && !timedOut) {
        if (!(toolJob.targetGone && sw.evidence && now - sw.at > 250)) return;
      }
      const ret = sw.ack;
      const evidence = !!sw.evidence;
      const guid = String(toolJob.target ? toolJob.target.guid : sw.guid);
      if (toolJob.kind === 'mine' && sw.tool === TOOL_SHOVEL && sw.style === 'extended' && !sw.usedTemplate
          && (ret !== 0 || timedOut) && !(evidence && (ret === 0 || ret === null || ret === 49502))) {
        toolJob.digFallback = true;
        toolJob.swing = null;
        toolJob.phase = 'swing';
        toolJob.nextAt = now + 450;
        return;
      }
      if (ret === 145) {
        if (semantic.staminaPoints === null || semantic.staminaPoints > 0) { semantic.staminaPoints = 0; semantic.staminaSource = 'packet'; }
        toolJob.lastError = 'Out of stamina (retcode 145)';
        toolJob.lastRet = 145;
        jobFinish('no-stamina');
        return;
      }
      const accepted = ret === 0 || evidence === true;
      if (accepted) {
        toolJob.stats.hits += 1;
        toolJob.hitsThisTarget += 1;
        toolJob.refuseStreak = 0;
        toolJob.lastRet = ret;
        toolJob.lastError = null;
        toolJob.swing = null;
        toolJob.cooldowns.set(guid, now + (toolJob.kind === 'chop' ? 850 : 400));
        if (toolJob.targetGone || !gatherNodes.has(guid) || toolJob.hitsThisTarget >= toolJob.maxHits) {
          toolJob.phase = 'collect';
          toolJob.collectUntil = now + (toolJob.kind === 'chop' ? 2600 : 1800);
        } else {
          toolJob.phase = 'swing';
          toolJob.nextAt = now + toolJob.swingGapMs;
        }
        stateDirty = true;
        return;
      }
      // Explicit refusals / unconfirmed swings
      toolJob.stats.refused += 1;
      toolJob.refuseStreak += 1;
      toolJob.lastRet = ret;
      toolJob.swing = null;
      if (ret === 179) {
        toolJob.stats.skippedFar += 1;
        toolJob.lastError = toolJob.teleport ? 'Still out of range after reporting the position (ret 179); trying the next position/target' : 'Target is outside the server range (ret 179) and was skipped; move closer or reduce the range';
        if (toolJob.teleport && toolJob.standIndex < toolJob.stands.length - 1) {
          toolJob.standIndex += 1;
          toolJob.stand = toolJob.stands[toolJob.standIndex];
          if (jobTeleport(toolJob.stand)) toolJob.stats.teleports += 1;
          toolJob.phase = 'swing';
          toolJob.nextAt = now + 600;
        } else {
          toolJob.cooldowns.set(guid, now + 15000);
          advanceToolTarget(now);
        }
        stateDirty = true;
        return;
      }
      if (ret === -1 || ret === 169) {
        // -1: tree already chopped out; 169: target currently not choppable.
        toolJob.stats.skippedUnavailable += 1;
        toolJob.lastError = null;
        toolJob.cooldowns.set(guid, now + (ret === -1 ? 60 * 60000 : 10 * 60000));
        advanceToolTarget(now);
        stateDirty = true;
        return;
      }
      if (ret === 49502) {
        // Companion code without state evidence: back off without writing skip cache.
        toolJob.lastError = 'Swing was not confirmed (no state evidence for 49502); backing off and retrying';
        toolJob.nextAt = now + 1500;
        if (toolJob.refuseStreak >= 3) { toolJob.cooldowns.set(guid, now + 20000); advanceToolTarget(now); }
        else toolJob.phase = 'swing';
        stateDirty = true;
        return;
      }
      toolJob.lastError = ret === null ? 'Swing timed out without confirmation' : 'Swing rejected (retcode ' + ret + ' )';
      toolJob.nextAt = now + 1200;
      if (toolJob.refuseStreak >= 3) { toolJob.cooldowns.set(guid, now + 30000); advanceToolTarget(now); }
      else toolJob.phase = 'swing';
      stateDirty = true;
      return;
    }
    if (toolJob.phase === 'collect') {
      const drops = jobDropCandidates();
      if (!toolJob.pick && drops.length) {
        if (jobSendPickup(drops[0])) return;
      }
      if (now >= toolJob.collectUntil && !toolJob.pick) {
        toolJob.stats[toolJob.kind === 'chop' ? 'trees' : 'ores'] += 1;
        advanceToolTarget(now);
        stateDirty = true;
      }
      return;
    }
  };
  const toolJobState = (kind) => {
    const active = toolJob.active && toolJob.kind === kind;
    const live = liveJobNodes(kind);
    const last = toolLastRuns[kind];
    let rangeM = 120;
    if (active) rangeM = toolJob.rangeM;
    else if (last && last.rangeM) rangeM = last.rangeM;
    let gatherRangeM = 6.5;
    if (active && Number.isFinite(Number(toolJob.gatherRangeM))) gatherRangeM = toolJob.gatherRangeM;
    let teleportOn = toolJob.teleport !== false;
    if (active) teleportOn = toolJob.teleport;
    const px = playerPos ? playerPos.x : 0;
    const pz = playerPos ? playerPos.z : 0;
    const inSeek = live.filter((n) => Math.hypot(n.x - px, n.z - pz) <= rangeM).length;
    const inGather = inRangeJobNodes(kind, gatherRangeM).length;
    let inRange = inGather;
    if (teleportOn) inRange = inSeek;
    let base = newToolStats();
    if (active) base = { ...toolJob.stats };
    else if (last) base = { ...last.stats };
    const tpl = pickSwingTemplate(kind, {});
    let lastErr = null;
    if (active) lastErr = toolJob.lastError;
    else if (last && last.reason !== 'done') lastErr = last.lastError || null;
    const defaultMaxHits = kind === 'chop' ? 4 : 6;
    let maxHits = defaultMaxHits;
    if (active) maxHits = toolJob.maxHits;
    let onlyMeteorite = false;
    if (active) onlyMeteorite = toolJob.onlyMeteorite === true;
    let meteoriteLive = 0;
    if (kind === 'mine') meteoriteLive = live.filter((n) => isShovelOre(n)).length;
    let planned = 0;
    if (active) planned = toolJob.targets.length;
    else if (last) planned = last.planned;
    let targetView = null;
    if (active && toolJob.target) {
      let targetTool = TOOL_AXE;
      if (kind === 'mine' && isShovelOre(toolJob.target)) targetTool = TOOL_SHOVEL;
      targetView = { guid: toolJob.target.guid, name: toolJob.target.name, nameZh: nameZhOf(toolJob.target.configId) || null, configId: toolJob.target.configId, tool: targetTool };
    }
    const common = {
      active,
      phase: active ? toolJob.phase : null,
      rangeM,
      maxHits,
      gatherRangeM,
      onlyMeteorite,
      meteoriteLive,
      inGather,
      inSeek,
      settleMs: active ? toolJob.settleMs : 350,
      standoffM: active ? toolJob.standoffM : 2.0,
      teleport: teleportOn,
      inRange,
      templateF2: tpl ? tpl.f2 : null,
      templateLearned: !!(tpl && !tpl.builtin),
      learnedSwings: learnedSwingTemplates.map((t) => ({ kind: t.kind, f2: t.f2, isShovel: t.isShovel, learnedAt: t.learnedAt })),
      target: targetView,
      targetsTotal: planned,
      planned,
      lastError: lastErr,
      lastRun: last,
      ...base,
    };
    if (kind === 'chop') {
      common.treesLive = live.length;
      return common;
    }
    common.oresLive = live.length;
    common.ores = live.map((n) => ({ guid: n.guid, name: n.name, nameZh: nameZhOf(n.configId) || null, configId: n.configId, x: n.x, z: n.z, tool: isShovelOre(n) ? TOOL_SHOVEL : TOOL_AXE, toolLabel: isShovelOre(n) ? 'Shovel' : 'Axe/Pickaxe' }));
    common.gains = common.gains || 0;
    return common;
  };
  
  // ---- Daily rewards: Photon-style multi-source daily claim ------------
  // Verified live on CN client (2026-12-31): Rsp retcode is field 1 (0 omitted).
  // Built-in state/parameter-verified modules: lomi, mail, express, codex, market, chef.
  // Remaining modules learn real request bodies passively from manual user clicks
  // (injected packets do not pass through handle('c2s'), so there is no self-learning).
  const dailyRspLog = [];
  let dailyRspSeq = 0;
  let dailyMailSeq = 0;
  const dailyRspTracked = new Set([2953, 2903, 1710, 10218, 10210, 9215, 1239, 1243, 1237, 3938, 11454, 11462, 11466, 11469, 11471, 11606, 9856, 11164, 8704, 10006]);
  const dailyLearnCmdSet = new Set([11453, 11461, 11465, 11468, 11605, 9855, 11163, 8703, 10005]);
  const dailyMailMap = new Map();
  const dailyMailCooldown = new Map();
  let dailySeasonIds = [];
  let activeDailyRun = null;
  const dailyRun = { running: false, startedAt: 0, finishedAt: 0, results: {} };
  const dailyRspWaiters = new Set();

  function readPackedVarintNums(root, fieldNum) {
    const out = [];
    for (const e of pfields(root, fieldNum)) {
      if (e.w === 0 && e.v !== undefined) out.push(Number(e.v));
      else if (e.raw && e.w === 2) {
        const b = Buffer.from(e.raw);
        let pos = 0;
        while (pos < b.length) { const r = readVarintBig(b, pos); if (!r) break; out.push(Number(r.value)); pos = r.pos; }
      }
    }
    return out;
  }
  function parseCodexBlock(m) {
    if (!m || !Array.isArray(m)) return null;
    const sub = pfield(m, 1);
    if (!sub || sub.w !== 0) return null;
    const levels = new Map();
    for (const e of pfields(m, 2)) {
      if (!e.m) continue;
      const lv = numOf(pfield(e.m, 1), -1);
      if (typeof lv !== 'number' || lv < 0) continue;
      levels.set(lv, (numOf(pfield(e.m, 4), 0) || 0) !== 0);
    }
    if (!levels.size) return null;
    return { subType: Number(sub.v), levels };
  }
  function upsertDailyMailRecord(m, nowMs) {
    if (!m || !Array.isArray(m)) return;
    const idF = pfield(m, 1), atF = pfield(m, 6);
    if (!idF || idF.w !== 0 || !atF || !atF.m) return;
    const idBig = varintBigOf(idF);
    if (idBig === null || idBig === undefined) return;
    const items = pfields(atF.m, 2);
    const idStr = idBig.toString();
    dailyMailMap.set(idStr, { idStr, idBig, attachCount: items.length || 1, seq: ++dailyMailSeq, at: nowMs });
  }
  function trackDailyTraffic(direction, cmdId, body) {
    if (direction === 'c2s') {
      if (dailyLearnCmdSet.has(Number(cmdId))) {
        const hex = Buffer.from(body || Buffer.alloc(0)).toString('hex');
        if (!dailyLearnedSamples.has(Number(cmdId))) dailyLearnedSamples.set(Number(cmdId), new Set());
        const s = dailyLearnedSamples.get(Number(cmdId));
        s.delete(hex); s.add(hex);
        while (s.size > 4) { const first = s.values().next().value; s.delete(first); }
        stateDirty = true;
        dlog('daily', 'learned sample for cmd ' + cmdId + ' (' + Buffer.from(body).length + 'B)');
      }
      return;
    }
    if (direction !== 's2c') return;
    const nowMs = Date.now();
    if (dailyRspTracked.has(Number(cmdId))) {
      let root = [];
      try { root = parseDeep(body); } catch { root = []; }
      dailyRspSeq += 1;
      dailyRspLog.push({ seq: dailyRspSeq, at: nowMs, cmdId: Number(cmdId), ret: numOf(pfield(root, 1), 0) || 0, root, rewardFields: pfields(root, 3).length });
      if (dailyRspLog.length > 80) dailyRspLog.splice(0, dailyRspLog.length - 80);
      const entry = dailyRspLog[dailyRspLog.length - 1];
      for (const waiter of [...dailyRspWaiters]) {
        try { waiter(entry); } catch (err) { log('[decoder] daily rsp waiter failed: ' + (err && err.message)); }
      }
    }
    try {
      if (cmdId === 9212 || cmdId === 9213) {
        const root = parseDeep(body);
        if (cmdId === 9212) {
          dailyCodexCache.clear();
          for (const f of pfields(root, 1)) { const b = parseCodexBlock(f.m); if (b) dailyCodexCache.set(b.subType, b.levels); }
        } else {
          const single = parseCodexBlock(root);
          if (single) { dailyCodexCache.set(single.subType, single.levels); }
          else for (const f of pfields(root, 1)) { const b = parseCodexBlock(f.m); if (b) dailyCodexCache.set(b.subType, b.levels); }
        }
      } else if (cmdId === 10210) {
        const root = parseDeep(body);
        const lv = numOf(pfield(root, 6), 0) || 0;
        dailyExpressCache = { level: lv, claimed: new Set(readPackedVarintNums(root, 7)), at: nowMs };
      } else if (cmdId === 3934) {
        const root = parseDeep(body);
        const outer = pfield(root, 1);
        if (outer && outer.m) dailyChefLevelCache = numOf(pfield(outer.m, 1), 0) || 0;
      } else if (cmdId === 1701) {
        // handled on c2s side; nothing on s2c
      } else if (cmdId === 1703 || cmdId === 1702) {
        const root = parseDeep(body);
        for (const f of pfields(root, 2)) { if (f.m) upsertDailyMailRecord(f.m, nowMs); }
      } else if (cmdId === 1704) {
        const root = parseDeep(body);
        const f1 = pfield(root, 1); if (f1 && f1.m) upsertDailyMailRecord(f1.m, nowMs);
      } else if (cmdId === 1706) {
        // Mail deleted: drop all cached ids conservatively (refreshed on next fetch).
        dailyMailMap.clear();
      } else if (cmdId === 11162 || cmdId === 11165) {
        const root = parseDeep(body);
        const ids = new Set(dailySeasonIds);
        for (const f of pfields(root, 2)) {
          if (!f.m) continue;
          const id = numOf(pfield(f.m, 1), 0) || 0;
          if (id > 0) ids.add(id);
        }
        dailySeasonIds = [...ids];
      }
    } catch { /* ignore malformed daily state */ }
  }
  function waitDailyRsp(rspCmd, afterSeq, timeoutMs, run) {
    // Fast path: already recorded response from the current run.
    const existing = dailyRspLog.find((e) => e.cmdId === rspCmd && e.seq > afterSeq);
    if (existing) return Promise.resolve(existing);
    if (run && run.stop) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const cancels = run && run.cancels ? run.cancels : null;
      const cleanup = () => {
        clearTimeout(timer);
        dailyRspWaiters.delete(onRsp);
        if (cancels) cancels.delete(cancelNow);
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const onRsp = (e) => {
        if (e.cmdId === rspCmd && e.seq > afterSeq) finish(e);
      };
      const cancelNow = () => finish(null);
      const timer = setTimeout(() => finish(null), timeoutMs);
      dailyRspWaiters.add(onRsp);
      if (cancels) cancels.add(cancelNow);
    });
  }
  const dailySleep = (ms, run) => {
    if (run && run.stop) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const cancels = run && run.cancels ? run.cancels : null;
      const cleanup = () => { clearTimeout(timer); if (cancels) cancels.delete(cancelNow); };
      const cancelNow = () => { if (settled) return; settled = true; cleanup(); resolve(); };
      const timer = setTimeout(() => { if (settled) return; settled = true; cleanup(); resolve(); }, ms);
      if (cancels) cancels.add(cancelNow);
    });
  };
  function sendDaily(cmdId, bodyBuf) {
    if (!api || typeof api.injectRaw !== 'function') return null;
    return api.injectRaw(cmdId, bodyBuf, { noRpcId: true });
  }

  async function runDailyLomi(run) {
    let ok = 0, lastRet = null;
    for (let i = 0; i < 30 && !run.stop; i += 1) {
      const s0 = dailyRspSeq;
      if (!sendDaily(2952, Buffer.alloc(0))) return { ok, note: 'No injector' };
      const r = await waitDailyRsp(2953, s0, 1600, run);
      if (!r) return { ok, note: ok ? ('Newly claimed ' + ok + ' rounds; subsequent response timed out') : 'Reward claim request timed out' };
      if (r.ret !== 0) { lastRet = r.ret; break; }
      ok += 1;
      await dailySleep(350, run);
    }
    const retLabel = lastRet === null ? '-' : lastRet;
    const noteText = ok ? ('Newly claimed ' + ok + ' footprint rewards') : ('No claimable rounds (return code ' + retLabel + ' )');
    return { ok, note: noteText };
  }

  async function runDailyMail(run) {
    const seqStart = dailyMailSeq;
    sendDaily(1701, Buffer.alloc(0));
    await dailySleep(1100, run);
    const nowMs = Date.now();
    const list = [...dailyMailMap.values()].filter((m) => m.seq > seqStart && m.attachCount > 0 && (dailyMailCooldown.get(m.idStr) || 0) <= nowMs);
    if (!list.length) return { ok: 0, note: 'No unclaimed mailbox attachments (they may all have been claimed)' };
    const capped = list.slice(0, 50);
    let okMails = 0, batches = 0;
    for (let i = 0; i < capped.length && !run.stop; i += 10) {
      const batch = capped.slice(i, i + 10);
      const packed = [];
      for (const m of batch) writeVarint(packed, m.idBig);
      const s0 = dailyRspSeq;
      sendDaily(1709, pbBytes(1, Buffer.from(packed)));
      const r = await waitDailyRsp(1710, s0, 2000, run);
      batches += 1;
      for (const m of batch) dailyMailCooldown.set(m.idStr, Date.now() + 10 * 60 * 1000);
      if (r && r.ret === 0) {
        okMails += batch.length;
        for (const m of batch) dailyMailMap.delete(m.idStr);
      }
      await dailySleep(450, run);
    }
    return { ok: okMails, note: 'Processed ' + batches + ' batches of mailbox attachments; claimed ' + okMails + '/' + capped.length + ' attachments' };
  }

  async function runDailyExpress(run) {
    const s0 = dailyRspSeq;
    if (!sendDaily(10209, Buffer.alloc(0))) return { ok: 0, note: 'No injector' };
    const r0 = await waitDailyRsp(10210, s0, 2000, run);
    if (!r0) return { ok: 0, note: 'Timed out while retrieving Star Orders data' };
    const lv = numOf(pfield(r0.root, 6), 0) || 0;
    const claimed = new Set(readPackedVarintNums(r0.root, 7));
    if (lv < 2) return { ok: 0, note: 'Delivery skill level ' + lv + '; no rewards at level 2 or above' };
    const targets = [];
    for (let l = 2; l <= Math.min(lv, 40); l += 1) if (!claimed.has(l)) targets.push(l);
    if (!targets.length) return { ok: 0, note: 'Delivery skill level ' + lv + '; all rewards have already been claimed' };
    let ok = 0;
    for (const l of targets) {
      if (run.stop) break;
      const s = dailyRspSeq;
      sendDaily(10217, pbVarint(1, l));
      const r = await waitDailyRsp(10218, s, 1500, run);
      if (r && r.ret === 0) { ok += 1; claimed.add(l); }
      await dailySleep(350, run);
    }
    return { ok, note: 'Delivery skill level ' + lv + ' : newly claimed ' + ok + '/' + targets.length + ' items' };
  }

  async function runDailyCodex(run) {
    const cands = [];
    for (const [subType, levels] of dailyCodexCache.entries()) {
      for (const [lvl, taken] of levels.entries()) if (!taken) cands.push({ subType, lvl });
    }
    if (!cands.length) {
      return { ok: 0, note: dailyCodexCache.size ? 'No collection rewards are available to claim' : 'Collection status not received (open the collection page once first)' };
    }
    cands.sort((a, b) => a.subType - b.subType || a.lvl - b.lvl);
    const capped = cands.slice(0, 80);
    let ok = 0;
    for (const c of capped) {
      if (run.stop) break;
      const s = dailyRspSeq;
      sendDaily(9214, Buffer.concat([pbVarint(1, c.subType), pbVarint(2, c.lvl)]));
      const r = await waitDailyRsp(9215, s, 1500, run);
      if (r && r.ret === 0) {
        ok += 1;
        const lvMap = dailyCodexCache.get(c.subType);
        if (lvMap) lvMap.set(c.lvl, true);
      }
      await dailySleep(350, run);
    }
    return { ok, note: 'Newly claimed ' + ok + '/' + capped.length + '  collection rewards' };
  }

  async function runDailyMarket(run) {
    const parts = [];
    const s1 = dailyRspSeq;
    sendDaily(1238, Buffer.alloc(0));
    const r1 = await waitDailyRsp(1239, s1, 1500, run);
    const ok1 = r1 && r1.ret === 0 ? 1 : 0;
    const r1Text = r1 ? String(r1.ret) : 'Timed out';
    parts.push('Daily Social Visit' + (ok1 ? 'Claimed' : 'Unavailable (' + r1Text + ')'));
    await dailySleep(450, run);
    if (!run.stop) {
      const s2 = dailyRspSeq;
      sendDaily(1242, Buffer.alloc(0));
      const r2 = await waitDailyRsp(1243, s2, 1500, run);
      const ok2 = r2 && r2.ret === 0 ? 1 : 0;
      const r2Text = r2 ? String(r2.ret) : 'Timed out';
      parts.push('Arrival Check-in' + (ok2 ? 'Claimed' : 'Unavailable (' + r2Text + ')'));
      return { ok: ok1 + ok2, note: parts.join(' · ') };
    }
    return { ok: ok1, note: parts.join(' · ') };
  }

  async function runDailyChef(run) {
    const lv = dailyChefLevelCache || 0;
    if (lv < 1) return { ok: 0, note: 'Cooking skill status was not received' };
    const maxL = Math.min(lv, 20);
    let ok = 0, tried = 0;
    for (let l = 1; l <= maxL && !run.stop; l += 1) {
      const s = dailyRspSeq;
      sendDaily(3937, pbVarint(1, l));
      const r = await waitDailyRsp(3938, s, 1500, run);
      tried += 1;
      if (r && r.ret === 0) ok += 1;
      await dailySleep(400, run);
    }
    return { ok, note: 'Cooking skill level ' + lv + ' : newly claimed ' + ok + '/' + tried + ' levels (the rest were already claimed or not achieved)' };
  }

  const DAILY_TEMPLATE_CMDS = {
    act: [11453, 11461, 11465, 11468],
    hab: [11605],
    wheel: [9855],
    season: [11163],
    tree: [8703],
    stall: [10005],
  };
  const DAILY_SOURCE_ORDER = ['act', 'lomi', 'market', 'chef', 'hab', 'wheel', 'codex', 'mail', 'season', 'tree', 'express', 'stall'];

  async function runDailyTemplateModule(key, run) {
    const cmds = DAILY_TEMPLATE_CMDS[key] || [];
    // Special: season tracker IDs from live 11162 with field number matched by sample value
    if (key === 'season' && cmds.length && dailySeasonIds.length) {
      const sset = dailyLearnedSamples.get(11163);
      if (sset && sset.size) {
        const sampleHex = [...sset][0];
        const sampleBuf = Buffer.from(sampleHex, 'hex');
        const sroot = parseDeep(sampleBuf);
        const sfields = rawFields(sampleBuf);
        let paramF = 0;
        for (const e of sroot) if (e.w === 0 && dailySeasonIds.includes(Number(e.v))) { paramF = e.f; break; }
        if (!paramF) { for (const e of sroot) if (e.w === 0) { paramF = e.f; break; } }
        if (paramF) {
          const baseParts = sfields.filter((e) => e.f !== paramF).map((e) => Buffer.from(e.raw));
          const ids = dailySeasonIds.slice(0, 20);
          let ok = 0;
          for (const tid of ids) {
            if (run.stop) break;
            const body = Buffer.concat([...baseParts, pbVarint(paramF, tid)]);
            const s = dailyRspSeq;
            sendDaily(11163, body);
            const r = await waitDailyRsp(11164, s, 1500, run);
            if (r && r.ret === 0) ok += 1;
            await dailySleep(350, run);
          }
          return { ok, note: 'Applied the current seasonal task list with ' + ids.length + ' Tracker IDs; successful: ' + ok + ' items' };
        }
      }
    }
    // Generic learned-template replay (bounded, paced, server validated)
    const samples = [];
    for (const c of cmds) {
      const set = dailyLearnedSamples.get(c);
      if (set) for (const hex of set) samples.push({ cmd: c, hex });
    }
    if (!samples.length) return { ok: 0, note: 'No template learned (claim this module reward manually once in-game; it will then be recorded and can be replayed)' };
    const capped = samples.slice(0, 8);
    let ok = 0;
    for (const s of capped) {
      if (run.stop) break;
      const s0 = dailyRspSeq;
      sendDaily(s.cmd, Buffer.from(s.hex, 'hex'));
      const r = await waitDailyRsp(s.cmd + 1, s0, 1500, run);
      if (r && r.ret === 0) ok += 1;
      await dailySleep(450, run);
    }
    return { ok, note: 'Template replay: ' + capped.length + ' samples; successful responses: ' + ok + ' (the server rejects rewards that have already been claimed)' };
  }

  const DAILY_BUILTIN = {
    lomi: runDailyLomi,
    mail: runDailyMail,
    express: runDailyExpress,
    codex: runDailyCodex,
    market: runDailyMarket,
    chef: runDailyChef,
  };
  const DAILY_LABELS_ZH = {
    act: 'Events Center', lomi: "Lomi's Footprints", market: 'Starlight Market', chef: 'Cooking Skill Level', hab: 'Planet Development', wheel: 'Lucky Wheel',
    codex: 'World Collection', mail: 'Mailbox', season: 'Seasonal Daily Tasks', tree: 'Planet Tree', express: 'Star Orders', stall: 'Stall Payments',
  };
  async function executeDailyClaim(keys) {
    if (dailyRun.running) return;
    dailyRun.running = true;
    dailyRun.stop = false;
    dailyRun.results = {};
    dailyRun.startedAt = Date.now();
    dailyRun.finishedAt = 0;
    const run = { stop: false, cancels: new Set() };
    activeDailyRun = run;
    try {
      const ordered = DAILY_SOURCE_ORDER.filter((k) => keys.includes(k));
      for (const key of ordered) {
        if (run.stop) { dailyRun.results[key] = { ok: 0, status: 'skip', note: 'Cancelled' }; continue; }
        dailyRun.results[key] = { ok: 0, status: 'running', note: 'Claiming...' };
        stateDirty = true;
        try {
          const fn = DAILY_BUILTIN[key] || ((r) => runDailyTemplateModule(key, r));
          const out = await fn(run);
          dailyRun.results[key] = { ok: out.ok || 0, status: run.stop ? 'skip' : 'done', note: out.note || '' };
        } catch (err) {
          dailyRun.results[key] = { ok: 0, status: 'error', note: 'Error: ' + (err && err.message ? err.message : String(err)) };
        }
        stateDirty = true;
        if (ordered.indexOf(key) < ordered.length - 1 && !run.stop) await dailySleep(1200, run); // Photon module gap
      }
    } finally {
      for (const cancel of [...run.cancels]) { try { cancel(); } catch { /* ignore */ } }
      run.cancels.clear();
      if (activeDailyRun === run) activeDailyRun = null;
      dailyRun.running = false;
      dailyRun.finishedAt = Date.now();
      stateDirty = true;
    }
  }
  function startDailyClaim(opts = {}) {
    if (opts && opts.forgetSamples) {
      dailyLearnedSamples.clear();
      stateDirty = true;
      return { ok: true, state: api.getDailyClaimState() };
    }
    if (dailyRun.running) return { ok: false, error: 'Daily reward claim is already running', state: api.getDailyClaimState() };
    // Optional sources contract: omitted means the 6 built-in modules; an array
    // must contain only known source keys (unknown entries are rejected, not dropped).
    let keys;
    if (opts.sources === undefined) keys = Object.keys(DAILY_BUILTIN);
    else if (!Array.isArray(opts.sources)) return { ok: false, error: 'sources must be an array of strings', state: api.getDailyClaimState() };
    else {
      const unknown = opts.sources.filter((k) => typeof k !== 'string' || !DAILY_SOURCE_ORDER.includes(k));
      if (unknown.length) return { ok: false, error: 'Unknown reward source: ' + unknown.map((x) => String(x)).join(', '), state: api.getDailyClaimState() };
      keys = [...new Set(opts.sources)];
    }
    if (!keys.length) return { ok: false, error: 'Select at least one reward source', state: api.getDailyClaimState() };
    executeDailyClaim(keys).catch(() => { dailyRun.running = false; });
    return { ok: true, state: api.getDailyClaimState() };
  }
  function stopDailyClaim() {
    if (activeDailyRun) {
      activeDailyRun.stop = true;
      for (const cancel of [...activeDailyRun.cancels]) { try { cancel(); } catch { /* ignore */ } }
      activeDailyRun.cancels.clear();
    }
    return api.getDailyClaimState();
  }
  // Shared mutable handle so stopDailyClaim always flips the active run object.
  
  // ---- Star events: 飞流星 (insect catch) / 漂流星 (pickup) ----------------
  // Pacing & per-target exponential backoff follow yoko008/Photon catch_star & loot_on.
  const starEvent = {
    catchShootingStar: false, pickDriftingStar: false, rangeM: 120,
    attempts: 0, caught: 0, picked: 0, refused: 0,
    pendCatch: new Map(), pendPick: new Map(), backOff: new Map(),
    nextCatchAt: 0, nextPickAt: 0, lastError: null,
  };
  const starBuildCatchBody = (guid) => {
    if (insectAttackTemplate) {
      const fields = rawFields(insectAttackTemplate);
      const parts = [];
      let hasF1 = false, hasF3 = false;
      for (const e of fields) {
        if (e.f === 1) { parts.push(playerGuid !== null ? pbVarint(1, playerGuid) : e.raw); hasF1 = true; }
        else if (e.f === 3) { parts.push(pbVarint(3, guid)); hasF3 = true; }
        else parts.push(e.raw);
      }
      if (!hasF1 && playerGuid !== null) parts.unshift(pbVarint(1, playerGuid));
      if (!hasF3) parts.push(pbVarint(3, guid));
      return Buffer.concat(parts);
    }
    return Buffer.concat([
      pbVarint(1, playerGuid), pbVarint(2, 236), pbVarint(3, guid), pbVarint(11, 1),
      pbMessage(14, [pbVarint(1, 889), pbVarint(2, 441), pbVarint(3, 1)]),
    ]);
  };
  const starLiveNodes = (category) => [...gatherNodes.values()].filter((n) => n.category === category);
  const starAllowed = (guid, now) => {
    const g = String(guid);
    const b = starEvent.backOff.get(g);
    if (b && b.until > now) return false;
    if (starEvent.pendCatch.has(g) || starEvent.pendPick.has(g)) return false;
    return true;
  };
  const starNoteTried = (guid, baseSec) => {
    const g = String(guid);
    const prev = starEvent.backOff.get(g) || { n: 0 };
    const n = Math.min(12, (prev.n || 0) + 1);
    const w = Math.min(30.0, baseSec * Math.pow(2, n - 1));
    starEvent.backOff.set(g, { n, until: Date.now() + Math.round(w * 1000) });
  };
  function starEventOnCatchAck(ret, objGuid) {
    if (!starEvent.pendCatch.size) return false;
    let key = objGuid !== null && objGuid !== undefined ? String(objGuid) : null;
    if (key && !starEvent.pendCatch.has(key)) return false;
    if (!key) key = starEvent.pendCatch.keys().next().value;
    starEvent.pendCatch.delete(key);
    const now = Date.now();
    if (ret === 0) {
      starEvent.caught += 1;
      gatherNodes.delete(key);
      starEvent.backOff.set(key, { n: 1, until: now + 3000 });
      dlog('capture', 'flying star caught guid=' + key);
    } else if (ret === 145) {
      starEvent.catchShootingStar = false;
      starEvent.lastError = 'stamina is 0 (retcode 145) - flying-star catch disabled';
      starEvent.refused += 1;
    } else {
      starEvent.refused += 1;
      const b = starEvent.backOff.get(key) || { n: 1 };
      starEvent.backOff.set(key, { n: b.n, until: Math.max(b.until || 0, now + 4000) });
      starEvent.lastError = 'flying-star catch rejected retcode ' + ret;
      dlog('capture', starEvent.lastError);
    }
    return true;
  }
  function starEventOnPickAck(ret, guid) {
    if (!starEvent.pendPick.size) return false;
    let key = guid !== null && guid !== undefined ? String(guid) : null;
    if (key && !starEvent.pendPick.has(key)) return false;
    if (!key) key = starEvent.pendPick.keys().next().value;
    starEvent.pendPick.delete(key);
    const now = Date.now();
    if (ret === 0) {
      starEvent.picked += 1;
      gatherNodes.delete(key);
      starEvent.backOff.set(key, { n: 1, until: now + 3000 });
      dlog('gather', 'drifting star picked guid=' + key);
    } else {
      starEvent.refused += 1;
      const b = starEvent.backOff.get(key) || { n: 1 };
      starEvent.backOff.set(key, { n: b.n, until: Math.max(b.until || 0, now + 4000) });
      starEvent.lastError = 'drifting-star pickup rejected retcode ' + ret;
    }
    return true;
  }
  function starEventOnRemoveBody(body) {
    if (!starEvent.pendCatch.size && !starEvent.pendPick.size) return;
    try {
      const root = parseDeep(body);
      for (const field of pfields(root, 1)) {
        if (!field.raw || !field.raw.length) continue;
        let pos = 0;
        while (pos < field.raw.length) {
          const v = readVarintBig(field.raw, pos);
          if (!v) break;
          pos = v.pos;
          const guid = v.value.toString();
          const now = Date.now();
          if (starEvent.pendCatch.delete(guid)) {
            starEvent.caught += 1;
            starEvent.backOff.set(guid, { n: 1, until: now + 3000 });
          }
          if (starEvent.pendPick.delete(guid)) {
            starEvent.picked += 1;
            starEvent.backOff.set(guid, { n: 1, until: now + 3000 });
          }
        }
      }
    } catch { /* ignore */ }
  }
  const starEventTick = () => {
    const now = Date.now();
    for (const [g, at] of starEvent.pendCatch) if (now - at > 1800) starEvent.pendCatch.delete(g);
    for (const [g, at] of starEvent.pendPick) if (now - at > 1800) starEvent.pendPick.delete(g);
    for (const [g, b] of starEvent.backOff) if (b.until < now - 60000) starEvent.backOff.delete(g);
    if (sceneLoadBusy(now)) return;
    const range = Number(starEvent.rangeM) > 0 ? Number(starEvent.rangeM) : 120;
    const inRange = (n) => {
      if (playerPos && n.x !== null && n.z !== null) return Math.hypot(n.x - playerPos.x, n.z - playerPos.z) <= range;
      return true;
    };
    const sorted = (cat) => starLiveNodes(cat).filter((n) => starAllowed(n.guid, now) && inRange(n)).sort((a, b) => distanceToCreature(a) - distanceToCreature(b));
    if (starEvent.catchShootingStar && now >= starEvent.nextCatchAt && playerGuid !== null) {
      starEvent.nextCatchAt = now + 450;
      for (const t of sorted('shooting-star').slice(0, 2)) {
        const r = injectCommand(125, starBuildCatchBody(t.guid));
        if (r) {
          starEvent.attempts += 1;
          starEvent.pendCatch.set(String(t.guid), now);
          starNoteTried(t.guid, 1.4);
          dlog('capture', 'sent flying-star catch guid=' + t.guid + ' tool=236');
        }
      }
    }
    if (starEvent.pickDriftingStar && now >= starEvent.nextPickAt && playerGuid !== null) {
      starEvent.nextPickAt = now + 300;
      for (const t of sorted('drifting-star').slice(0, 3)) {
        const body = Buffer.concat([pbVarint(1, BigInt(t.guid)), pbVarint(3, playerGuid)]);
        const r = injectCommand(943, body);
        if (r) {
          starEvent.pendPick.set(String(t.guid), now);
          starNoteTried(t.guid, 1.3);
          dlog('gather', 'sent drifting-star pickup guid=' + t.guid);
        }
      }
    }
  };
  const starEventState = () => ({
    catchShootingStar: starEvent.catchShootingStar,
    pickDriftingStar: starEvent.pickDriftingStar,
    rangeM: starEvent.rangeM,
    attempts: starEvent.attempts, caught: starEvent.caught, picked: starEvent.picked, refused: starEvent.refused,
    inFlightCatch: starEvent.pendCatch.size, inFlightPick: starEvent.pendPick.size,
    lastError: starEvent.lastError,
    flyingStarsLive: starLiveNodes('shooting-star').length,
    driftingStarsLive: starLiveNodes('drifting-star').length,
    hasInsectTemplate: !!insectAttackTemplate,
  });
  const setStarEvents = ({ catchShootingStar, pickDriftingStar, rangeM } = {}) => {
    if (typeof catchShootingStar === 'boolean') starEvent.catchShootingStar = catchShootingStar;
    if (typeof pickDriftingStar === 'boolean') starEvent.pickDriftingStar = pickDriftingStar;
    if (Number.isFinite(Number(rangeM))) starEvent.rangeM = Math.max(1, Math.min(500, Math.round(Number(rangeM))));
    starEvent.nextCatchAt = 0; starEvent.nextPickAt = 0;
    if (starEvent.catchShootingStar || starEvent.pickDriftingStar) starEvent.lastError = null;
    return starEventState();
  };

  const autoTimer = setInterval(() => {
    try {
      if (stealthHide && Date.now() - stealthHideAt > 6000) {
        dlog('sync', `stealth watchdog cleared hidden state after ${Date.now() - stealthHideAt}ms`, { phase: autoRefresh.phase, rapid: rapidSync.enabled });
        clearStealth('watchdog timeout');
      }
    } catch { /* ignore */ }
    try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
    try { autoGatherTick(); } catch (error) { autoGather.lastError = error.message; }
    try { toolJobTick(); } catch (error) { if (toolJob.active) toolJob.lastError = error.message; }
    try { starEventTick(); } catch (error) { starEvent.lastError = error.message; }
    try { autoWaterTick(); } catch (error) { autoWater.lastError = error.message; }
    try { autoEatTick(); } catch (error) { autoEat.lastError = error.message; }
    try { autoCookTick(); } catch (error) { autoCook.lastError = error.message; }
    try { autoSellTick(); } catch (error) { autoSell.lastError = error.message; }
    try { autoSellPeriodicTick(); } catch (error) { autoSellPeriodic.lastError = error.message; }
    try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
    try { autoRefreshTick(); } catch (error) { autoRefresh.lastError = error.message; }
    if (stateDirty && Date.now() - lastStateSave > 1500) saveState();
  }, 10);
  autoTimer.unref?.();

  const api = {
    onClientPacket(info) { handle('c2s', info); },
    onServerPacket(info) { handle('s2c', info); },
    snapshot() {
      syncStats();
      Object.assign(counters, semantic);
      semantic.creatures = creatures.size;
      counters.creatures = creatures.size;
      counters.sceneEntities = sceneEntities;
      if (playerUid !== null) counters.playerUid = playerUid;
      if (playerName !== null) counters.playerName = playerName;
      if (playerGuid !== null) counters.playerGuid = playerGuid.toString();
      counters.entities = entities.size;
      counters.staminaPoints = semantic.staminaPoints;
      counters.staminaLimit = semantic.staminaLimit;
      counters.staminaSource = semantic.staminaSource;
      const rg = resolveCurrentRegion();
      counters.region = rg.label;
      counters.regionId = rg.id;
      counters.regionTimeZone = rg.timeZone || '';
      counters.server = serverHost ? `${serverHost}:${serverPort ?? ''}` : null;
      counters.derivedK0 = derivedK0;
      counters.keySource = keySource;
      counters.keyLength = key ? key.length : 0;
      counters.manualKeyLock = manualKeyLock;
      counters.hasBootstrapKey = !!bootstrapKey;
      const { flows, ...rest } = counters; // relay owns `flows`
      return rest;
    },
    get recentFrames() { return recentFrames; },
    get entities() { return entities; },
    get creatures() { return creatures; },
    get events() { return eventLog; },
    get autoCaptureState() {
      return {
        enabled: autoCapture.enabled,
        skipOneStar: autoCapture.skipOneStar === true,
        intervalMs: autoCapture.intervalMs,
        paceMs: autoCapture.paceMs || 0,
        governorMs: autoCapture.governorMs,
        minGapMs: autoCapture.minGapMs,
        maxGapMs: autoCapture.maxGapMs,
        depth: autoCapture.depth,
        maxDepth: autoCapture.maxDepth,
        inFlight: autoCapture.pendings.size,
        rateLimited: autoCapture.rateLimited,
        captured: autoCapture.captured,
        failed: autoCapture.failed,
        attempts: autoCapture.attempts,
        currentTarget: autoCapture.pending && autoCapture.currentTarget
          ? { ...autoCapture.currentTarget, nameZh: nameZhOf(autoCapture.currentTarget.configId) || autoCapture.currentTarget.nameZh || null }
          : null,
        lastError: autoCapture.lastError,
        hasTemplate: !!attackTemplate,
      };
    },
    get autoEatState() {
      const foodCfg = autoEat.food && autoEat.food.configId !== undefined && autoEat.food.configId !== null
        ? Number(autoEat.food.configId) : null;
      const foods = foodsInBag();
      let knownFoods = foods.length;
      let preferredFoods = 0;
      if (foodCfg !== null) {
        for (const it of foods) if (Number(it.configId) === foodCfg) preferredFoods += 1;
      }
      return {
        enabled: autoEat.enabled,
        threshold: autoEat.threshold,
        failCount: autoEat.failCount || 0,
        offUntil: autoEat.offUntil || 0,
        fed: autoEat.fed,
        attempts: autoEat.attempts,
        food: autoEat.food,
        foodInfo: foodInfo(foodCfg),
        lastError: autoEat.lastError,
        staminaPoints: semantic.staminaPoints,
        staminaLimit: semantic.staminaLimit,
        staminaSource: semantic.staminaSource,
        hasTemplate: eatCmd !== null,
        eatCmd,
        knownFoods,
        preferredFoods,
        hasQuickFood: (() => { const slot0 = quickFoodSlots.get(0); return !!(slot0 && slot0.guid); })(),
        bagItems: itemBag.size,
        quickFoodSlots: quickFoodSlots.size,
      };
    },
    get autoCookState() {
      const learned = autoCook.cmd !== null && autoCook.recipeId !== null
        && autoCook.stoveGuid !== null && autoCook.ingredients.length > 0;
      const targetFoodConfigId = autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined
        ? Number(autoCook.outputConfigId)
        : null;
      return {
        enabled: autoCook.enabled,
        intervalMs: autoCook.intervalMs,
        attempts: autoCook.attempts,
        completed: autoCook.completed,
        failures: autoCook.failures,
        learned,
        mode: autoCook.mode,
        wireStyle: autoCook.wireStyle,
        cmd: autoCook.cmd,
        responseCmd: autoCook.responseCmd,
        recipeId: autoCook.recipeId,
        recipeInfo: foodInfo(autoCook.recipeId),
        stoveGuid: autoCook.stoveGuid,
        sceneId: autoCook.sceneId,
        currentSceneId: semantic.sceneId,
        stovePos: autoCook.stovePos,
        stoveDistance: (() => {
          if (!autoCook.stovePos || !playerPos || typeof playerPos.x !== 'number' || typeof playerPos.z !== 'number') return null;
          const dx = playerPos.x - autoCook.stovePos.x;
          const dz = playerPos.z - autoCook.stovePos.z;
          return Math.round(Math.sqrt(dx * dx + dz * dz) * 10) / 10;
        })(),
        isFreeMode: autoCook.isFreeMode,
        groups: autoCook.groups.map((g) => g.map((ing) => ({ ...ing }))),
        portionCount: autoCook.groups.length,
        ingredients: autoCook.ingredients.map((ing) => ({ ...ing })),
        ingredientCount: autoCook.ingredients.length,
        outputConfigId: autoCook.outputConfigId,
        outputCount: autoCook.outputCount,
        targetFoodConfigId,
        mealInfo: foodInfo(targetFoodConfigId),
        bagFoodCount: cookFoodInBag(targetFoodConfigId),
        learnedAt: autoCook.learnedAt,
        learnedFrom: autoCook.learnedFrom,
        pending: !!autoCook.pending,
        pendingMs: autoCook.pending ? Math.max(0, Date.now() - autoCook.pendingAt) : 0,
        lastError: autoCook.lastError,
        lastResultAt: autoCook.lastResultAt,
        lastResponseAt: autoCook.lastResponseAt,
        lastRetcode: autoCook.lastRetcode,
        bagItems: itemBag.size,
      };
    },
    get cookAnywhereState() {
      const now = Date.now();
      const p = cookAnywhere.pending;
      if (p && p.until && now > p.until) {
        cookAnywhere.pending = null;
        cookAnywhere.lastError = 'cook result timeout';
        cookAnywhere.last = {
          ok: false,
          recipeId: p.recipeId,
          foodConfigId: p.foodConfigId,
          quantity: p.quantity,
          detail: 'cook result timeout',
          at: now,
        };
        stateDirty = true;
      }
      const pend = cookAnywhere.pending;
      const last = cookAnywhere.last;
      return {
        pending: !!pend,
        pendingMs: pend ? now - pend.at : 0,
        pendingInfo: pend ? {
          recipeId: pend.recipeId,
          foodConfigId: pend.foodConfigId,
          foodInfo: foodInfo(pend.foodConfigId),
          quantity: pend.quantity,
          stoveGuid: pend.stoveGuid,
        } : null,
        attempts: cookAnywhere.attempts,
        completed: cookAnywhere.completed,
        last,
        lastFoodInfo: last ? foodInfo(last.resultFoodConfigId ?? last.foodConfigId) : null,
        lastError: cookAnywhere.lastError,
        hasStove: !!findCookStoveGuid(),
        stoveCount: cookStoves.size,
        learnedStoveGuid: autoCook.stoveGuid,
        autoUnstuck: {
          scheduled: !!autoUnstuckTimer,
          scheduledInMs: autoUnstuckTimer ? Math.max(0, autoUnstuck.scheduledAt - now) : 0,
          pending: autoUnstuck.pending,
          attempts: autoUnstuck.attempts,
          completed: autoUnstuck.completed,
          ok: autoUnstuck.ok,
          lastRetcode: autoUnstuck.lastRetcode,
          lastAt: autoUnstuck.lastAt,
          reason: autoUnstuck.reason,
          delayMs: AUTO_UNSTUCK_DELAY_MS,
          lastError: autoUnstuck.lastError,
        },
      };
    },
    cookAnywhere: (opts) => sendCookAnywhere(opts),
    get autoSellState() {
      const now = Date.now();
      const p = autoSell.pending;
      if (p && p.until && now > p.until) {
        // Timeout is finalized by autoSellTick; surface it immediately here.
        autoSell.pending = null;
        const cur = autoSell.current;
        autoSell.failedItems += 1;
        autoSell.consecutiveFailures += 1;
        const nm = cur ? cur.name : sellItemName(p.configId);
        autoSell.lastError = `sell response timeout (${nm})`;
        autoSell.last = { ok: false, guid: p.guid, configId: p.configId, name: nm, count: p.count, detail: autoSell.lastError, at: now };
        autoSell.current = null;
        if (autoSell.consecutiveFailures >= 3) finishAutoSell(false, `stopped after ${autoSell.consecutiveFailures} failures: ${autoSell.lastError}`);
        else autoSell.nextAt = now + autoSell.delayMs;
        stateDirty = true;
      }
      const cur = autoSell.current;
      const last = autoSell.last;
      return {
        running: autoSell.running,
        pending: !!autoSell.pending,
        pendingMs: autoSell.pending ? now - autoSell.pending.at : 0,
        current: cur ? {
          guid: cur.guid,
          configId: cur.configId,
          name: cur.name,
          nameZh: nameZhOf(cur.configId) || null,
          total: cur.total,
          sold: cur.sold,
          remaining: Math.max(0, cur.remaining),
          npcConfigId: cur.npcConfigId,
        } : null,
        queueLength: autoSell.queue.length,
        batchSize: autoSell.batchSize,
        delayMs: autoSell.delayMs,
        attempts: autoSell.attempts,
        batches: autoSell.batches,
        soldUnits: autoSell.soldUnits,
        completedItems: autoSell.completedItems,
        failedItems: autoSell.failedItems,
        skippedUnsellable: autoSell.skippedUnsellable,
        rejectedItems: autoSell.rejectedItems,
        periodicEnabled: autoSellPeriodic.enabled,
        periodicHours: autoSellPeriodic.hours,
        periodicNextAt: autoSellPeriodic.nextAt,
        periodicNextInMs: autoSellPeriodic.enabled && autoSellPeriodic.nextAt ? Math.max(0, autoSellPeriodic.nextAt - now) : 0,
        periodicLastRunAt: autoSellPeriodic.lastRunAt,
        periodicLastError: autoSellPeriodic.lastError,
        learnedNpcConfigId: autoSell.learnedNpcConfigId,
        learnedNpcName: autoSell.learnedNpcConfigId ? sellNpcLabel(autoSell.learnedNpcConfigId) : null,
        learnedNpcNameZh: autoSell.learnedNpcConfigId ? nameZhOf(autoSell.learnedNpcConfigId) : null,
        sceneNpcs: [...sellNpcs.entries()].map(([npcId, prices]) => ({
          npcConfigId: npcId,
          name: sellNpcLabel(npcId),
          nameZh: nameZhOf(npcId) || null,
          itemCount: prices ? prices.size : 0,
        })),
        hasNpc: sellNpcs.size > 0 || (autoSell.learnedNpcConfigId !== null && autoSell.learnedNpcConfigId !== undefined),
        last: last ? { ...last, nameZh: nameZhOf(last.configId) || last.nameZh || null } : null,
        lastDetail: last ? (last.detail || last.name || null) : null,
        lastError: autoSell.lastError,
        lastAt: autoSell.lastAt,
        bagItems: itemBag.size,
      };
    },
    autoSellAll: () => startAutoSellAll(),
    setAutoSellPeriodic: (opts) => setAutoSellPeriodic(opts || {}),
    get autoRefreshState() {
      const target = lastCreatureSceneId;
      const enter = target !== null ? pickEnterRequest(target) : null;
      return {
        enabled: autoRefresh.enabled,
        mode: autoRefresh.mode,
        delayMs: autoRefresh.delayMs,
        phase: autoRefresh.phase,
        attempts: autoRefresh.attempts,
        completed: autoRefresh.completed,
        failures: autoRefresh.failures,
        lastError: autoRefresh.lastError,
        lastAt: autoRefresh.lastAt,
        targetScene: target,
        auxScene: auxSceneId,
        hasEnter: !!enter,
        hasReturn: !!pickReturnRequest(target),
        hasResync: semantic.sceneId !== null && semantic.sceneId !== undefined,
        syncCmd: SAME_SCENE_SYNC_CMD,
      };
    },
    get rapidSyncState() {
      const scene = semantic.sceneId;
      return {
        enabled: rapidSync.enabled,
        intervalMs: rapidSync.intervalMs,
        sent: rapidSync.sent,
        completed: rapidSync.completed,
        failures: rapidSync.failures,
        waiting: !!rapidSync.waitingAt,
        lastAt: rapidSync.lastAt,
        lastError: rapidSync.lastError,
        sceneId: scene,
        hasSameScene: scene !== null && scene !== undefined,
        syncCmd: SAME_SCENE_SYNC_CMD,
      };
    },
    get debugState() {
      return {
        enabled: debugInfo.enabled,
        tracePackets: debugInfo.tracePackets,
        seq: debugInfo.seq,
        logs: debugInfo.logs,
        dropped: debugInfo.dropped,
        maxLogs: debugInfo.maxLogs,
        decisions: debugInfo.decisions,
        diagnostics: sceneDiagnostics(),
      };
    },
    setDebug({ enabled, tracePackets, clear } = {}) {
      if (typeof enabled === 'boolean') {
        const changed = debugInfo.enabled !== enabled;
        debugInfo.enabled = enabled;
        if (changed) {
          if (enabled) dlog('debug', 'debug mode enabled');
          // Keep recorded logs/decisions when turning debug mode OFF; only
          // the explicit Clear logs action wipes them.
          else if (DEBUG_LOG_FILE) {
            try { fs.appendFileSync(DEBUG_LOG_FILE, new Date().toISOString() + ' --- debug mode off; logs retained ---\n', 'utf8'); } catch { /* ignore */ }
          }
        }
      }
      if (typeof tracePackets === 'boolean') debugInfo.tracePackets = tracePackets;
      if (clear === true) {
        debugInfo.logs.length = 0;
        debugInfo.dropped = 0;
        debugInfo.seq = 0;
        if (DEBUG_LOG_FILE) { try { fs.writeFileSync(DEBUG_LOG_FILE, '', 'utf8'); } catch { /* ignore */ } }
      }
      stateDirty = true;
      return api.debugState;
    },
    clearDebugLogs() {
      debugInfo.logs.length = 0;
      debugInfo.dropped = 0;
      if (DEBUG_LOG_FILE) { try { fs.writeFileSync(DEBUG_LOG_FILE, '', 'utf8'); } catch { /* ignore */ } }
      return api.debugState;
    },
    onRelayEvent(msg, data) {
      dlog('relay', msg, data);
    },
    setRapidSync({ enabled, intervalMs } = {}) {
      if (typeof enabled === 'boolean') rapidSync.enabled = enabled;
      if (intervalMs !== undefined && Number.isFinite(Number(intervalMs))) {
        rapidSync.intervalMs = Math.max(0, Math.min(5000, Math.round(Number(intervalMs))));
      }
      if (rapidSync.enabled) {
        rapidSync.nextAt = 0;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        rapidSync.emptySince = 0;
        rapidSync.lastError = null;
        // Mutually exclusive with auto refresh; cancel any stuck phase so
        // rapid sync is never blocked by an old waiting_enter state.
        autoRefresh.enabled = false;
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
        autoRefresh.targetScene = null;
        pushEvent('sync', 'rapid 5001 sync enabled');
      } else {
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
      }
      stateDirty = true;
      return api.rapidSyncState;
    },
    triggerRapidSyncNow() {
      if (typeof onInject !== 'function') return { ...api.rapidSyncState, error: 'no injector' };
      if (sceneLoadBusy()) return { ...api.rapidSyncState, error: 'scene is still loading' };
      if (autoRefresh.phase !== 'idle') return { ...api.rapidSyncState, error: 'scene refresh busy' };
      rapidSync.waitingSeq = 0;
      rapidSync.waitingAt = 0;
      rapidSync.nextAt = 0;
      const ok = triggerRapidSync(Date.now());
      return { ...api.rapidSyncState, error: ok ? null : rapidSync.lastError };
    },
    setStarEvents,
    get starEventsState() { return starEventState(); },
    startDailyClaim: (opts) => startDailyClaim(opts || {}),
    stopDailyClaim: () => stopDailyClaim(),
    getDailyClaimState: () => {
      const sources = DAILY_SOURCE_ORDER.map((k) => {
        const learnedSamples = (DAILY_TEMPLATE_CMDS[k] || []).reduce((n, c) => n + (dailyLearnedSamples.get(c) ? dailyLearnedSamples.get(c).size : 0), 0);
        return {
          key: k, label: DAILY_LABELS_ZH[k] || k, builtin: !!DAILY_BUILTIN[k], learnedSamples,
          ready: !!DAILY_BUILTIN[k] || learnedSamples > 0,
          result: dailyRun.results[k] || null,
        };
      });
      const currentKey = Object.keys(dailyRun.results).find((k) => dailyRun.results[k] && dailyRun.results[k].status === 'running') || '';
      return {
        running: dailyRun.running,
        current: currentKey,
        currentLabel: DAILY_LABELS_ZH[currentKey] || '',
        startedAt: dailyRun.startedAt,
        finishedAt: dailyRun.finishedAt,
        sources,
        stateSummary: {
          codexSubTypes: dailyCodexCache.size,
          chefLevel: dailyChefLevelCache || null,
          expressLevel: dailyExpressCache ? dailyExpressCache.level : null,
          mailCached: dailyMailMap.size,
          seasonTrackers: dailySeasonIds.length,
        },
      };
    },
    startChopJob: (opts) => startToolJob('chop', opts || {}),
    stopChopJob: () => stopToolJob('chop'),
    startMiningJob: (opts) => startToolJob('mine', opts || {}),
    stopMiningJob: () => stopToolJob('mine'),
    get autoChopState() { return toolJobState('chop'); },
    get autoMiningState() { return toolJobState('mine'); },
    setAutoCapture({ enabled, intervalMs, governorMs, depth, skipOneStar } = {}) {
      if (typeof enabled === 'boolean') autoCapture.enabled = enabled;
      if (typeof skipOneStar === 'boolean') autoCapture.skipOneStar = skipOneStar;
      if (Number.isFinite(Number(intervalMs))) {
        autoCapture.intervalMs = Math.max(10, Math.min(15000, Math.round(Number(intervalMs))));
      }
      if (Number.isFinite(Number(governorMs))) {
        autoCapture.governorMs = Math.max(autoCapture.minGapMs, Math.min(autoCapture.maxGapMs, Math.round(Number(governorMs))));
      }
      if (Number.isFinite(Number(depth))) {
        autoCapture.depth = Math.max(1, Math.min(autoCapture.maxDepth, Math.round(Number(depth))));
      }
      if (autoCapture.enabled) { autoCapture.nextAt = 0; autoCapture.lastError = null; }
      return api.autoCaptureState;
    },
    fastTravelTo(pointId) {
      const key = Number(pointId);
      const rec = fastTravel.points.get(key);
      if (!rec) return { ok: false, error: 'unknown fast-travel point ' + key };
      const now = Date.now();
      if (sceneLoadBusy(now)) return { ok: false, error: 'scene is loading, try again in a moment' };
      if (typeof onInject !== 'function') return { ok: false, error: 'no injector' };
      // A teleport supersedes any in-flight scene refresh cycle.
      if (autoRefresh.phase !== 'idle') {
        dlog('refresh', `refresh phase '${autoRefresh.phase}' reset by fast travel to point ${key}`);
        autoRefresh.phase = 'idle';
        autoRefresh.phaseAt = now;
      }
      clearAllCapturePending();
      const body = Buffer.from(rec.bodyHex, 'hex');
      injectCommand(902, body);
      pushEvent('travel', `fast travel to ${rec.label || 'point ' + rec.pointId}${rec.sceneId !== null ? ' (scene ' + rec.sceneId + ')' : ''}`);
      dlog('travel', `injected 902 point ${rec.pointId} body=${rec.bodyHex}`);
      return { ok: true, pointId: rec.pointId, label: rec.label, sceneId: rec.sceneId };
    },
    setFastTravelLabel(pointId, label) {
      const rec = fastTravel.points.get(Number(pointId));
      if (!rec) return null;
      rec.label = String(label || '').slice(0, 40);
      stateDirty = true;
      return { pointId: rec.pointId, label: rec.label };
    },
    deleteFastTravelPoint(pointId) {
      const key = Number(pointId);
      const rec = fastTravel.points.get(key);
      if (!rec) return { ok: false, error: 'unknown fast-travel point ' + key };
      fastTravel.points.delete(key);
      if (fastTravel.lastPointId === key) fastTravel.lastPointId = null;
      stateDirty = true;
      dlog('travel', `deleted fast-travel point ${key}${rec.label ? ' (' + rec.label + ')' : ''}`);
      return { ok: true, pointId: key };
    },
    get fastTravelState() {
      return {
        points: [...fastTravel.points.values()]
          .sort((a, b) => (a.label || '\uffff' + a.pointId).localeCompare(b.label || '\uffff' + b.pointId))
          .map((p) => ({
            pointId: p.pointId, pointGuid: p.pointGuid, label: p.label,
            sceneId: p.sceneId, count: p.count, lastAt: p.lastAt,
          })),
      };
    },
    setAutoGather({ enabled, drops, shells, trees, plants, minerals, chests, rangeM, swingMs, forget } = {}) {
      if (forget === true) {
        autoGather.actions.clear();
        autoGather.verbatim.clear();
        autoGather.pending = null;
        autoGather.lastError = null;
        autoGather.picked = 0;
        autoGather.chopped = 0;
        autoGather.harvested = 0;
        autoGather.failed = 0;
        autoGather.attempts = 0;
        autoGather.paceMs = 0;
        stateDirty = true;
        pushGatherLog({ ok: true, status: 'notice', name: 'auto gather', detail: 'forgot learned actions + reset stats' });
      }
      if (typeof enabled === 'boolean') {
        if (autoGather.enabled && !enabled) autoGather.pending = null;
        autoGather.enabled = enabled;
      }
      for (const [k, v] of Object.entries({ drops, shells, trees, plants, minerals, chests })) {
        if (typeof v === 'boolean') autoGather[k] = v;
      }
      if (Number.isFinite(Number(rangeM))) autoGather.rangeM = Math.max(0, Math.min(500, Math.round(Number(rangeM))));
      if (Number.isFinite(Number(swingMs))) autoGather.swingMs = Math.max(120, Math.min(2000, Math.round(Number(swingMs))));
      if (autoGather.enabled) { autoGather.nextAt = 0; autoGather.lastError = null; }
      return api.autoGatherState;
    },
    startGatherLearn(category) {
      const cat = String(category || '');
      if (!['drop', 'shell', 'plant', 'tree', 'mineral', 'chest', 'water'].includes(cat)) {
        return { ok: false, error: 'unknown learn category' };
      }
      autoGather.learn = { category: cat, at: Date.now(), done: null, error: null };
      autoGather.lastError = null;
      autoWater.lastError = null;
      pushGatherLog({ ok: true, status: 'learn-arm', name: cat, guid: '', detail: `waiting for one manual ${cat} action` });
      return { ok: true, learn: api.gatherLearnState };
    },
    cancelGatherLearn() {
      autoGather.learn = { category: null, at: 0, done: null, error: null };
      return api.gatherLearnState;
    },
    get gatherLearnState() {
      return {
        category: autoGather.learn.category,
        at: autoGather.learn.at,
        done: autoGather.learn.done,
      };
    },
    get autoGatherState() {
      const counts = {};
      for (const node of gatherNodes.values()) counts[node.category] = (counts[node.category] || 0) + 1;
      const templates = [];
      for (const list of autoGather.actions.values()) {
        for (const t of list) templates.push({
          cmd: t.cmd, cmdName: cmdName(t.cmd), category: t.category, at: t.at,
          slot: t.sig ? t.sig.slot : null, wins: t.wins, losses: t.losses,
        });
      }
      const pg = autoGather.pending;
      return {
        enabled: autoGather.enabled,
        drops: autoGather.drops,
        shells: autoGather.shells,
        trees: autoGather.trees,
        plants: autoGather.plants,
        minerals: autoGather.minerals,
        chests: autoGather.chests,
        rangeM: autoGather.rangeM,
        swingMs: autoGather.swingMs,
        paceMs: autoGather.paceMs || 0,
        picked: autoGather.picked,
        chopped: autoGather.chopped,
        harvested: autoGather.harvested,
        failed: autoGather.failed,
        attempts: autoGather.attempts,
        nodeCounts: counts,
        templates,
        learnedCategories: [...autoGather.actions.keys()],
        verbatimCount: autoGather.verbatim.size,
        learn: api.gatherLearnState,
        pending: pg ? { cmd: pg.cmd, guid: pg.guid, name: pg.name, category: pg.category, swings: pg.swings, acked: pg.acked } : null,
        lastError: autoGather.lastError,
        log: gatherLog.slice(-14).reverse(),
      };
    },
    setAutoWater({ enabled, rangeM, batch, intervalMs, forget } = {}) {
      if (forget === true) {
        autoWater.itemGuid = null;
        autoWater.itemNum = 1;
        autoWater.templateHex = null;
        autoWater.learnedAt = 0;
        autoWater.pending = null;
        autoWater.lastError = null;
        stateDirty = true;
        pushGatherLog({ ok: true, status: 'notice', name: 'auto water', detail: 'forgot watering action' });
      }
      if (typeof enabled === 'boolean') {
        if (autoWater.enabled && !enabled) autoWater.pending = null;
        autoWater.enabled = enabled;
      }
      if (Number.isFinite(Number(rangeM))) autoWater.rangeM = Math.max(1, Math.min(60, Math.round(Number(rangeM))));
      if (Number.isFinite(Number(batch))) autoWater.batch = Math.max(1, Math.min(30, Math.round(Number(batch))));
      if (Number.isFinite(Number(intervalMs))) autoWater.intervalMs = Math.max(120, Math.min(5000, Math.round(Number(intervalMs))));
      if (autoWater.enabled) {
        autoWater.nextAt = 0;
        if (!autoWater.itemGuid) autoWater.lastError = 'water one flower manually once to learn the watering action';
        else autoWater.lastError = null;
      }
      return api.autoWaterState;
    },
    get autoWaterState() {
      const now = Date.now();
      let candidates = 0;
      for (const n of gatherNodes.values()) {
        if (n.category !== 'plant' || !n.flower || n.flower.watered !== false) continue;
        if (distanceToNode(n) <= (autoWater.rangeM || 8)) candidates += 1;
      }
      const pw = autoWater.pending;
      return {
        enabled: autoWater.enabled,
        rangeM: autoWater.rangeM,
        batch: autoWater.batch,
        intervalMs: autoWater.intervalMs,
        learned: !!autoWater.itemGuid && !!autoWater.templateHex,
        learnedAt: autoWater.learnedAt,
        itemGuid: autoWater.itemGuid,
        attempts: autoWater.attempts,
        watered: autoWater.watered,
        failed: autoWater.failed,
        candidates,
        pending: pw ? { count: pw.guids.length, at: pw.at, ageMs: now - pw.at } : null,
        lastError: autoWater.lastError,
      };
    },
    setAutoEat({ enabled, threshold } = {}) {
      if (Number.isFinite(Number(threshold))) autoEat.threshold = Math.max(0, Math.min(50, Number(threshold)));
      if (typeof enabled === 'boolean') autoEat.enabled = enabled;
      if (autoEat.enabled) {
        autoEat.nextAt = 0; autoEat.lastError = null;
        autoEat.offUntil = 0; autoEat.failCount = 0;
        autoEat.pendingUntil = 0; autoEat.pendingGuid = null;
      }
      return api.autoEatState;
    },
    setAutoCook({ enabled, intervalMs, forget } = {}) {
      if (forget === true) {
        autoCook.cmd = null;
        autoCook.mode = 'batch';
        autoCook.wireStyle = 'grouped';
        autoCook.recipeId = null;
        autoCook.stoveGuid = null;
        autoCook.sceneId = null;
        autoCook.stovePos = null;
        autoCook.groups = [];
        autoCook.ingredients = [];
        autoCook.outputConfigId = null;
        autoCook.outputCount = 0;
        autoCook.templateHex = null;
        autoCook.learnedAt = 0;
        autoCook.learnedFrom = null;
        autoCook.pending = null;
        autoCook.pendingAt = 0;
        autoCook.pendingUntil = 0;
        autoCook.nextAt = 0;
        autoCook.lastError = null;
        pushEvent('cook', 'forgot learned cook recipe');
      }
      if (typeof enabled === 'boolean') autoCook.enabled = enabled;
      if (intervalMs !== undefined && Number.isFinite(Number(intervalMs))) {
        autoCook.intervalMs = Math.max(200, Math.min(15000, Math.round(Number(intervalMs))));
      }
      if (autoCook.enabled) {
        if (autoCook.cmd === null || autoCook.recipeId === null) {
          autoCook.lastError = 'cook one dish manually once to learn the recipe request';
        } else {
          autoCook.nextAt = 0;
          autoCook.lastError = null;
        }
        if (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined) {
          if (!autoEat.food || autoEat.food.configId !== autoCook.outputConfigId) {
            autoEat.food = { ...(autoEat.food || {}), guid: null, configId: autoCook.outputConfigId };
          }
        }
      }
      stateDirty = true;
      return api.autoCookState;
    },
    setAutoRefresh({ enabled, mode, delayMs } = {}) {
      if (typeof enabled === 'boolean') autoRefresh.enabled = enabled;
      if (enabled === true && rapidSync.enabled) {
        rapidSync.enabled = false;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
      }
      if (mode === 'switch' || mode === 'resync') autoRefresh.mode = mode;
      if (delayMs !== undefined && Number.isFinite(Number(delayMs))) {
        autoRefresh.delayMs = Math.max(500, Math.min(15000, Math.round(Number(delayMs))));
        autoRefresh.emptySince = 0;
      }
      if (!autoRefresh.enabled) {
        autoRefresh.emptySince = 0;
        autoRefresh.nextAt = 0;
        // A disabled refresh must never leave a stale phase behind: the
        // capture/gather engines treat phase != idle as "busy".
        autoRefresh.phase = 'idle';
        autoRefresh.targetScene = null;
        autoRefresh.phaseAt = 0;
      } else {
        autoRefresh.nextAt = 0;
        autoRefresh.lastError = null;
      }
      stateDirty = true;
      return api.autoRefreshState;
    },
    refreshSceneNow(opts = {}) {
      if (autoRefresh.phase !== 'idle') return { ...api.autoRefreshState, busy: true };
      if (sceneLoadBusy()) return { ...api.autoRefreshState, error: 'scene is still loading' };
      if (typeof onInject !== 'function') return { ...api.autoRefreshState, error: 'no injector' };
      const scene = semantic.sceneId;
      const target = lastCreatureSceneId;
      if (scene === null || target === null) return { ...api.autoRefreshState, error: 'scene not known yet' };
      const now = Date.now();
      if (scene !== target) {
        const body = pickReturnRequest(target);
        if (!body) return { ...api.autoRefreshState, error: 'no return request for scene' };
        autoRefresh.resyncSeq = sceneLoadSeq;
        injectCommand(902, body);
        autoRefresh.targetScene = target;
        autoRefresh.phase = 'waiting_return';
        autoRefresh.phaseAt = now;
        autoRefresh.attempts += 1;
        pushEvent('refresh', `returning from scene ${scene} to ${target}`);
        return api.autoRefreshState;
      }
      const requested = opts && (opts.mode === 'resync' || opts.mode === 'switch') ? opts.mode : autoRefresh.mode;
      let started = false;
      if (requested === 'resync') {
        started = startResyncRefresh(now, target, 'manual');
        if (!started) started = startSwitchRefresh(now, target, 'same-scene body unavailable, using aux scene');
      } else {
        started = startSwitchRefresh(now, target, 'manual');
      }
      if (!started) return { ...api.autoRefreshState, error: 'no scene refresh request learned yet' };
      return api.autoRefreshState;
    },
    getCaptureLog() {
      return captureLog.slice();
    },
    captureOnce,
    getCreatures() {
      return [...creatures.values()].map((c) => {
        const info = creatureInfo(c.configId);
        return {
          guid: c.guid, configId: c.configId, type: c.type, kind: c.kind, name: c.name, nameZh: (info && info.nameZh) || nameZhOf(c.configId) || null,
          rarity: info && info.rarity ? info.rarity : null,
          x: c.x, y: c.y, z: c.z, yaw: c.yaw, plane: c.plane,
          distance: Number.isFinite(distanceToCreature(c)) ? distanceToCreature(c) : null,
        };
      });
    },
    getRadar({ radius = 60 } = {}) {
      let px = playerPos ? playerPos.x : null;
      let pz = playerPos ? playerPos.z : null;
      if (playerEntityId !== null) {
        const pe = entities.get(String(playerEntityId));
        if (pe && typeof pe.x === 'number' && typeof pe.z === 'number') { px = pe.x; pz = pe.z; }
      }
      const now = Date.now();
      const points = [];
      const seenIds = new Set();
      for (const c of creatures.values()) {
        if (c.x === null || c.z === null) continue;
        seenIds.add(c.guid);
        points.push({
          id: c.guid, x: c.x, y: c.y, z: c.z, kind: c.kind, name: c.name, nameZh: nameZhOf(c.configId) || null,
          configId: c.configId, creature: true,
        });
      }
      for (const e of entities.values()) {
        if (e.id === playerEntityId || e.x === null || e.z === null) continue;
        if (seenIds.has(e.id)) continue;
        if (now - e.lastSeen > 120000) continue;
        points.push({ id: e.id, x: e.x, y: e.y, z: e.z, yaw: e.yaw, kind: e.kind, name: e.name });
      }
      return { radius, player: px === null ? null : { x: px, z: pz }, points };
    },
    get playerState() { return { uid: playerUid, name: playerName, pos: playerPos, entityId: playerEntityId, guid: playerGuid ? playerGuid.toString() : null }; },
    get regionState() {
      const rg = resolveCurrentRegion();
      return { ...rg, serverHost, serverPort };
    },
    setKey(nextKey, source) {
      // Guard: while manual key lock is active, only explicit 'manual' updates apply.
      if (manualKeyLock && source !== 'manual') return false;
      key = nextKey && nextKey.length ? Buffer.from(nextKey) : null;
      keySource = key ? (source || 'manual') : 'none';
      // New game connection (or relaunch): do not touch scene traffic until we
      // see real in-world traffic from this session.
      liveInWorld = false;
      clientSceneIntentAt = 0;
      clearStealth('key updated');
      rapidSync.waitingSeq = 0;
      rapidSync.waitingAt = 0;
      rapidSync.nextAt = 0;
      rapidSync.emptySince = 0;
      if (autoRefresh.phase === 'waiting_resync') {
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
      }
      stateDirty = true;
      return true;
    },
    get keyState() { return { source: keySource, length: key ? key.length : 0, manual: manualKeyLock }; },
    setManualKeyLock(v) { manualKeyLock = v === true; stateDirty = true; return api.keyState; },
    xorOut(buf) { return key ? xorKeystream(buf, key) : buf; },
    applySceneBody(body) { try { applySceneData(body); return creatures.size; } catch (error) { log(`[decoder] applySceneBody failed: ${error.message}`); return -1; } },
    nextClientSn() { return streams.c2s.nextSn; },
    isSceneLoadingNow() { return sceneLoadBusy(); },
    isStealthHideNow() { return stealthHide; },
    peekServerCmd(data) {
      try {
        if (!data || data.length < 4) return null;
        const head = key ? xorKeystream(data.subarray(0, Math.min(data.length, 12)), key) : data.subarray(0, Math.min(data.length, 12));
        if (head.length < 4 || head.readUInt16LE(0) !== FRAME_HEAD_MAGIC) return null;
        return head.readUInt16BE(2);
      } catch { return null; }
    },
    harmlessWireFrame() {
      const head = buildHead({ rpcId: 0, clientSequenceId: 0, sentMs: Date.now() });
      // Empty SceneEntityRemoveNotify (5017): a valid s2c notify that removes
      // nothing, used to replace hidden scene packets without leaving KCP sn gaps.
      const frame = buildFrame(5017, head, Buffer.alloc(0));
      return key ? xorKeystream(frame, key) : frame;
    },
    consumeSuppressServerFrame() { const v = suppressServerPacket; suppressServerPacket = false; return v; },
    allowInjectWhileSceneLoading() { return allowInjectDuringSceneLoad; },
    injectRaw(cmdId, body, opts = {}) {
      if (typeof onInject !== 'function') return null;
      headState.rpcId += 1;
      headState.clientSequenceId += 1;
      const rpcId = headState.rpcId;
      const head = buildHead({
        rpcId: opts.noRpcId ? null : rpcId,
        clientSequenceId: headState.clientSequenceId,
        sentMs: Date.now(),
      });
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'base64');
      const frame = buildFrame(Number(cmdId), head, buf);
      onInject(frame);
      return { cmdId: Number(cmdId), rpcId, bytes: frame.length };
    },
    getKey() { return key; },
    registerCommand(cmdId, schema) { commandSchemas.set(Number(cmdId), schema); },
    get counters() { return counters; },
    // exposed for tests / tools
    _internals: { readLocation, resolveEntityCfg, buildAttackBody },
  };
  return api;
}

export default createDecoder;
