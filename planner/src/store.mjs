// Async route package store supporting Upstash Redis (Vercel serverless) and local JSON file (dev/test).
// Guarantees CSPRNG 6-char codes (no sequential IDs), 24h TTL, explicit 410 expiry detection,
// immediate deletion, distributed rate limiting, and Production/Preview key-namespace isolation.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Redis } from "@upstash/redis";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
const CODE_LEN = 6;
export const DEFAULT_TTL_SEC = 24 * 3600;
export const PAIR_CODE_TTL_SEC = 600; // 10 min
export const INBOX_TTL_SEC = 24 * 3600; // 24 h
const WATCH_RECORD_TTL_SEC = 90 * 24 * 3600; // 90d rolling TTL
const EXPIRED_GRACE_SEC = 24 * 3600; // keep expired entries 24h past expiresAt so API can return 410
const FAULT_TTL_SEC = 300;

export class StoreConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "StoreConfigError";
    this.status = 503;
  }
}

function randomCode() {
  const bytes = crypto.randomBytes(CODE_LEN);
  let code = "";
  for (let i = 0; i < CODE_LEN; i++) {
    code += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return code;
}

function sanitizePrefix(raw) {
  const cleaned = String(raw || "local").replace(/[^a-zA-Z0-9_-]/g, "");
  return cleaned || "local";
}

function hashIp(ip) {
  return crypto.createHash("sha256").update(String(ip || "unknown")).digest("hex").slice(0, 16);
}

export function sha256Hex(raw) {
  return crypto.createHash("sha256").update(String(raw || "")).digest("hex");
}

function randomToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function randomWatchId() {
  return crypto.randomBytes(12).toString("hex");
}

export function defaultWatchLabel(watchId) {
  const short = String(watchId || "0000").replace(/[^a-fA-F0-9]/g, "").slice(0, 4).toUpperCase();
  return `FR255-${short || "0000"}`;
}

export function sanitizeWatchLabel(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.length > 32) return null;
  return cleaned;
}

function hashesEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export class FileRouteStore {
  constructor(dataDir, { prefix = "local" } = {}) {
    this.kind = "file";
    this.prefix = sanitizePrefix(prefix);
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, "routes.json");
    this.inboxFilePath = path.join(dataDir, "inbox.json");
    this.routes = new Map();
    this.pairCodes = new Map();
    this.watches = new Map();
    this.watchTokIdx = new Map();
    this.senderTokIdx = new Map();
    this.inboxes = new Map();
    this.inboxPkgs = new Map();
    this.rateBuckets = new Map();
    this.corruptFaults = new Map();
    this.cacheEntries = new Map();
    this.delayMs = 0;
    this._load();
    this._loadInbox();
  }

  _loadInbox() {
    try {
      if (!fs.existsSync(this.inboxFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.inboxFilePath, "utf8"));
      for (const [k, v] of Object.entries(raw.pairCodes || {})) this.pairCodes.set(k, v);
      for (const [k, v] of Object.entries(raw.watches || {})) this.watches.set(k, v);
      for (const [k, v] of Object.entries(raw.watchTokIdx || {})) this.watchTokIdx.set(k, v);
      for (const [k, v] of Object.entries(raw.senderTokIdx || {})) this.senderTokIdx.set(k, v);
      for (const [k, v] of Object.entries(raw.inboxes || {})) this.inboxes.set(k, v);
      for (const [k, v] of Object.entries(raw.inboxPkgs || {})) this.inboxPkgs.set(k, v);
    } catch {
      this.pairCodes.clear();
      this.watches.clear();
      this.watchTokIdx.clear();
      this.senderTokIdx.clear();
      this.inboxes.clear();
      this.inboxPkgs.clear();
    }
  }

  _saveInbox() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const obj = {
      pairCodes: Object.fromEntries(this.pairCodes.entries()),
      watches: Object.fromEntries(this.watches.entries()),
      watchTokIdx: Object.fromEntries(this.watchTokIdx.entries()),
      senderTokIdx: Object.fromEntries(this.senderTokIdx.entries()),
      inboxes: Object.fromEntries(this.inboxes.entries()),
      inboxPkgs: Object.fromEntries(this.inboxPkgs.entries()),
    };
    fs.writeFileSync(this.inboxFilePath, JSON.stringify(obj, null, 2), "utf8");
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      for (const [code, pkg] of Object.entries(raw)) {
        this.routes.set(code, pkg);
      }
    } catch {
      this.routes.clear();
    }
  }

  _save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const obj = Object.fromEntries(this.routes.entries());
    fs.writeFileSync(this.filePath, JSON.stringify(obj, null, 2), "utf8");
  }

  async generateCode() {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = randomCode();
      if (!this.routes.has(code)) return code;
    }
    throw new Error("Unable to generate unique route code");
  }

  async create(pkg, ttlSec = DEFAULT_TTL_SEC) {
    const code = pkg.code ? String(pkg.code).trim().toUpperCase() : await this.generateCode();
    const now = Math.floor(Date.now() / 1000);
    const entry = {
      ...pkg,
      code,
      createdAt: now,
      expiresAt: pkg.expiresAt ?? now + ttlSec,
    };
    this.routes.set(code, entry);
    this._save();
    return entry;
  }

  async get(rawCode) {
    const code = String(rawCode || "").trim().toUpperCase();
    if (!code) return { status: "not_found" };
    const entry = this.routes.get(code);
    if (!entry) return { status: "not_found" };
    const now = Math.floor(Date.now() / 1000);
    if (entry.expiresAt <= now) return { status: "expired" };
    return { status: "ok", pkg: entry };
  }

  async delete(rawCode) {
    const code = String(rawCode || "").trim().toUpperCase();
    const existed = this.routes.delete(code);
    if (existed) this._save();
    return existed;
  }

  async allowRate(ip, bucket, maxPerMin) {
    const key = `${this.prefix}:${bucket}:${hashIp(ip)}`;
    const now = Date.now();
    const arr = (this.rateBuckets.get(key) || []).filter((t) => now - t < 60_000);
    if (arr.length >= maxPerMin) return false;
    arr.push(now);
    this.rateBuckets.set(key, arr);
    return true;
  }

  async setCorruptFault(key, count = 1) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    this.corruptFaults.set(key, n);
    return n;
  }

  async consumeCorruptFault(key) {
    const rem = this.corruptFaults.get(key) || 0;
    if (rem <= 0) return false;
    if (rem <= 1) this.corruptFaults.delete(key);
    else this.corruptFaults.set(key, rem - 1);
    return true;
  }

  async setDelayMs(ms) {
    this.delayMs = Math.max(0, Math.min(3000, Number(ms) || 0));
    return this.delayMs;
  }

  async getDelayMs() {
    return this.delayMs;
  }

  async clearFaults() {
    this.corruptFaults.clear();
    this.delayMs = 0;
  }

  async getCache(key) {
    const k = String(key || "");
    const entry = this.cacheEntries.get(k);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.cacheEntries.delete(k);
      return null;
    }
    return entry.value;
  }

  async setCache(key, value, ttlSec = 900) {
    const k = String(key || "");
    const ttlMs = Math.max(1000, Number(ttlSec) * 1000);
    if (this.cacheEntries.size > 250) {
      const oldest = this.cacheEntries.keys().next().value;
      if (oldest !== undefined) this.cacheEntries.delete(oldest);
    }
    this.cacheEntries.set(k, { value, expiresAt: Date.now() + ttlMs });
    return true;
  }

  // --- Pairing & Route Inbox (Mốc 4, isolated from 6-char routes.json) ---

  async startPairing(ttlSec = PAIR_CODE_TTL_SEC) {
    let pairCode = randomCode();
    for (let i = 0; i < 20 && this.pairCodes.has(pairCode); i++) {
      pairCode = randomCode();
    }
    const watchId = randomWatchId();
    const watchLabel = defaultWatchLabel(watchId);
    const watchToken = randomToken();
    const watchTokenHash = sha256Hex(watchToken);
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + ttlSec;

    this.pairCodes.set(pairCode, { watchId, expiresAt });
    this.watches.set(watchId, {
      watchId,
      watchLabel,
      watchTokenHash,
      senderTokenHash: null,
      paired: false,
      createdAt: now,
      pairedAt: null,
      version: 0,
    });
    this.watchTokIdx.set(watchTokenHash, watchId);
    this._saveInbox();
    return { pairCode, watchId, watchLabel, watchToken, expiresAt };
  }

  async claimPairing(rawPairCode) {
    const code = String(rawPairCode || "").trim().toUpperCase();
    if (!code) return null;
    const entry = this.pairCodes.get(code);
    if (!entry) return null;
    this.pairCodes.delete(code); // single-use
    const now = Math.floor(Date.now() / 1000);
    if (entry.expiresAt <= now) {
      this._saveInbox();
      return null;
    }
    const watch = this.watches.get(entry.watchId);
    if (!watch) {
      this._saveInbox();
      return null;
    }
    if (watch.senderTokenHash) {
      this.senderTokIdx.delete(watch.senderTokenHash);
    }
    const senderToken = randomToken();
    const senderTokenHash = sha256Hex(senderToken);
    watch.senderTokenHash = senderTokenHash;
    watch.paired = true;
    watch.pairedAt = now;
    if (!watch.watchLabel) {
      watch.watchLabel = defaultWatchLabel(watch.watchId);
    }
    this.watches.set(watch.watchId, watch);
    this.senderTokIdx.set(senderTokenHash, watch.watchId);
    this._saveInbox();
    return { watchId: watch.watchId, watchLabel: watch.watchLabel, senderToken, pairedAt: now };
  }

  async setWatchLabel(watchId, rawLabel) {
    const label = sanitizeWatchLabel(rawLabel);
    if (!label) return null;
    const watch = this.watches.get(watchId);
    if (!watch || !watch.paired) return null;
    watch.watchLabel = label;
    this.watches.set(watchId, watch);
    this._saveInbox();
    return { watchLabel: label };
  }

  async authenticateWatch(rawToken) {
    if (!rawToken || typeof rawToken !== "string") return null;
    const hash = sha256Hex(rawToken);
    const watchId = this.watchTokIdx.get(hash);
    if (!watchId) return null;
    const watch = this.watches.get(watchId);
    if (!watch || !hashesEqual(watch.watchTokenHash, hash)) return null;
    return watch;
  }

  async authenticateSender(rawToken) {
    if (!rawToken || typeof rawToken !== "string") return null;
    const hash = sha256Hex(rawToken);
    const watchId = this.senderTokIdx.get(hash);
    if (!watchId) return null;
    const watch = this.watches.get(watchId);
    if (!watch || !watch.paired || !hashesEqual(watch.senderTokenHash, hash)) return null;
    return watch;
  }

  async putInboxRoute(watchId, pkg, meta = {}, ttlSec = INBOX_TTL_SEC) {
    const watch = this.watches.get(watchId);
    if (!watch) return null;
    const prevSummary = this.inboxes.get(watchId);
    if (prevSummary && prevSummary.version) {
      this.inboxPkgs.delete(`${watchId}:${prevSummary.version}`);
    }
    const version = (Number(watch.version) || 0) + 1;
    watch.version = version;
    this.watches.set(watchId, watch);

    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + ttlSec;
    const savedPkg = { ...pkg, version, createdAt: now, expiresAt };
    this.inboxPkgs.set(`${watchId}:${version}`, savedPkg);

    const summary = {
      version,
      code: savedPkg.code || `IBX${version}`,
      createdAt: now,
      expiresAt,
      acked: false,
      ackedAt: null,
      source: savedPkg.source || "web",
      vehicleMode: savedPkg.vehicleMode || "motorcycle",
      destinationLabel: String(meta.destinationLabel || savedPkg.endLabel || "").slice(0, 80),
      totalDistM: savedPkg.totalDistM,
      durationSec: savedPkg.durationSec,
      routeChunks: savedPkg.routeChunks.length,
      streetChunks: savedPkg.streetChunks.length,
    };
    this.inboxes.set(watchId, summary);
    this._saveInbox();
    return summary;
  }

  async getInboxSummary(watchId) {
    const summary = this.inboxes.get(watchId);
    if (!summary) return null;
    const now = Math.floor(Date.now() / 1000);
    return { ...summary, expired: summary.expiresAt <= now };
  }

  async getInboxPackage(watchId, version = null) {
    const summary = await this.getInboxSummary(watchId);
    if (!summary) return { status: "not_found" };
    const targetVer = version === null || version === undefined ? summary.version : Number(version);
    if (!Number.isInteger(targetVer) || targetVer !== summary.version) {
      return { status: "not_found" };
    }
    if (summary.expired) return { status: "expired", summary };
    const pkg = this.inboxPkgs.get(`${watchId}:${targetVer}`);
    if (!pkg) return { status: "not_found" };
    const now = Math.floor(Date.now() / 1000);
    if (pkg.expiresAt <= now) return { status: "expired", summary };
    return { status: "ok", version: targetVer, pkg, summary };
  }

  async saveInboxVariant(watchId, version, pkg) {
    const current = await this.getInboxSummary(watchId);
    if (!current || current.acked || current.expired || current.version !== version) return false;
    this.inboxPkgs.set(`${watchId}:${version}`, pkg);
    this._saveInbox();
    return true;
  }

  async ackInboxVersion(watchId, version, mode) {
    const summary = this.inboxes.get(watchId);
    if (!summary || Number(version) !== summary.version) return null;
    if (summary.acked) return { ...summary };
    if (mode && mode !== summary.vehicleMode) {
      const variant = (await this.getInboxPackage(watchId,version)).pkg?.variant;
      if (variant?.vehicleMode === mode) {
        summary.vehicleMode = mode;
        summary.totalDistM = variant.totalDistM;
        summary.durationSec = variant.durationSec;
      }
    }
    summary.acked = true;
    summary.ackedAt ??= Math.floor(Date.now() / 1000);
    this.inboxes.set(watchId, summary);
    this._saveInbox();
    return { ...summary };
  }

  async deleteInboxPending(watchId) {
    const summary = this.inboxes.get(watchId);
    if (!summary) return false;
    this.inboxPkgs.delete(`${watchId}:${summary.version}`);
    this.inboxes.delete(watchId);
    this._saveInbox();
    return true;
  }

  async rotateSenderToken(watchId) {
    const watch = this.watches.get(watchId);
    if (!watch || !watch.paired) return null;
    if (watch.senderTokenHash) {
      this.senderTokIdx.delete(watch.senderTokenHash);
    }
    const senderToken = randomToken();
    const senderTokenHash = sha256Hex(senderToken);
    watch.senderTokenHash = senderTokenHash;
    this.watches.set(watchId, watch);
    this.senderTokIdx.set(senderTokenHash, watchId);
    this._saveInbox();
    return { senderToken };
  }

  async unpairWatch(watchId) {
    const watch = this.watches.get(watchId);
    if (!watch) return false;
    if (watch.watchTokenHash) this.watchTokIdx.delete(watch.watchTokenHash);
    if (watch.senderTokenHash) this.senderTokIdx.delete(watch.senderTokenHash);
    const summary = this.inboxes.get(watchId);
    if (summary) this.inboxPkgs.delete(`${watchId}:${summary.version}`);
    this.inboxes.delete(watchId);
    this.watches.delete(watchId);
    for (const [pc, info] of this.pairCodes.entries()) {
      if (info.watchId === watchId) this.pairCodes.delete(pc);
    }
    this._saveInbox();
    return true;
  }
}

export class RedisRouteStore {
  constructor({ url, token, prefix = "local", redisClient = null }) {
    if (!redisClient && (!url || !token)) {
      throw new StoreConfigError("Redis storage is not configured");
    }
    this.kind = "upstash-redis";
    this.prefix = sanitizePrefix(prefix);
    this.redis = redisClient || new Redis({ url, token });
  }

  _k(suffix) {
    return `garmap:${this.prefix}:${suffix}`;
  }

  _routeKey(code) {
    return this._k(`route:${code}`);
  }

  async generateCode() {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = randomCode();
      const exists = await this.redis.exists(this._routeKey(code));
      if (!exists) return code;
    }
    throw new Error("Unable to generate unique route code");
  }

  async create(pkg, ttlSec = DEFAULT_TTL_SEC) {
    const code = pkg.code ? String(pkg.code).trim().toUpperCase() : await this.generateCode();
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = pkg.expiresAt ?? now + ttlSec;
    const entry = {
      ...pkg,
      code,
      createdAt: now,
      expiresAt,
    };
    // Retain key past expiresAt so subsequent lookups return HTTP 410 instead of 404 before auto-cleanup.
    const redisTtlSec = Math.max(120, Math.max(0, expiresAt - now) + EXPIRED_GRACE_SEC);
    await this.redis.set(this._routeKey(code), entry, { ex: redisTtlSec });
    return entry;
  }

  async get(rawCode) {
    const code = String(rawCode || "").trim().toUpperCase();
    if (!code) return { status: "not_found" };
    const raw = await this.redis.get(this._routeKey(code));
    if (!raw) return { status: "not_found" };
    const entry = typeof raw === "string" ? JSON.parse(raw) : raw;
    const now = Math.floor(Date.now() / 1000);
    if (entry.expiresAt <= now) return { status: "expired" };
    return { status: "ok", pkg: entry };
  }

  async delete(rawCode) {
    const code = String(rawCode || "").trim().toUpperCase();
    const removed = await this.redis.del(this._routeKey(code));
    return removed > 0;
  }

  async allowRate(ip, bucket, maxPerMin) {
    const minuteBucket = Math.floor(Date.now() / 60_000);
    const key = this._k(`rl:${bucket}:${hashIp(ip)}:${minuteBucket}`);
    const count = await this.redis.incr(key);
    if (count === 1) {
      await this.redis.expire(key, 120);
    }
    return count <= maxPerMin;
  }

  async setCorruptFault(key, count = 1) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    const rKey = this._k(`fault:corrupt:${key}`);
    if (n <= 0) {
      await this.redis.del(rKey);
      return 0;
    }
    await this.redis.set(rKey, n, { ex: FAULT_TTL_SEC });
    return n;
  }

  async consumeCorruptFault(key) {
    const rKey = this._k(`fault:corrupt:${key}`);
    const raw = await this.redis.get(rKey);
    const rem = Number(raw || 0);
    if (rem <= 0) return false;
    if (rem <= 1) await this.redis.del(rKey);
    else await this.redis.set(rKey, rem - 1, { ex: FAULT_TTL_SEC });
    return true;
  }

  async setDelayMs(ms) {
    const clamped = Math.max(0, Math.min(3000, Number(ms) || 0));
    const rKey = this._k("fault:delayMs");
    if (clamped <= 0) await this.redis.del(rKey);
    else await this.redis.set(rKey, clamped, { ex: FAULT_TTL_SEC });
    return clamped;
  }

  async getDelayMs() {
    const raw = await this.redis.get(this._k("fault:delayMs"));
    return Number(raw || 0);
  }

  async clearFaults() {
    await this.redis.del(this._k("fault:delayMs"));
  }

  // --- Pairing & Route Inbox (Mốc 4, isolated Redis namespaces) ---

  _pairKey(code) {
    return this._k(`pair:${code}`);
  }
  _watchKey(watchId) {
    return this._k(`watch:${watchId}`);
  }
  _watchTokKey(hash) {
    return this._k(`tok:w:${hash}`);
  }
  _senderTokKey(hash) {
    return this._k(`tok:s:${hash}`);
  }
  _inboxKey(watchId) {
    return this._k(`inbox:${watchId}`);
  }
  _inboxPkgKey(watchId, version) {
    return this._k(`inboxpkg:${watchId}:${version}`);
  }
  _parseObj(raw) {
    if (!raw) return null;
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  }

  async startPairing(ttlSec = PAIR_CODE_TTL_SEC) {
    let pairCode = randomCode();
    for (let i = 0; i < 20; i++) {
      const exists = await this.redis.exists(this._pairKey(pairCode));
      if (!exists) break;
      pairCode = randomCode();
    }
    const watchId = randomWatchId();
    const watchLabel = defaultWatchLabel(watchId);
    const watchToken = randomToken();
    const watchTokenHash = sha256Hex(watchToken);
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + ttlSec;

    const watch = {
      watchId,
      watchLabel,
      watchTokenHash,
      senderTokenHash: null,
      paired: false,
      createdAt: now,
      pairedAt: null,
      version: 0,
    };

    await this.redis.set(this._watchKey(watchId), watch, { ex: WATCH_RECORD_TTL_SEC });
    await this.redis.set(this._watchTokKey(watchTokenHash), watchId, { ex: WATCH_RECORD_TTL_SEC });
    await this.redis.set(this._pairKey(pairCode), { watchId, expiresAt }, { ex: Math.max(60, ttlSec) });
    return { pairCode, watchId, watchLabel, watchToken, expiresAt };
  }

  async claimPairing(rawPairCode) {
    const code = String(rawPairCode || "").trim().toUpperCase();
    if (!code) return null;
    const pKey = this._pairKey(code);
    const entry = this._parseObj(await this.redis.get(pKey));
    if (!entry) return null;
    await this.redis.del(pKey); // single-use
    const now = Math.floor(Date.now() / 1000);
    if (entry.expiresAt <= now) return null;

    const watch = this._parseObj(await this.redis.get(this._watchKey(entry.watchId)));
    if (!watch) return null;

    if (watch.senderTokenHash) {
      await this.redis.del(this._senderTokKey(watch.senderTokenHash));
    }
    const senderToken = randomToken();
    const senderTokenHash = sha256Hex(senderToken);
    watch.senderTokenHash = senderTokenHash;
    watch.paired = true;
    watch.pairedAt = now;
    if (!watch.watchLabel) {
      watch.watchLabel = defaultWatchLabel(watch.watchId);
    }

    await this.redis.set(this._watchKey(watch.watchId), watch, { ex: WATCH_RECORD_TTL_SEC });
    await this.redis.set(this._senderTokKey(senderTokenHash), watch.watchId, { ex: WATCH_RECORD_TTL_SEC });
    if (watch.watchTokenHash) {
      await this.redis.set(this._watchTokKey(watch.watchTokenHash), watch.watchId, { ex: WATCH_RECORD_TTL_SEC });
    }
    return { watchId: watch.watchId, watchLabel: watch.watchLabel, senderToken, pairedAt: now };
  }

  async setWatchLabel(watchId, rawLabel) {
    const label = sanitizeWatchLabel(rawLabel);
    if (!label) return null;
    const watch = this._parseObj(await this.redis.get(this._watchKey(watchId)));
    if (!watch || !watch.paired) return null;
    watch.watchLabel = label;
    await this.redis.set(this._watchKey(watchId), watch, { ex: WATCH_RECORD_TTL_SEC });
    return { watchLabel: label };
  }

  async authenticateWatch(rawToken) {
    if (!rawToken || typeof rawToken !== "string") return null;
    const hash = sha256Hex(rawToken);
    const watchId = await this.redis.get(this._watchTokKey(hash));
    if (!watchId || typeof watchId !== "string") return null;
    const watch = this._parseObj(await this.redis.get(this._watchKey(watchId)));
    if (!watch || !hashesEqual(watch.watchTokenHash, hash)) return null;
    return watch;
  }

  async authenticateSender(rawToken) {
    if (!rawToken || typeof rawToken !== "string") return null;
    const hash = sha256Hex(rawToken);
    const watchId = await this.redis.get(this._senderTokKey(hash));
    if (!watchId || typeof watchId !== "string") return null;
    const watch = this._parseObj(await this.redis.get(this._watchKey(watchId)));
    if (!watch || !watch.paired || !hashesEqual(watch.senderTokenHash, hash)) return null;
    return watch;
  }

  async putInboxRoute(watchId, pkg, meta = {}, ttlSec = INBOX_TTL_SEC) {
    const watch = this._parseObj(await this.redis.get(this._watchKey(watchId)));
    if (!watch) return null;
    const previous = Number(watch.version) || 0;
    const version = (Number(watch.version) || 0) + 1;
    watch.version = version;
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + ttlSec;
    const savedPkg = { ...pkg, version, createdAt: now, expiresAt };
    const pkgRedisTtl = Math.max(120, ttlSec + EXPIRED_GRACE_SEC);

    const summary = {
      version,
      code: savedPkg.code || `IBX${version}`,
      createdAt: now,
      expiresAt,
      acked: false,
      ackedAt: null,
      source: savedPkg.source || "web",
      vehicleMode: savedPkg.vehicleMode || "motorcycle",
      destinationLabel: String(meta.destinationLabel || savedPkg.endLabel || "").slice(0, 80),
      totalDistM: savedPkg.totalDistM,
      durationSec: savedPkg.durationSec,
      routeChunks: savedPkg.routeChunks.length,
      streetChunks: savedPkg.streetChunks.length,
    };

    // Serialize publication against concurrent sends and credential rotation.
    if (this.redis.eval) {
      const ok = await this.redis.eval(`
        local raw = redis.call('GET', KEYS[1])
        if not raw then return 0 end
        local w = cjson.decode(raw)
        if tonumber(w.version or 0) ~= tonumber(ARGV[1]) or w.senderTokenHash ~= ARGV[2] then return 0 end
        w.version = tonumber(ARGV[1])+1
        redis.call('SET',KEYS[1],cjson.encode(w),'EX',ARGV[3])
        redis.call('SET',KEYS[2],ARGV[4],'EX',ARGV[6])
        redis.call('SET',KEYS[3],ARGV[5],'EX',ARGV[6])
        return 1`, [this._watchKey(watchId),this._inboxPkgKey(watchId,version),this._inboxKey(watchId)],
        [previous,watch.senderTokenHash,WATCH_RECORD_TTL_SEC,JSON.stringify(savedPkg),JSON.stringify(summary),pkgRedisTtl]);
      if (!ok) return null;
    } else {
      await this.redis.set(this._watchKey(watchId), watch, { ex: WATCH_RECORD_TTL_SEC });
      await this.redis.set(this._inboxPkgKey(watchId, version), savedPkg, { ex: pkgRedisTtl });
      await this.redis.set(this._inboxKey(watchId), summary, { ex: pkgRedisTtl });
    }
    if (previous) await this.redis.del(this._inboxPkgKey(watchId,previous));
    return summary;
  }

  async getInboxSummary(watchId) {
    const summary = this._parseObj(await this.redis.get(this._inboxKey(watchId)));
    if (!summary) return null;
    const now = Math.floor(Date.now() / 1000);
    return { ...summary, expired: summary.expiresAt <= now };
  }

  async getInboxPackage(watchId, version = null) {
    const summary = await this.getInboxSummary(watchId);
    if (!summary) return { status: "not_found" };
    const targetVer = version === null || version === undefined ? summary.version : Number(version);
    if (!Number.isInteger(targetVer) || targetVer !== summary.version) {
      return { status: "not_found" };
    }
    if (summary.expired) return { status: "expired", summary };
    const pkg = this._parseObj(await this.redis.get(this._inboxPkgKey(watchId, targetVer)));
    if (!pkg) return { status: "not_found" };
    const now = Math.floor(Date.now() / 1000);
    if (pkg.expiresAt <= now) return { status: "expired", summary };
    return { status: "ok", version: targetVer, pkg, summary };
  }

  async saveInboxVariant(watchId, version, pkg) {
    const current = await this.getInboxSummary(watchId);
    if (!current || current.acked || current.expired || current.version !== version) return false;
    await this.redis.set(this._inboxPkgKey(watchId, version), pkg,
      { ex: Math.max(1, pkg.expiresAt - Math.floor(Date.now()/1000)) });
    return true;
  }

  async ackInboxVersion(watchId, version, mode) {
    const summary = this._parseObj(await this.redis.get(this._inboxKey(watchId)));
    if (!summary || Number(version) !== summary.version) return null;
    if (summary.acked) return { ...summary };
    if (mode && mode !== summary.vehicleMode) {
      const variant = (await this.getInboxPackage(watchId,version)).pkg?.variant;
      if (variant?.vehicleMode === mode) {
        summary.vehicleMode = mode;
        summary.totalDistM = variant.totalDistM;
        summary.durationSec = variant.durationSec;
      }
    }
    summary.acked = true;
    summary.ackedAt ??= Math.floor(Date.now() / 1000);
    const now = Math.floor(Date.now() / 1000);
    const ttl = Math.max(120, Math.max(0, summary.expiresAt - now) + EXPIRED_GRACE_SEC);
    if (this.redis.eval) {
      const ok = await this.redis.eval(`
        local raw = redis.call('GET',KEYS[1])
        if not raw or cjson.decode(raw).version ~= tonumber(ARGV[1]) then return 0 end
        redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3])
        return 1`, [this._inboxKey(watchId)], [version,JSON.stringify(summary),ttl]);
      if (!ok) return null;
    } else {
      await this.redis.set(this._inboxKey(watchId), summary, { ex: ttl });
    }
    return { ...summary };
  }

  async deleteInboxPending(watchId) {
    const summary = this._parseObj(await this.redis.get(this._inboxKey(watchId)));
    if (!summary) return false;
    if (this.redis.eval) {
      return Boolean(await this.redis.eval(`
        local raw = redis.call('GET',KEYS[1])
        if not raw or cjson.decode(raw).version ~= tonumber(ARGV[1]) then return 0 end
        redis.call('DEL',KEYS[1],KEYS[2])
        return 1`, [this._inboxKey(watchId),this._inboxPkgKey(watchId,summary.version)], [summary.version]));
    }
    await this.redis.del(this._inboxPkgKey(watchId, summary.version));
    await this.redis.del(this._inboxKey(watchId));
    return true;
  }

  async rotateSenderToken(watchId) {
    const watch = this._parseObj(await this.redis.get(this._watchKey(watchId)));
    if (!watch || !watch.paired) return null;
    if (watch.senderTokenHash) {
      await this.redis.del(this._senderTokKey(watch.senderTokenHash));
    }
    const senderToken = randomToken();
    const senderTokenHash = sha256Hex(senderToken);
    watch.senderTokenHash = senderTokenHash;
    await this.redis.set(this._watchKey(watchId), watch, { ex: WATCH_RECORD_TTL_SEC });
    await this.redis.set(this._senderTokKey(senderTokenHash), watchId, { ex: WATCH_RECORD_TTL_SEC });
    return { senderToken };
  }

  async unpairWatch(watchId) {
    const watch = this._parseObj(await this.redis.get(this._watchKey(watchId)));
    if (!watch) return false;
    if (watch.watchTokenHash) await this.redis.del(this._watchTokKey(watch.watchTokenHash));
    if (watch.senderTokenHash) await this.redis.del(this._senderTokKey(watch.senderTokenHash));
    const summary = this._parseObj(await this.redis.get(this._inboxKey(watchId)));
    if (summary && summary.version) await this.redis.del(this._inboxPkgKey(watchId, summary.version));
    await this.redis.del(this._inboxKey(watchId));
    await this.redis.del(this._watchKey(watchId));
    return true;
  }

  async getCache(key) {
    const raw = await this.redis.get(`${this.prefix}:cache:${key}`);
    return this._parseObj(raw);
  }

  async setCache(key, value, ttlSec = 900) {
    await this.redis.set(`${this.prefix}:cache:${key}`, value, {
      ex: Math.max(1, Math.floor(Number(ttlSec) || 900)),
    });
    return true;
  }
}

export function resolveEnvPrefix(env = process.env) {
  if (env.GARMAP_ENV_PREFIX) return sanitizePrefix(env.GARMAP_ENV_PREFIX);
  if (env.VERCEL_ENV === "production") return "prod";
  if (env.VERCEL_ENV === "preview") return "preview";
  return sanitizePrefix(env.VERCEL_ENV || "local");
}

export function createStoreFromEnv({ dataDir, env = process.env } = {}) {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || "";
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || "";
  const prefix = resolveEnvPrefix(env);

  if (url && token) {
    return new RedisRouteStore({ url, token, prefix });
  }
  if (env.VERCEL === "1") {
    throw new StoreConfigError(
      "Upstash Redis is not configured. Attach Upstash Redis integration env vars."
    );
  }
  return new FileRouteStore(dataDir, { prefix });
}

// Backwards-compatible alias for any callers importing RouteStore directly.
export { FileRouteStore as RouteStore };
