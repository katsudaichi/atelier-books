import { etc, schnorr, utils } from "@noble/secp256k1";
import { App, Notice, TFile, TFolder, normalizePath } from "obsidian";
import * as Y from "yjs";
import type { BooksRepository } from "./repository";
import type { AtelierBooksSettings, EntryType, SharedBookConfig } from "./types";

export const DEFAULT_SYNC_RELAYS = [
  "wss://yabu.me",
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://offchain.pub",
  "wss://nostr.mom",
];

const NOSTR_KIND_STATE = 30078; // NIP-78 addressable/replaceable encrypted store-and-forward
const NOSTR_KIND_EPHEMERAL = 20078; // NIP-01 ephemeral real-time presence, signaling & fast delta
const RELAY_RAW_CHUNK_BYTES = 30 * 1024; // ~41KB base64 encrypted -> safely under 48KB relay limit
const MAX_RELAY_DIRECT_BLOB_BYTES = 210 * 1024; // Up to 7 chunks lossless via relay; larger uses preview + P2P upgrade
const WEBRTC_BLOB_CHUNK_BYTES = 16 * 1024;
const PRESENCE_INTERVAL_MS = 20_000;
const PEER_STALE_MS = 55_000;

const STUN_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
];

export interface SignedNostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface OnlinePeerInfo {
  deviceId: string;
  name: string;
  color: string;
  lastSeen: number;
  p2pConnected: boolean;
}

export interface RoomSyncStatus {
  roomId: string;
  bookPath: string;
  inviteCode: string;
  connectedRelays: number;
  totalRelays: number;
  onlinePeers: OnlinePeerInfo[];
  p2pCount: number;
  syncingBlobs: number;
  lastSyncedAt: number | null;
}

interface BlobManifestEntry {
  relPath: string;
  fullSha: string;
  fullSize: number;
  relaySha: string;
  relayChunks: number;
  mime: string;
  deleted?: boolean;
  updatedAt: number;
}

interface RelayFilter {
  kinds?: number[];
  "#t"?: string[];
  "#d"?: string[];
  since?: number;
  limit?: number;
}

type EphemeralEnvelope =
  | {
      t: "presence";
      from: string;
      name: string;
      color: string;
      ts: number;
    }
  | {
      t: "rtc-hello";
      from: string;
      to: string;
      name: string;
      color: string;
    }
  | {
      t: "rtc-offer";
      from: string;
      to: string;
      sdp: RTCSessionDescriptionInit;
      name: string;
      color: string;
    }
  | {
      t: "rtc-answer";
      from: string;
      to: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      t: "rtc-ice";
      from: string;
      to: string;
      candidate: RTCIceCandidateInit;
    }
  | {
      t: "y-delta";
      from: string;
      u: string; // base64 Yjs update fallback when WebRTC UDP is blocked
    }
  | {
      t: "blob-ready";
      from: string;
      relPath: string;
      relaySha: string;
    };

type DataChannelPacket =
  | { t: "hello"; from: string; name: string; color: string; sv: string }
  | { t: "sv"; sv: string }
  | { t: "update"; u: string }
  | { t: "blob-req"; relPath: string; fullSha: string }
  | { t: "blob-start"; relPath: string; fullSha: string; size: number }
  | { t: "blob-chunk"; relPath: string; fullSha: string; idx: number; b64: string }
  | { t: "blob-end"; relPath: string; fullSha: string };

/* ============================================================================
 * Binary / Base64 / Crypto Utilities (100% Web Standard — Desktop & iOS Safe)
 * ============================================================================ */

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64url: string): Uint8Array {
  let b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) b64 += "=";
  return base64ToBytes(b64);
}

function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return copy.buffer;
}

async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const buf = await globalThis.crypto.subtle.digest("SHA-256", toArrayBuffer(data));
  return new Uint8Array(buf);
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return etc.bytesToHex(await sha256Bytes(bytes));
}

async function maybeGzip(raw: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "undefined" || raw.byteLength < 256) {
    const out = new Uint8Array(raw.byteLength + 1);
    out[0] = 0;
    out.set(raw, 1);
    return out;
  }
  try {
    const cs = new CompressionStream("gzip");
    const writer = cs.writable.getWriter();
    void writer.write(toArrayBuffer(raw));
    void writer.close();
    const compressedBuf = await new Response(cs.readable).arrayBuffer();
    const comp = new Uint8Array(compressedBuf);
    if (comp.byteLength + 1 >= raw.byteLength) {
      const out = new Uint8Array(raw.byteLength + 1);
      out[0] = 0;
      out.set(raw, 1);
      return out;
    }
    const out = new Uint8Array(comp.byteLength + 1);
    out[0] = 1;
    out.set(comp, 1);
    return out;
  } catch {
    const out = new Uint8Array(raw.byteLength + 1);
    out[0] = 0;
    out.set(raw, 1);
    return out;
  }
}

async function maybeGunzip(framed: Uint8Array): Promise<Uint8Array> {
  if (framed.byteLength === 0) return framed;
  const flag = framed[0];
  const body = framed.subarray(1);
  if (flag === 0) return body;
  if (flag === 1 && typeof DecompressionStream !== "undefined") {
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    void writer.write(toArrayBuffer(body));
    void writer.close();
    const rawBuf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(rawBuf);
  }
  throw new Error("Unsupported compression frame");
}

async function deriveRoomKeys(
  roomId: string,
  secretHex: string
): Promise<{ aesKey: CryptoKey; blindRoomTag: string }> {
  const keyHash = await sha256Bytes(new TextEncoder().encode(`ab-aes-v1:${roomId}:${secretHex}`));
  const aesKey = await globalThis.crypto.subtle.importKey(
    "raw",
    toArrayBuffer(keyHash),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
  const blindRoomTag = (await sha256Hex(`ab-room-tag-v1:${roomId}:${secretHex}`)).slice(0, 32);
  return { aesKey, blindRoomTag };
}

async function encryptPayload(
  aesKey: CryptoKey,
  plain: Uint8Array,
  compress = true
): Promise<string> {
  const framed = compress ? await maybeGzip(plain) : (() => {
    const out = new Uint8Array(plain.byteLength + 1);
    out[0] = 0;
    out.set(plain, 1);
    return out;
  })();
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    aesKey,
    toArrayBuffer(framed)
  );
  const cipher = new Uint8Array(cipherBuf);
  const combined = new Uint8Array(12 + cipher.byteLength);
  combined.set(iv, 0);
  combined.set(cipher, 12);
  return bytesToBase64(combined);
}

async function decryptPayload(aesKey: CryptoKey, b64: string): Promise<Uint8Array> {
  const combined = base64ToBytes(b64);
  if (combined.byteLength < 14) throw new Error("Ciphertext too short");
  const iv = combined.subarray(0, 12);
  const cipher = combined.subarray(12);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    aesKey,
    toArrayBuffer(cipher)
  );
  return await maybeGunzip(new Uint8Array(plainBuf));
}

async function signNostrEvent(
  privKeyHex: string,
  kind: number,
  tags: string[][],
  content: string
): Promise<SignedNostrEvent> {
  const sk = etc.hexToBytes(privKeyHex);
  const pubkey = etc.bytesToHex(schnorr.getPublicKey(sk));
  const created_at = Math.floor(Date.now() / 1000);
  const serialized = JSON.stringify([0, pubkey, created_at, kind, tags, content]);
  const idBytes = await sha256Bytes(new TextEncoder().encode(serialized));
  const id = etc.bytesToHex(idBytes);
  const sig = etc.bytesToHex(await schnorr.signAsync(idBytes, sk));
  return { id, pubkey, created_at, kind, tags, content, sig };
}

export function generateNewRoomCredentials(): { roomId: string; secretHex: string } {
  const roomBytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
  const secretBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  return {
    roomId: etc.bytesToHex(roomBytes),
    secretHex: etc.bytesToHex(secretBytes),
  };
}

export function encodeInviteCode(roomId: string, secretHex: string): string {
  const roomBytes = etc.hexToBytes(roomId);
  const secretBytes = etc.hexToBytes(secretHex);
  const combined = new Uint8Array(roomBytes.length + secretBytes.length);
  combined.set(roomBytes, 0);
  combined.set(secretBytes, roomBytes.length);
  return `abshare1:${bytesToBase64Url(combined)}`;
}

export function decodeInviteCode(rawInput: string): { roomId: string; secretHex: string } | null {
  const match = rawInput.match(/abshare1:([A-Za-z0-9_-]{48,80})/);
  if (!match) return null;
  try {
    const bytes = base64UrlToBytes(match[1]);
    if (bytes.byteLength !== 40) return null;
    return {
      roomId: etc.bytesToHex(bytes.subarray(0, 8)),
      secretHex: etc.bytesToHex(bytes.subarray(8, 40)),
    };
  } catch {
    return null;
  }
}

/* ============================================================================
 * Minimal Text Diff Helper -> Character-Level Y.Text CRDT Updates
 * ============================================================================ */

function applyMinimalYTextDiff(yText: Y.Text, nextStr: string): void {
  const prevStr = yText.toString();
  if (prevStr === nextStr) return;

  let prefix = 0;
  const minLen = Math.min(prevStr.length, nextStr.length);
  while (prefix < minLen && prevStr.charCodeAt(prefix) === nextStr.charCodeAt(prefix)) {
    prefix++;
  }
  // Avoid splitting surrogate pairs
  if (
    prefix > 0 &&
    prevStr.charCodeAt(prefix - 1) >= 0xd800 &&
    prevStr.charCodeAt(prefix - 1) <= 0xdbff
  ) {
    prefix--;
  }

  let prevEnd = prevStr.length;
  let nextEnd = nextStr.length;
  while (
    prevEnd > prefix &&
    nextEnd > prefix &&
    prevStr.charCodeAt(prevEnd - 1) === nextStr.charCodeAt(nextEnd - 1)
  ) {
    prevEnd--;
    nextEnd--;
  }
  if (
    prevEnd < prevStr.length &&
    prevStr.charCodeAt(prevEnd) >= 0xdc00 &&
    prevStr.charCodeAt(prevEnd) <= 0xdfff
  ) {
    prevEnd++;
    nextEnd++;
  }

  const deleteCount = prevEnd - prefix;
  const insertChunk = nextStr.slice(prefix, nextEnd);
  if (deleteCount > 0) {
    yText.delete(prefix, deleteCount);
  }
  if (insertChunk.length > 0) {
    yText.insert(prefix, insertChunk);
  }
}

/* ============================================================================
 * Markdown / Path Canonicalization Helpers
 * ============================================================================ */

function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim() || "Untitled";
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function canonicalizeBookPaths(content: string, localBookFolder: string): string {
  if (!content || !localBookFolder) return content;
  const normFolder = normalizePath(localBookFolder);
  const prefix = `${normFolder}/`;
  return content.split(prefix).join("@book/");
}

function localizeBookPaths(content: string, localBookFolder: string): string {
  if (!content || !localBookFolder) return content;
  const normFolder = normalizePath(localBookFolder);
  return content.split("@book/").join(`${normFolder}/`);
}

function parseMarkdownFrontmatterAndBody(raw: string): {
  fmText: string;
  fields: Record<string, string>;
  tags: string[];
  body: string;
} {
  const fields: Record<string, string> = {};
  const tags: string[] = [];
  if (!raw.startsWith("---")) {
    return { fmText: "", fields, tags, body: raw.trim() };
  }
  const endIdx = raw.indexOf("\n---", 3);
  if (endIdx === -1) {
    return { fmText: "", fields, tags, body: raw.trim() };
  }
  const fmText = raw.slice(3, endIdx).trim();
  const body = raw.slice(endIdx + 4).replace(/^\r?\n/, "").trimEnd();

  let inTagsList = false;
  for (const line of fmText.split(/\r?\n/)) {
    if (/^\s*-\s+/.test(line) && inTagsList) {
      let item = line.replace(/^\s*-\s+/, "").trim();
      if ((item.startsWith('"') && item.endsWith('"')) || (item.startsWith("'") && item.endsWith("'"))) {
        try {
          item = JSON.parse(item);
        } catch {
          item = item.slice(1, -1);
        }
      }
      const clean = item.replace(/^#/, "").trim();
      if (clean) tags.push(clean);
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) {
      inTagsList = false;
      continue;
    }
    const key = kv[1];
    let val = kv[2].trim();
    if (key === "tags") {
      if (!val) {
        inTagsList = true;
        continue;
      }
      inTagsList = false;
      if (val.startsWith("[") && val.endsWith("]")) {
        const inner = val.slice(1, -1).trim();
        if (inner) {
          for (const part of inner.split(",")) {
            let p = part.trim();
            if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
              p = p.slice(1, -1);
            }
            const clean = p.replace(/^#/, "").trim();
            if (clean) tags.push(clean);
          }
        }
      }
      continue;
    }
    inTagsList = false;
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      try {
        val = JSON.parse(val);
      } catch {
        val = val.slice(1, -1);
      }
    }
    fields[key] = val;
  }

  return { fmText, fields, tags, body };
}

function buildExcerptMarkdown(params: {
  syncId: string;
  bookIndexBasename: string;
  entryType: EntryType;
  page: string;
  chapter: string;
  dogEared: boolean;
  order: number | null;
  by: string;
  byColor: string;
  tags: string[];
  body: string;
}): string {
  const lines: string[] = [
    "---",
    `type: ${params.entryType}`,
    `syncId: ${yamlString(params.syncId)}`,
    `book: ${yamlString(`[[${params.bookIndexBasename}]]`)}`,
    `page: ${yamlString(params.page)}`,
    `chapter: ${yamlString(params.chapter)}`,
    `dogEared: ${params.dogEared ? "true" : "false"}`,
  ];
  if (params.order !== null && Number.isFinite(params.order)) {
    lines.push(`order: ${params.order}`);
  }
  if (params.by) {
    lines.push(`by: ${yamlString(params.by)}`);
    if (params.byColor) {
      lines.push(`byColor: ${yamlString(params.byColor)}`);
    }
  }
  const uniqueTags = [...new Set(params.tags.map((t) => t.replace(/^#/, "").trim()).filter(Boolean))];
  if (uniqueTags.length > 0) {
    lines.push("tags:");
    for (const t of uniqueTags) {
      lines.push(`  - ${yamlString(t)}`);
    }
  } else {
    lines.push("tags: []");
  }
  lines.push("---", "", params.body.trimEnd(), "");
  return lines.join("\n");
}

async function compressImageForRelayFallback(rawBytes: Uint8Array, mime: string): Promise<Uint8Array | null> {
  if (mime === "image/svg+xml") return null;
  const blob = new Blob([toArrayBuffer(rawBytes)], { type: mime || "image/jpeg" });
  const objUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode failed"));
      el.src = objUrl;
    });
    if (!img.naturalWidth || !img.naturalHeight) return null;
    for (const [maxEdge, quality] of [
      [960, 0.72],
      [760, 0.64],
      [560, 0.58],
    ] as const) {
      const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const outBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/jpeg", quality)
      );
      if (!outBlob) continue;
      const arr = new Uint8Array(await outBlob.arrayBuffer());
      if (arr.byteLength <= MAX_RELAY_DIRECT_BLOB_BYTES) {
        return arr;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

/* ============================================================================
 * Decentralized Relay Pool (Multiplexed WebSocket Pool Across All Shared Books)
 * ============================================================================ */

interface RelaySubscription {
  subId: string;
  filters: RelayFilter[];
  onEvent: (ev: SignedNostrEvent) => void;
  onEose?: () => void;
}

interface RelayConn {
  url: string;
  ws: WebSocket | null;
  connected: boolean;
  reconnectAttempts: number;
  reconnectTimer: number | null;
}

class NostrRelayPool {
  private conns = new Map<string, RelayConn>();
  private subs = new Map<string, RelaySubscription>();
  private seenEvents = new Set<string>();
  private seenOrder: string[] = [];
  private pendingOk = new Map<string, (accepted: boolean) => void>();
  private disposed = false;

  constructor(private getUrls: () => string[], private onStateChange: () => void) {}

  ensureStarted(): void {
    if (this.disposed) return;
    const urls = this.getUrls();
    for (const url of urls) {
      if (!this.conns.has(url)) {
        const entry: RelayConn = {
          url,
          ws: null,
          connected: false,
          reconnectAttempts: 0,
          reconnectTimer: null,
        };
        this.conns.set(url, entry);
        this.connectOne(entry);
      }
    }
    for (const [url, entry] of this.conns.entries()) {
      if (!urls.includes(url)) {
        this.closeConn(entry);
        this.conns.delete(url);
      }
    }
  }

  reconnectAllNow(): void {
    if (this.disposed) return;
    this.ensureStarted();
    for (const entry of this.conns.values()) {
      if (!entry.connected) {
        if (entry.reconnectTimer !== null) {
          window.clearTimeout(entry.reconnectTimer);
          entry.reconnectTimer = null;
        }
        entry.reconnectAttempts = 0;
        this.connectOne(entry);
      }
    }
  }

  getStats(): { connected: number; total: number } {
    let connected = 0;
    for (const c of this.conns.values()) {
      if (c.connected) connected++;
    }
    return { connected, total: this.conns.size };
  }

  private connectOne(entry: RelayConn): void {
    if (this.disposed) return;
    try {
      if (entry.ws) {
        try {
          entry.ws.onclose = null;
          entry.ws.onerror = null;
          entry.ws.onmessage = null;
          entry.ws.close();
        } catch {
          // ignore
        }
      }
      const ws = new WebSocket(entry.url);
      entry.ws = ws;

      ws.onopen = () => {
        if (this.disposed || entry.ws !== ws) return;
        entry.connected = true;
        entry.reconnectAttempts = 0;
        this.onStateChange();
        for (const sub of this.subs.values()) {
          this.sendJson(ws, ["REQ", sub.subId, ...sub.filters]);
        }
      };

      ws.onmessage = (msg) => {
        if (this.disposed) return;
        try {
          const parsed = JSON.parse(String(msg.data)) as unknown[];
          if (!Array.isArray(parsed) || parsed.length < 2) return;
          const kind = parsed[0];
          if (kind === "EVENT" && typeof parsed[1] === "string" && parsed[2]) {
            const subId = parsed[1];
            const ev = parsed[2] as SignedNostrEvent;
            if (!ev || typeof ev.id !== "string") return;
            const sub = this.subs.get(subId);
            if (!sub) return;
            // Deduplicate across the 5 parallel relays per subscription
            const dedupKey = `${subId}:${ev.id}`;
            if (this.seenEvents.has(dedupKey)) return;
            this.seenEvents.add(dedupKey);
            this.seenOrder.push(dedupKey);
            if (this.seenOrder.length > 5000) {
              const oldest = this.seenOrder.shift();
              if (oldest) this.seenEvents.delete(oldest);
            }
            sub.onEvent(ev);
          } else if (kind === "EOSE" && typeof parsed[1] === "string") {
            this.subs.get(parsed[1])?.onEose?.();
          } else if (kind === "OK" && typeof parsed[1] === "string") {
            const cb = this.pendingOk.get(`${entry.url}:${parsed[1]}`);
            if (cb) {
              this.pendingOk.delete(`${entry.url}:${parsed[1]}`);
              cb(Boolean(parsed[2]));
            }
          }
        } catch {
          // ignore malformed relay message
        }
      };

      const handleDisconnect = () => {
        if (entry.ws !== ws) return;
        const wasConnected = entry.connected;
        entry.connected = false;
        entry.ws = null;
        if (wasConnected) this.onStateChange();
        if (this.disposed || this.subs.size === 0) return;
        if (entry.reconnectTimer !== null) return;
        const delay = Math.min(25_000, 1800 * Math.pow(1.8, entry.reconnectAttempts++));
        entry.reconnectTimer = window.setTimeout(() => {
          entry.reconnectTimer = null;
          this.connectOne(entry);
        }, delay);
      };

      ws.onerror = handleDisconnect;
      ws.onclose = handleDisconnect;
    } catch {
      entry.connected = false;
    }
  }

  private sendJson(ws: WebSocket | null, payload: unknown): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  subscribe(
    subId: string,
    filters: RelayFilter[],
    onEvent: (ev: SignedNostrEvent) => void,
    onEose?: () => void
  ): void {
    this.ensureStarted();
    this.subs.set(subId, { subId, filters, onEvent, onEose });
    for (const c of this.conns.values()) {
      if (c.connected) {
        this.sendJson(c.ws, ["REQ", subId, ...filters]);
      }
    }
  }

  unsubscribe(subId: string): void {
    if (!this.subs.has(subId)) return;
    this.subs.delete(subId);
    for (const c of this.conns.values()) {
      if (c.connected) {
        this.sendJson(c.ws, ["CLOSE", subId]);
      }
    }
  }

  async waitForAtLeastOneConnection(timeoutMs = 3500): Promise<boolean> {
    this.ensureStarted();
    if (this.getStats().connected > 0) return true;
    return await new Promise<boolean>((resolve) => {
      const start = Date.now();
      const timer = window.setInterval(() => {
        if (this.getStats().connected > 0) {
          window.clearInterval(timer);
          resolve(true);
        } else if (Date.now() - start >= timeoutMs) {
          window.clearInterval(timer);
          resolve(false);
        }
      }, 80);
    });
  }

  async publish(event: SignedNostrEvent, waitAckMs = 2200): Promise<number> {
    await this.waitForAtLeastOneConnection(2500);
    const openConns = [...this.conns.values()].filter(
      (c) => c.connected && c.ws?.readyState === WebSocket.OPEN
    );
    if (openConns.length === 0) return 0;

    // Ephemeral events often don't return NIP-20 OK on some relays; resolve fast once sent
    if (event.kind >= 20000 && event.kind < 30000) {
      let sent = 0;
      for (const c of openConns) {
        if (this.sendJson(c.ws, ["EVENT", event])) sent++;
      }
      return sent;
    }

    const ackPromises = openConns.map(
      (c) =>
        new Promise<boolean>((resolve) => {
          const key = `${c.url}:${event.id}`;
          const timer = window.setTimeout(() => {
            this.pendingOk.delete(key);
            resolve(false);
          }, waitAckMs);
          this.pendingOk.set(key, (ok) => {
            window.clearTimeout(timer);
            resolve(ok);
          });
          if (!this.sendJson(c.ws, ["EVENT", event])) {
            window.clearTimeout(timer);
            this.pendingOk.delete(key);
            resolve(false);
          }
        })
    );

    const results = await Promise.all(ackPromises);
    return results.filter(Boolean).length;
  }

  async queryOnce(filters: RelayFilter[], timeoutMs = 3200): Promise<SignedNostrEvent[]> {
    await this.waitForAtLeastOneConnection(2500);
    const subId = `q_${Math.random().toString(36).slice(2, 10)}`;
    const collected = new Map<string, SignedNostrEvent>();
    const targetEose = Math.max(1, Math.min(2, this.getStats().connected));

    return await new Promise<SignedNostrEvent[]>((resolve) => {
      let eoseCount = 0;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timer);
        this.unsubscribe(subId);
        resolve([...collected.values()]);
      };
      const timer = window.setTimeout(finish, timeoutMs);
      this.subscribe(
        subId,
        filters,
        (ev) => {
          collected.set(ev.id, ev);
        },
        () => {
          eoseCount++;
          if (eoseCount >= targetEose) {
            // Brief 120ms grace window so slightly slower relays also deliver
            window.setTimeout(finish, 120);
          }
        }
      );
    });
  }

  private closeConn(entry: RelayConn): void {
    if (entry.reconnectTimer !== null) {
      window.clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    entry.connected = false;
    if (entry.ws) {
      try {
        entry.ws.onclose = null;
        entry.ws.onerror = null;
        entry.ws.onmessage = null;
        entry.ws.close();
      } catch {
        // ignore
      }
      entry.ws = null;
    }
  }

  destroy(): void {
    this.disposed = true;
    this.subs.clear();
    for (const c of this.conns.values()) {
      this.closeConn(c);
    }
    this.conns.clear();
  }
}

/* ============================================================================
 * Per-Book Sync Session (Yjs CRDT + WebRTC P2P Mesh + Encrypted Relay Store)
 * ============================================================================ */

interface PeerSession {
  deviceId: string;
  name: string;
  color: string;
  lastSeen: number;
  pc: RTCPeerConnection | null;
  dc: RTCDataChannel | null;
  p2pConnected: boolean;
  pendingIce: RTCIceCandidateInit[];
  incomingBlobs: Map<string, { fullSha: string; size: number; chunks: string[] }>;
}

class SharedBookRoomSession {
  readonly doc = new Y.Doc();
  readonly yMeta = this.doc.getMap<unknown>("meta");
  readonly yExcerpts = this.doc.getMap<Y.Map<unknown>>("excerpts");
  readonly yCanvasMeta = this.doc.getMap<unknown>("canvasMeta");
  readonly yCanvasNodes = this.doc.getMap<string>("canvasNodes");
  readonly yCanvasEdges = this.doc.getMap<string>("canvasEdges");
  readonly yBlobs = this.doc.getMap<string>("blobs");

  private aesKey!: CryptoKey;
  private blindRoomTag = "";
  private peers = new Map<string, PeerSession>();
  private pathToSyncId = new Map<string, string>();
  private syncIdToPath = new Map<string, string>();
  private appliedHashes = new Map<string, string>();
  private localBlobShas = new Map<string, string>(); // relPath -> actual local sha256 on disk
  private uploadedRelayShas = new Set<string>();
  private inFlightBlobFetches = new Set<string>();
  private remoteWriteDepth = 0;
  private relaySnapshotTimer: number | null = null;
  private cacheSaveTimer: number | null = null;
  private presenceTimer: number | null = null;
  private localScanTimer: number | null = null;
  private dirtyForRelay = false;
  private disposed = false;
  private initialized = false;
  private materializeRunning = false;
  private materializeQueued = false;
  private materializeWaiters: Array<() => void> = [];
  private scanRunning = false;
  private scanQueued = false;
  private scanForceNext = false;

  constructor(
    public config: SharedBookConfig,
    private app: App,
    private repo: BooksRepository,
    private pool: NostrRelayPool,
    private getDeviceIdentity: () => {
      deviceId: string;
      privKeyHex: string;
      memberName: string;
      memberColor: string;
    },
    private onStatusUpdated: () => void,
    private onRemoteApplied: (bookPath: string) => void,
    private onPersistConfig: () => Promise<void>
  ) {}

  private get stateSubId(): string {
    return `st_${this.config.roomId}`;
  }

  private get ephSubId(): string {
    return `ep_${this.config.roomId}`;
  }

  private get cacheFilePath(): string {
    return normalizePath(
      `${this.app.vault.configDir}/plugins/atelier-books/sync-cache/${this.config.roomId}.yjs`
    );
  }

  isWritingRemote(): boolean {
    return this.remoteWriteDepth > 0;
  }

  getStatus(): RoomSyncStatus {
    const now = Date.now();
    const onlinePeers: OnlinePeerInfo[] = [];
    let p2pCount = 0;
    for (const [id, p] of this.peers.entries()) {
      if (now - p.lastSeen > PEER_STALE_MS && !p.p2pConnected) {
        this.cleanupPeerConnection(p);
        this.peers.delete(id);
        continue;
      }
      if (p.p2pConnected) p2pCount++;
      onlinePeers.push({
        deviceId: p.deviceId,
        name: p.name || "メンバー",
        color: p.color || "#7c6bf0",
        lastSeen: p.lastSeen,
        p2pConnected: p.p2pConnected,
      });
    }
    const relayStats = this.pool.getStats();
    return {
      roomId: this.config.roomId,
      bookPath: this.config.bookPath,
      inviteCode: encodeInviteCode(this.config.roomId, this.config.secretHex),
      connectedRelays: relayStats.connected,
      totalRelays: relayStats.total,
      onlinePeers,
      p2pCount,
      syncingBlobs: this.inFlightBlobFetches.size,
      lastSyncedAt: this.config.lastSyncedAt ?? null,
    };
  }

  async start(isInitialHostSeed = false): Promise<void> {
    const keys = await deriveRoomKeys(this.config.roomId, this.config.secretHex);
    this.aesKey = keys.aesKey;
    this.blindRoomTag = keys.blindRoomTag;

    await this.loadLocalYjsCache();

    // Wire Y.Doc observer BEFORE subscribing so incoming updates trigger materialization
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (this.disposed) return;
      this.scheduleSaveLocalYjsCache();
      if (origin === "local") {
        this.dirtyForRelay = true;
        this.broadcastLocalYjsUpdate(update);
        this.scheduleRelayCheckpoint();
      } else {
        void this.materializeYDocToVault();
      }
    });

    if (isInitialHostSeed) {
      await this.scanLocalFolderIntoYDoc(true);
    } else {
      await this.scanLocalFolderIntoYDoc(false);
    }

    this.initialized = true;
    this.subscribeRelayChannels();
    await this.sendPresence();

    if (isInitialHostSeed || this.dirtyForRelay) {
      await this.flushRelayCheckpointNow();
    }

    this.presenceTimer = window.setInterval(() => {
      if (this.disposed) return;
      void this.sendPresence();
      this.onStatusUpdated();
    }, PRESENCE_INTERVAL_MS);
  }

  /**
   * Used when joining via invite code BEFORE a local book folder exists:
   * pulls stored encrypted relay snapshots (or live peer snapshot), resolves the book title,
   * creates the local book folder, and materializes everything!
   */
  async joinAndBootstrapFolder(): Promise<string> {
    const keys = await deriveRoomKeys(this.config.roomId, this.config.secretHex);
    this.aesKey = keys.aesKey;
    this.blindRoomTag = keys.blindRoomTag;

    // Fetch existing encrypted snapshots from decentralized relays
    const storedEvents = await this.pool.queryOnce(
      [{ kinds: [NOSTR_KIND_STATE], "#t": [this.blindRoomTag], limit: 30 }],
      3600
    );
    for (const ev of storedEvents) {
      await this.applyIncomingRelayStateEvent(ev, false);
    }

    const remoteTitle =
      (typeof this.yMeta.get("title") === "string" && String(this.yMeta.get("title")).trim()) ||
      this.config.bookTitle ||
      "共有された本";

    await this.repo.ensureRootFolder();
    const safeTitle = sanitizeFileName(remoteTitle);
    const rootPath = this.repo.getRootPath();
    let folderPath = normalizePath(`${rootPath}/${safeTitle}`);

    // If an unrelated local book folder with the same name already exists, avoid clobbering it unless empty
    let suffix = 2;
    while (this.app.vault.getAbstractFileByPath(folderPath) instanceof TFolder) {
      const existingAlreadyThisRoom = this.config.bookPath === folderPath;
      if (existingAlreadyThisRoom) break;
      folderPath = normalizePath(`${rootPath}/${safeTitle} (${suffix})`);
      suffix++;
    }

    if (!(this.app.vault.getAbstractFileByPath(folderPath) instanceof TFolder)) {
      await this.app.vault.createFolder(folderPath);
    }

    this.config.bookPath = folderPath;
    this.config.bookTitle = remoteTitle;
    await this.saveLocalYjsCacheNow();
    await this.onPersistConfig();

    // Materialize book.md, excerpts, images, and .canvas immediately
    await this.materializeYDocToVault();

    // Now start continuous two-way sync + P2P mesh
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (this.disposed) return;
      this.scheduleSaveLocalYjsCache();
      if (origin === "local") {
        this.dirtyForRelay = true;
        this.broadcastLocalYjsUpdate(update);
        this.scheduleRelayCheckpoint();
      } else {
        void this.materializeYDocToVault();
      }
    });

    this.initialized = true;
    this.subscribeRelayChannels();
    await this.sendPresence();

    this.presenceTimer = window.setInterval(() => {
      if (this.disposed) return;
      void this.sendPresence();
      this.onStatusUpdated();
    }, PRESENCE_INTERVAL_MS);

    return folderPath;
  }

  private subscribeRelayChannels(): void {
    // 1. Persistent encrypted snapshots ("置き手紙")
    this.pool.subscribe(
      this.stateSubId,
      [{ kinds: [NOSTR_KIND_STATE], "#t": [this.blindRoomTag], limit: 40 }],
      (ev) => {
        void this.applyIncomingRelayStateEvent(ev, true);
      }
    );

    // 2. Live ephemeral presence, WebRTC P2P signaling & instant delta fallback (no `since` to stay immune to device clock skew)
    this.pool.subscribe(
      this.ephSubId,
      [{ kinds: [NOSTR_KIND_EPHEMERAL], "#t": [this.blindRoomTag] }],
      (ev) => {
        void this.handleIncomingEphemeralEvent(ev);
      }
    );
  }

  private async applyIncomingRelayStateEvent(
    ev: SignedNostrEvent,
    materializeAfter = true
  ): Promise<void> {
    if (this.disposed) return;
    const dTag = ev.tags.find((t) => t[0] === "d")?.[1] ?? "";
    if (!dTag.startsWith(`${this.blindRoomTag}:state:`)) return;
    const senderDeviceId = dTag.slice(`${this.blindRoomTag}:state:`.length);
    if (senderDeviceId === this.getDeviceIdentity().deviceId && this.initialized) {
      return;
    }
    try {
      const updateBytes = await decryptPayload(this.aesKey, ev.content);
      Y.applyUpdate(this.doc, updateBytes, "remote-relay");
      this.markSyncedNow();
      if (materializeAfter) {
        await this.materializeYDocToVault();
      }
    } catch {
      // ignore undecryptable/foreign event
    }
  }

  private markSyncedNow(): void {
    this.config.lastSyncedAt = Date.now();
    this.onStatusUpdated();
  }

  /* --------------------------------------------------------------------------
   * Local Vault -> Y.Doc Scanning & Diffing
   * -------------------------------------------------------------------------- */

  notifyLocalVaultChange(changedPath?: string): void {
    if (this.disposed || !this.initialized || this.remoteWriteDepth > 0) return;
    if (changedPath) {
      const norm = normalizePath(changedPath);
      if (norm !== this.config.bookPath && !norm.startsWith(`${this.config.bookPath}/`)) {
        return;
      }
    }
    if (this.localScanTimer !== null) {
      window.clearTimeout(this.localScanTimer);
    }
    this.localScanTimer = window.setTimeout(() => {
      this.localScanTimer = null;
      void this.scanLocalFolderIntoYDoc(false);
    }, 320);
  }

  handleLocalChildRenamed(newPath: string, oldPath: string): void {
    const sid = this.pathToSyncId.get(oldPath);
    if (sid) {
      this.pathToSyncId.delete(oldPath);
      this.pathToSyncId.set(newPath, sid);
      this.syncIdToPath.set(sid, newPath);
    }
    this.appliedHashes.delete(oldPath);
    this.notifyLocalVaultChange(newPath);
  }

  async handleBookFolderRenamed(newFolderPath: string): Promise<void> {
    const normNew = normalizePath(newFolderPath);
    const oldPrefix = `${this.config.bookPath}/`;
    this.config.bookPath = normNew;

    const remapMapKeys = <V>(m: Map<string, V>) => {
      const entries = [...m.entries()];
      m.clear();
      for (const [k, v] of entries) {
        if (k.startsWith(oldPrefix)) {
          m.set(`${normNew}/${k.slice(oldPrefix.length)}`, v);
        } else {
          m.set(k, v);
        }
      }
    };
    remapMapKeys(this.pathToSyncId);
    remapMapKeys(this.appliedHashes);
    for (const [sid, p] of [...this.syncIdToPath.entries()]) {
      if (p.startsWith(oldPrefix)) {
        this.syncIdToPath.set(sid, `${normNew}/${p.slice(oldPrefix.length)}`);
      }
    }
    await this.onPersistConfig();
    this.onStatusUpdated();
  }

  async handleLocalFileDeleted(deletedPath: string): Promise<void> {
    if (this.disposed || !this.initialized || this.remoteWriteDepth > 0) return;
    const norm = normalizePath(deletedPath);
    const prefix = `${this.config.bookPath}/`;
    if (!norm.startsWith(prefix)) return;
    const relPath = norm.slice(prefix.length);

    if (relPath.startsWith("images/")) {
      const raw = this.yBlobs.get(relPath);
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as BlobManifestEntry;
          if (!parsed.deleted) {
            parsed.deleted = true;
            parsed.updatedAt = Date.now();
            this.doc.transact(() => {
              this.yBlobs.set(relPath, JSON.stringify(parsed));
            }, "local");
          }
        } catch {
          // ignore
        }
      }
      this.localBlobShas.delete(relPath);
      return;
    }

    const syncId = this.pathToSyncId.get(norm);
    if (syncId) {
      this.pathToSyncId.delete(norm);
      this.syncIdToPath.delete(syncId);
      const yEntry = this.yExcerpts.get(syncId);
      if (yEntry && !yEntry.get("deleted")) {
        this.doc.transact(() => {
          yEntry.set("deleted", true);
          yEntry.set("updatedAt", Date.now());
        }, "local");
      }
    }
  }

  async scanLocalFolderIntoYDoc(forceSeedAll: boolean): Promise<void> {
    if (forceSeedAll) this.scanForceNext = true;
    if (this.scanRunning) {
      this.scanQueued = true;
      return;
    }
    this.scanRunning = true;
    try {
      do {
        this.scanQueued = false;
        const force = this.scanForceNext;
        this.scanForceNext = false;
        await this.scanLocalFolderIntoYDocInner(force);
      } while (this.scanQueued && !this.disposed);
    } finally {
      this.scanRunning = false;
    }
  }

  private async scanLocalFolderIntoYDocInner(forceSeedAll: boolean): Promise<void> {
    if (this.disposed || this.remoteWriteDepth > 0) return;
    const folder = this.app.vault.getAbstractFileByPath(this.config.bookPath);
    if (!(folder instanceof TFolder)) return;

    const books = this.repo.listBooks();
    const bookRec = books.find((b) => b.id === folder.path) ?? null;
    if (!bookRec) return;

    const pendingBlobUploads: Array<{ relPath: string; bytes: Uint8Array; entry: BlobManifestEntry }> = [];

    // 1. Scan images/ directory first so cover & excerpt embeds have blob manifests ready
    const imgFolder = this.app.vault.getAbstractFileByPath(
      normalizePath(`${folder.path}/images`)
    );
    const seenRelImages = new Set<string>();
    if (imgFolder instanceof TFolder) {
      for (const child of imgFolder.children) {
        if (!(child instanceof TFile)) continue;
        const relPath = `images/${child.name}`;
        seenRelImages.add(relPath);
        const buf = await this.app.vault.readBinary(child);
        const bytes = new Uint8Array(buf);
        const fullSha = await sha256Hex(bytes);
        this.localBlobShas.set(relPath, fullSha);

        let existingEntry: BlobManifestEntry | null = null;
        const existingJson = this.yBlobs.get(relPath);
        if (existingJson) {
          try {
            existingEntry = JSON.parse(existingJson) as BlobManifestEntry;
          } catch {
            existingEntry = null;
          }
        }
        if (existingEntry && existingEntry.fullSha === fullSha && !existingEntry.deleted) {
          if (forceSeedAll && !this.uploadedRelayShas.has(existingEntry.relaySha)) {
            pendingBlobUploads.push({ relPath, bytes, entry: existingEntry });
          }
          continue;
        }

        const ext = child.extension.toLowerCase();
        const mime =
          ext === "png"
            ? "image/png"
            : ext === "webp"
              ? "image/webp"
              : ext === "gif"
                ? "image/gif"
                : ext === "svg"
                  ? "image/svg+xml"
                  : "image/jpeg";

        let relayBytes: Uint8Array = bytes;
        let relaySha = fullSha;
        if (bytes.byteLength > MAX_RELAY_DIRECT_BLOB_BYTES) {
          const compressed = await compressImageForRelayFallback(bytes, mime);
          if (compressed) {
            relayBytes = compressed;
            relaySha = await sha256Hex(compressed);
          }
        }
        const relayChunks =
          relayBytes.byteLength <= MAX_RELAY_DIRECT_BLOB_BYTES
            ? Math.ceil(relayBytes.byteLength / RELAY_RAW_CHUNK_BYTES)
            : 0;

        const nextEntry: BlobManifestEntry = {
          relPath,
          fullSha,
          fullSize: bytes.byteLength,
          relaySha,
          relayChunks,
          mime,
          deleted: false,
          updatedAt: Date.now(),
        };
        this.doc.transact(() => {
          this.yBlobs.set(relPath, JSON.stringify(nextEntry));
        }, "local");

        if (relayChunks > 0) {
          pendingBlobUploads.push({ relPath, bytes: relayBytes, entry: nextEntry });
        }
      }
    }

    // 2. Scan book index metadata
    const indexRaw = await this.app.vault.read(bookRec.indexFile);
    const indexHash = await sha256Hex(indexRaw);
    if (forceSeedAll || this.appliedHashes.get(bookRec.indexFile.path) !== indexHash) {
      this.appliedHashes.set(bookRec.indexFile.path, indexHash);
      const canonicalCover = canonicalizeBookPaths(bookRec.meta.cover, folder.path);
      const nextMetaEntries: Array<[string, unknown]> = [
        ["title", bookRec.meta.title],
        ["author", bookRec.meta.author],
        ["publisher", bookRec.meta.publisher],
        ["publishedYear", bookRec.meta.publishedYear],
        ["pageCount", bookRec.meta.pageCount],
        ["isbn", bookRec.meta.isbn],
        ["cover", canonicalCover],
        ["toc", bookRec.meta.toc],
        ["tags", bookRec.meta.tags],
      ];
      const hasMetaDiff = nextMetaEntries.some(
        ([k, v]) => JSON.stringify(this.yMeta.get(k)) !== JSON.stringify(v)
      );
      if (hasMetaDiff || forceSeedAll) {
        this.config.bookTitle = bookRec.meta.title;
        this.doc.transact(() => {
          for (const [k, v] of nextMetaEntries) {
            if (JSON.stringify(this.yMeta.get(k)) !== JSON.stringify(v)) {
              this.yMeta.set(k, v);
            }
          }
        }, "local");
      }
    }

    // 3. Scan excerpt .md files
    const mdChildren = folder.children.filter(
      (c): c is TFile =>
        c instanceof TFile && c.extension === "md" && c.path !== bookRec.indexFile.path
    );
    for (const file of mdChildren) {
      const raw = await this.app.vault.read(file);
      const rawHash = await sha256Hex(raw);
      const parsed = parseMarkdownFrontmatterAndBody(raw);
      let syncId =
        parsed.fields.syncId?.trim() ||
        this.pathToSyncId.get(file.path) ||
        "";

      if (!syncId) {
        // Check if an existing Yjs excerpt already has this exact relName
        for (const [candidateId, ym] of this.yExcerpts.entries()) {
          if (!ym.get("deleted") && ym.get("relName") === file.name) {
            syncId = candidateId;
            break;
          }
        }
      }
      if (!syncId) {
        syncId = `ex_${etc.bytesToHex(utils.randomSecretKey()).slice(0, 16)}`;
      }

      this.pathToSyncId.set(file.path, syncId);
      this.syncIdToPath.set(syncId, file.path);

      // Persist syncId into frontmatter silently if not yet stored
      if (!parsed.fields.syncId) {
        this.remoteWriteDepth++;
        try {
          await this.app.fileManager.processFrontMatter(file, (fm) => {
            fm.syncId = syncId;
          });
          const updatedRaw = await this.app.vault.read(file);
          this.appliedHashes.set(file.path, await sha256Hex(updatedRaw));
        } finally {
          this.remoteWriteDepth--;
        }
      } else if (!forceSeedAll && this.appliedHashes.get(file.path) === rawHash) {
        continue;
      } else {
        this.appliedHashes.set(file.path, rawHash);
      }

      const canonicalBody = canonicalizeBookPaths(parsed.body, folder.path);
      const entryType: EntryType =
        parsed.fields.type === "memo" || parsed.fields.entryType === "memo" ? "memo" : "excerpt";
      const page = parsed.fields.page ?? "";
      const chapter = parsed.fields.chapter ?? "";
      const dogEared = parsed.fields.dogEared === "true";
      const orderNum =
        parsed.fields.order !== undefined && parsed.fields.order !== ""
          ? Number(parsed.fields.order)
          : null;
      const order = orderNum !== null && Number.isFinite(orderNum) ? orderNum : null;
      const by = parsed.fields.by ?? "";
      const byColor = parsed.fields.byColor ?? "";
      const tags = parsed.tags;

      this.doc.transact(() => {
        let ym = this.yExcerpts.get(syncId);
        if (!ym) {
          ym = new Y.Map<unknown>();
          const yBody = new Y.Text();
          if (canonicalBody) yBody.insert(0, canonicalBody);
          ym.set("body", yBody);
          ym.set("relName", file.name);
          ym.set("entryType", entryType);
          ym.set("page", page);
          ym.set("chapter", chapter);
          ym.set("dogEared", dogEared);
          ym.set("order", order);
          ym.set("by", by);
          ym.set("byColor", byColor);
          ym.set("tags", tags);
          ym.set("deleted", false);
          ym.set("updatedAt", Date.now());
          this.yExcerpts.set(syncId, ym);
        } else {
          let yBody = ym.get("body");
          if (!(yBody instanceof Y.Text)) {
            yBody = new Y.Text();
            ym.set("body", yBody);
          }
          applyMinimalYTextDiff(yBody as Y.Text, canonicalBody);
          if (ym.get("relName") !== file.name) ym.set("relName", file.name);
          if (ym.get("entryType") !== entryType) ym.set("entryType", entryType);
          if (ym.get("page") !== page) ym.set("page", page);
          if (ym.get("chapter") !== chapter) ym.set("chapter", chapter);
          if (Boolean(ym.get("dogEared")) !== dogEared) ym.set("dogEared", dogEared);
          if ((ym.get("order") ?? null) !== order) ym.set("order", order);
          if ((ym.get("by") ?? "") !== by) ym.set("by", by);
          if ((ym.get("byColor") ?? "") !== byColor) ym.set("byColor", byColor);
          if (JSON.stringify(ym.get("tags") ?? []) !== JSON.stringify(tags)) ym.set("tags", tags);
          if (ym.get("deleted")) ym.set("deleted", false);
        }
      }, "local");
    }

    // 4. Scan .canvas file inside book folder (node-level & edge-level CRDT merge!)
    const canvasFile = folder.children.find(
      (c): c is TFile => c instanceof TFile && c.extension === "canvas"
    );
    if (canvasFile) {
      const rawCanvas = await this.app.vault.read(canvasFile);
      const canvasHash = await sha256Hex(rawCanvas);
      if (forceSeedAll || this.appliedHashes.get(canvasFile.path) !== canvasHash) {
        this.appliedHashes.set(canvasFile.path, canvasHash);
        try {
          const canonicalCanvasStr = canonicalizeBookPaths(rawCanvas, folder.path);
          const parsedCanvas = JSON.parse(canonicalCanvasStr) as {
            nodes?: Array<{ id: string; [k: string]: unknown }>;
            edges?: Array<{ id: string; [k: string]: unknown }>;
          };
          const nodes = Array.isArray(parsedCanvas.nodes) ? parsedCanvas.nodes : [];
          const edges = Array.isArray(parsedCanvas.edges) ? parsedCanvas.edges : [];
          const nextNodeIds = new Set(nodes.map((n) => n.id).filter(Boolean));
          const nextEdgeIds = new Set(edges.map((e) => e.id).filter(Boolean));

          this.doc.transact(() => {
            if (!this.yCanvasMeta.get("exists")) {
              this.yCanvasMeta.set("exists", true);
            }
            for (const n of nodes) {
              if (!n.id) continue;
              const serialized = JSON.stringify(n);
              if (this.yCanvasNodes.get(n.id) !== serialized) {
                this.yCanvasNodes.set(n.id, serialized);
              }
            }
            for (const existingId of [...this.yCanvasNodes.keys()]) {
              if (!nextNodeIds.has(existingId)) {
                this.yCanvasNodes.delete(existingId);
              }
            }
            for (const e of edges) {
              if (!e.id) continue;
              const serialized = JSON.stringify(e);
              if (this.yCanvasEdges.get(e.id) !== serialized) {
                this.yCanvasEdges.set(e.id, serialized);
              }
            }
            for (const existingId of [...this.yCanvasEdges.keys()]) {
              if (!nextEdgeIds.has(existingId)) {
                this.yCanvasEdges.delete(existingId);
              }
            }
          }, "local");
        } catch {
          // ignore mid-write invalid JSON
        }
      }
    }

    // Upload newly discovered image chunks to relays (await in parallel so closing immediately never drops an image!)
    if (pendingBlobUploads.length > 0) {
      await Promise.all(
        pendingBlobUploads.map((item) => this.uploadRelayBlobChunks(item.entry, item.bytes))
      );
    }
  }

  /* --------------------------------------------------------------------------
   * Y.Doc -> Local Vault Materialization (Conflict-Free Remote Application)
   * -------------------------------------------------------------------------- */

  private materializeYDocToVault(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.materializeWaiters.push(resolve);
      if (this.materializeRunning) {
        this.materializeQueued = true;
        return;
      }
      void this.drainMaterializeQueue();
    });
  }

  private async drainMaterializeQueue(): Promise<void> {
    this.materializeRunning = true;
    try {
      do {
        this.materializeQueued = false;
        await this.materializeYDocToVaultInner();
      } while (this.materializeQueued && !this.disposed);
    } finally {
      this.materializeRunning = false;
      const waiters = this.materializeWaiters.splice(0, this.materializeWaiters.length);
      for (const w of waiters) w();
    }
  }

  private async materializeYDocToVaultInner(): Promise<void> {
    if (this.disposed || !this.config.bookPath) return;
    this.remoteWriteDepth++;
    let changedAnyFile = false;
    try {
      const rawFolder = this.app.vault.getAbstractFileByPath(this.config.bookPath);
      let folder: TFolder;
      if (rawFolder instanceof TFolder) {
        folder = rawFolder;
      } else {
        await this.repo.ensureRootFolder();
        folder = await this.app.vault.createFolder(this.config.bookPath);
      }

      const title =
        (typeof this.yMeta.get("title") === "string" && String(this.yMeta.get("title")).trim()) ||
        this.config.bookTitle ||
        folder.name;
      const author = typeof this.yMeta.get("author") === "string" ? String(this.yMeta.get("author")) : "";
      const publisher =
        typeof this.yMeta.get("publisher") === "string" ? String(this.yMeta.get("publisher")) : "";
      const publishedYear =
        typeof this.yMeta.get("publishedYear") === "number"
          ? (this.yMeta.get("publishedYear") as number)
          : null;
      const pageCount =
        typeof this.yMeta.get("pageCount") === "number"
          ? (this.yMeta.get("pageCount") as number)
          : null;
      const isbn = typeof this.yMeta.get("isbn") === "string" ? String(this.yMeta.get("isbn")) : "";
      const canonicalCover =
        typeof this.yMeta.get("cover") === "string" ? String(this.yMeta.get("cover")) : "";
      const localCover = localizeBookPaths(canonicalCover, folder.path);
      const toc = typeof this.yMeta.get("toc") === "string" ? String(this.yMeta.get("toc")) : "";
      const tags = Array.isArray(this.yMeta.get("tags"))
        ? (this.yMeta.get("tags") as unknown[]).map((t) => String(t))
        : [];

      // 1. Ensure or update Book Index file (<FolderName>.md)
      const safeIndexBase = sanitizeFileName(folder.name);
      const mdFilesInFolder = folder.children.filter(
        (c): c is TFile => c instanceof TFile && c.extension === "md"
      );
      let indexFile =
        mdFilesInFolder.find((f) => f.basename === folder.name) ??
        mdFilesInFolder.find(
          (f) => this.app.metadataCache.getFileCache(f)?.frontmatter?.type === "book"
        ) ??
        null;

      if (!indexFile) {
        const indexPath = normalizePath(`${folder.path}/${safeIndexBase}.md`);
        const lines: string[] = [
          "---",
          "type: book",
          `title: ${yamlString(title)}`,
          `author: ${yamlString(author)}`,
          `publisher: ${yamlString(publisher)}`,
          `published: ${publishedYear ?? ""}`,
          `pages: ${pageCount ?? ""}`,
          `isbn: ${yamlString(isbn)}`,
          `cover: ${yamlString(localCover)}`,
          "pinned: false",
          "shelfOrder: -1000",
        ];
        if (tags.length > 0) {
          lines.push("tags:");
          for (const t of tags) lines.push(`  - ${yamlString(t)}`);
        } else {
          lines.push("tags: []");
        }
        lines.push("---", "", `# ${title}`, "");
        indexFile = await this.app.vault.create(indexPath, lines.join("\n"));
        if (toc) {
          await this.app.fileManager.processFrontMatter(indexFile, (fm) => {
            fm.toc = toc;
          });
        }
        const createdRaw = await this.app.vault.read(indexFile);
        this.appliedHashes.set(indexFile.path, await sha256Hex(createdRaw));
        changedAnyFile = true;
      } else {
        const curFm = this.app.metadataCache.getFileCache(indexFile)?.frontmatter ?? {};
        const needsMetaWrite =
          (curFm.title ?? "") !== title ||
          (curFm.author ?? "") !== author ||
          (curFm.publisher ?? "") !== publisher ||
          (curFm.published ?? null) !== (publishedYear ?? "") ||
          (curFm.pages ?? null) !== (pageCount ?? "") ||
          String(curFm.isbn ?? "") !== isbn ||
          (curFm.cover ?? "") !== localCover ||
          (curFm.toc ?? "") !== toc ||
          JSON.stringify(curFm.tags ?? []) !== JSON.stringify(tags);

        if (needsMetaWrite) {
          await this.app.fileManager.processFrontMatter(indexFile, (fm) => {
            fm.type = "book";
            fm.title = title;
            fm.author = author;
            fm.publisher = publisher;
            fm.published = publishedYear ?? "";
            fm.pages = pageCount ?? "";
            fm.isbn = isbn;
            fm.cover = localCover;
            if (toc) fm.toc = toc;
            fm.tags = tags;
          });
          const updatedRaw = await this.app.vault.read(indexFile);
          this.appliedHashes.set(indexFile.path, await sha256Hex(updatedRaw));
          changedAnyFile = true;
        }
      }
      this.config.bookTitle = title;

      // 2. Materialize Excerpts
      // Refresh local syncId map from existing files if not yet mapped
      for (const f of folder.children) {
        if (!(f instanceof TFile) || f.extension !== "md" || f.path === indexFile.path) continue;
        if (!this.pathToSyncId.has(f.path)) {
          const raw = await this.app.vault.cachedRead(f);
          const parsed = parseMarkdownFrontmatterAndBody(raw);
          if (parsed.fields.syncId) {
            this.pathToSyncId.set(f.path, parsed.fields.syncId);
            this.syncIdToPath.set(parsed.fields.syncId, f.path);
          }
        }
      }

      for (const [syncId, ym] of this.yExcerpts.entries()) {
        const isDeleted = Boolean(ym.get("deleted"));
        const knownPath = this.syncIdToPath.get(syncId);
        let existingFile = knownPath
          ? this.app.vault.getAbstractFileByPath(knownPath)
          : null;

        if (isDeleted) {
          if (existingFile instanceof TFile) {
            try {
              await this.app.fileManager.trashFile(existingFile);
              changedAnyFile = true;
            } catch {
              // ignore
            }
          }
          if (knownPath) this.pathToSyncId.delete(knownPath);
          this.syncIdToPath.delete(syncId);
          continue;
        }

        const yBody = ym.get("body");
        const canonicalBody =
          yBody instanceof Y.Text
            ? yBody.toString()
            : typeof yBody === "string"
              ? yBody
              : "";
        const localBody = localizeBookPaths(canonicalBody, folder.path);
        const relNameRaw =
          typeof ym.get("relName") === "string" && String(ym.get("relName")).trim()
            ? String(ym.get("relName")).trim()
            : `${syncId}.md`;
        const desiredFileName = relNameRaw.endsWith(".md") ? relNameRaw : `${relNameRaw}.md`;
        const entryType: EntryType = ym.get("entryType") === "memo" ? "memo" : "excerpt";
        const page = typeof ym.get("page") === "string" ? String(ym.get("page")) : "";
        const chapter = typeof ym.get("chapter") === "string" ? String(ym.get("chapter")) : "";
        const dogEared = Boolean(ym.get("dogEared"));
        const rawOrder = ym.get("order");
        const order = typeof rawOrder === "number" && Number.isFinite(rawOrder) ? rawOrder : null;
        const by = typeof ym.get("by") === "string" ? String(ym.get("by")) : "";
        const byColor = typeof ym.get("byColor") === "string" ? String(ym.get("byColor")) : "";
        const exTags = Array.isArray(ym.get("tags"))
          ? (ym.get("tags") as unknown[]).map((t) => String(t))
          : [];

        const desiredContent = buildExcerptMarkdown({
          syncId,
          bookIndexBasename: indexFile.basename,
          entryType,
          page,
          chapter,
          dogEared,
          order,
          by,
          byColor,
          tags: exTags,
          body: localBody,
        });
        const desiredHash = await sha256Hex(desiredContent);

        if (!(existingFile instanceof TFile)) {
          // Pick non-colliding filename inside folder
          let targetPath = normalizePath(`${folder.path}/${desiredFileName}`);
          let s = 1;
          while (this.app.vault.getAbstractFileByPath(targetPath)) {
            const stem = desiredFileName.replace(/\.md$/i, "");
            targetPath = normalizePath(`${folder.path}/${stem} (${s}).md`);
            s++;
          }
          const created = await this.app.vault.create(targetPath, desiredContent);
          this.pathToSyncId.set(created.path, syncId);
          this.syncIdToPath.set(syncId, created.path);
          this.appliedHashes.set(created.path, desiredHash);
          changedAnyFile = true;
        } else {
          // Rename smoothly if remote updated page/leading title
          if (existingFile.name !== desiredFileName) {
            const candidateRename = normalizePath(`${folder.path}/${desiredFileName}`);
            if (!this.app.vault.getAbstractFileByPath(candidateRename)) {
              const oldPath = existingFile.path;
              try {
                await this.app.fileManager.renameFile(existingFile, candidateRename);
                this.pathToSyncId.delete(oldPath);
                this.appliedHashes.delete(oldPath);
                this.pathToSyncId.set(existingFile.path, syncId);
                this.syncIdToPath.set(syncId, existingFile.path);
                changedAnyFile = true;
              } catch {
                // ignore rename race
              }
            }
          }

          if (this.appliedHashes.get(existingFile.path) !== desiredHash) {
            const curRaw = await this.app.vault.read(existingFile);
            if (curRaw !== desiredContent) {
              await this.app.vault.modify(existingFile, desiredContent);
              changedAnyFile = true;
            }
            this.appliedHashes.set(existingFile.path, desiredHash);
          }
        }
      }

      // 3. Materialize Canvas (.canvas)
      if (this.yCanvasMeta.get("exists") || this.yCanvasNodes.size > 0) {
        const nodes: unknown[] = [];
        for (const rawNode of this.yCanvasNodes.values()) {
          try {
            const localNodeStr = localizeBookPaths(rawNode, folder.path);
            nodes.push(JSON.parse(localNodeStr));
          } catch {
            // ignore
          }
        }
        const edges: unknown[] = [];
        for (const rawEdge of this.yCanvasEdges.values()) {
          try {
            edges.push(JSON.parse(rawEdge));
          } catch {
            // ignore
          }
        }
        const nextCanvasContent = JSON.stringify({ nodes, edges }, null, 2);
        const nextCanvasHash = await sha256Hex(nextCanvasContent);
        const existingCanvas =
          folder.children.find((c): c is TFile => c instanceof TFile && c.extension === "canvas") ??
          null;
        if (!existingCanvas) {
          const canvasPath = normalizePath(`${folder.path}/${indexFile.basename}.canvas`);
          const createdCanvas = await this.app.vault.create(canvasPath, nextCanvasContent);
          this.appliedHashes.set(createdCanvas.path, nextCanvasHash);
          changedAnyFile = true;
        } else if (this.appliedHashes.get(existingCanvas.path) !== nextCanvasHash) {
          const curCanvasRaw = await this.app.vault.read(existingCanvas);
          if (curCanvasRaw !== nextCanvasContent) {
            await this.app.vault.modify(existingCanvas, nextCanvasContent);
            changedAnyFile = true;
          }
          this.appliedHashes.set(existingCanvas.path, nextCanvasHash);
        }
      }

      // 4. Reconcile Binary Images (delete tombstoned blobs & fetch missing/upgradable blobs)
      for (const [relPath, rawEntry] of this.yBlobs.entries()) {
        let entry: BlobManifestEntry;
        try {
          entry = JSON.parse(rawEntry) as BlobManifestEntry;
        } catch {
          continue;
        }
        const fullLocalPath = normalizePath(`${folder.path}/${relPath}`);
        const localFile = this.app.vault.getAbstractFileByPath(fullLocalPath);

        if (entry.deleted) {
          if (localFile instanceof TFile) {
            try {
              await this.app.fileManager.trashFile(localFile);
              this.localBlobShas.delete(relPath);
              changedAnyFile = true;
            } catch {
              // ignore
            }
          }
          continue;
        }

        let currentSha = this.localBlobShas.get(relPath);
        if (!currentSha && localFile instanceof TFile) {
          const buf = await this.app.vault.readBinary(localFile);
          currentSha = await sha256Hex(new Uint8Array(buf));
          this.localBlobShas.set(relPath, currentSha);
        }

        if (currentSha === entry.fullSha) {
          continue; // Already have exact byte-for-byte original!
        }

        // First: if any P2P peer is connected, ask P2P for the exact full-resolution original!
        const requestedViaP2P = this.requestFullBlobOverP2P(entry);

        // Second: if the file doesn't exist on disk AT ALL yet (e.g. asynchronous "すれ違い" mode!),
        // immediately pull encrypted chunks from decentralized relays!
        if (!(localFile instanceof TFile) && entry.relayChunks > 0) {
          void this.fetchRelayBlobChunks(entry);
        } else if (
          localFile instanceof TFile &&
          currentSha !== entry.fullSha &&
          currentSha !== entry.relaySha &&
          !requestedViaP2P &&
          entry.relayChunks > 0
        ) {
          // Remote replaced an existing image with a newer one while offline
          void this.fetchRelayBlobChunks(entry);
        }
      }
    } finally {
      this.remoteWriteDepth--;
    }

    if (changedAnyFile) {
      this.onRemoteApplied(this.config.bookPath);
    }
  }

  /* --------------------------------------------------------------------------
   * Encrypted Relay Store-and-Forward ("置き手紙" Checkpoints & Image Chunks)
   * -------------------------------------------------------------------------- */

  private hasActiveP2PConnection(): boolean {
    for (const p of this.peers.values()) {
      if (p.p2pConnected) return true;
    }
    return false;
  }

  private scheduleRelayCheckpoint(): void {
    if (this.disposed) return;
    if (this.relaySnapshotTimer !== null) {
      window.clearTimeout(this.relaySnapshotTimer);
    }
    // Fast 1.1s flush when solo so user can close app anytime; relaxed 5.5s checkpoint during active P2P session
    const delayMs = this.hasActiveP2PConnection() ? 5500 : 1100;
    this.relaySnapshotTimer = window.setTimeout(() => {
      this.relaySnapshotTimer = null;
      void this.flushRelayCheckpointNow();
    }, delayMs);
  }

  async flushRelayCheckpointNow(): Promise<void> {
    if (this.disposed || !this.aesKey || !this.blindRoomTag) return;
    if (this.relaySnapshotTimer !== null) {
      window.clearTimeout(this.relaySnapshotTimer);
      this.relaySnapshotTimer = null;
    }
    this.dirtyForRelay = false;
    try {
      const fullState = Y.encodeStateAsUpdate(this.doc);
      const encrypted = await encryptPayload(this.aesKey, fullState, true);
      const id = this.getDeviceIdentity();
      const ev = await signNostrEvent(
        id.privKeyHex,
        NOSTR_KIND_STATE,
        [
          ["d", `${this.blindRoomTag}:state:${id.deviceId}`],
          ["t", this.blindRoomTag],
        ],
        encrypted
      );
      const acks = await this.pool.publish(ev);
      if (acks > 0) {
        this.markSyncedNow();
      }
    } catch {
      // retry on next edit/reconnect
    }
  }

  private async uploadRelayBlobChunks(entry: BlobManifestEntry, relayBytes: Uint8Array): Promise<void> {
    if (this.disposed || entry.relayChunks <= 0) return;
    if (this.uploadedRelayShas.has(entry.relaySha)) return;
    this.uploadedRelayShas.add(entry.relaySha);

    const id = this.getDeviceIdentity();
    const blobTag = `${this.blindRoomTag}_b_${entry.relaySha.slice(0, 16)}`;

    for (let i = 0; i < entry.relayChunks; i++) {
      const slice = relayBytes.subarray(
        i * RELAY_RAW_CHUNK_BYTES,
        (i + 1) * RELAY_RAW_CHUNK_BYTES
      );
      const enc = await encryptPayload(this.aesKey, slice, false);
      const ev = await signNostrEvent(
        id.privKeyHex,
        NOSTR_KIND_STATE,
        [
          ["d", `${this.blindRoomTag}:blob:${entry.relaySha}:${i}`],
          ["t", blobTag],
        ],
        enc
      );
      await this.pool.publish(ev);
    }

    // Notify any currently online non-P2P peers that relay blob chunks are ready!
    await this.sendEphemeral({
      t: "blob-ready",
      from: id.deviceId,
      relPath: entry.relPath,
      relaySha: entry.relaySha,
    });
  }

  private async fetchRelayBlobChunks(entry: BlobManifestEntry): Promise<void> {
    const fetchKey = `relay:${entry.relPath}:${entry.relaySha}`;
    if (this.inFlightBlobFetches.has(fetchKey) || this.disposed) return;
    this.inFlightBlobFetches.add(fetchKey);
    this.onStatusUpdated();

    try {
      const blobTag = `${this.blindRoomTag}_b_${entry.relaySha.slice(0, 16)}`;
      const events = await this.pool.queryOnce(
        [{ kinds: [NOSTR_KIND_STATE], "#t": [blobTag], limit: entry.relayChunks + 4 }],
        4000
      );
      const chunkMap = new Map<number, Uint8Array>();
      const prefix = `${this.blindRoomTag}:blob:${entry.relaySha}:`;
      for (const ev of events) {
        const dTag = ev.tags.find((t) => t[0] === "d")?.[1] ?? "";
        if (!dTag.startsWith(prefix)) continue;
        const idx = Number.parseInt(dTag.slice(prefix.length), 10);
        if (!Number.isFinite(idx) || idx < 0 || idx >= entry.relayChunks) continue;
        if (chunkMap.has(idx)) continue;
        try {
          const dec = await decryptPayload(this.aesKey, ev.content);
          chunkMap.set(idx, dec);
        } catch {
          // ignore bad chunk
        }
      }
      if (chunkMap.size < entry.relayChunks) return;

      let totalLen = 0;
      for (let i = 0; i < entry.relayChunks; i++) {
        const c = chunkMap.get(i);
        if (!c) return;
        totalLen += c.byteLength;
      }
      const assembled = new Uint8Array(totalLen);
      let offset = 0;
      for (let i = 0; i < entry.relayChunks; i++) {
        const c = chunkMap.get(i)!;
        assembled.set(c, offset);
        offset += c.byteLength;
      }
      const verifySha = await sha256Hex(assembled);
      if (verifySha !== entry.relaySha) return;

      // Do not overwrite if P2P already delivered the full lossless original while we were fetching!
      if (this.localBlobShas.get(entry.relPath) === entry.fullSha) return;

      await this.writeSyncedBinaryToVault(entry.relPath, assembled, verifySha);
      this.markSyncedNow();
    } finally {
      this.inFlightBlobFetches.delete(fetchKey);
      this.onStatusUpdated();
    }
  }

  private async writeSyncedBinaryToVault(
    relPath: string,
    bytes: Uint8Array,
    shaHex: string
  ): Promise<void> {
    if (this.disposed || !this.config.bookPath) return;
    this.remoteWriteDepth++;
    try {
      const fullPath = normalizePath(`${this.config.bookPath}/${relPath}`);
      const parentPath = fullPath.includes("/")
        ? fullPath.slice(0, fullPath.lastIndexOf("/"))
        : "";
      if (parentPath && !(this.app.vault.getAbstractFileByPath(parentPath) instanceof TFolder)) {
        await this.app.vault.createFolder(parentPath);
      }
      const existing = this.app.vault.getAbstractFileByPath(fullPath);
      if (existing instanceof TFile) {
        await this.app.vault.modifyBinary(existing, toArrayBuffer(bytes));
      } else {
        await this.app.vault.createBinary(fullPath, toArrayBuffer(bytes));
      }
      this.localBlobShas.set(relPath, shaHex);
    } finally {
      this.remoteWriteDepth--;
    }
    this.onRemoteApplied(this.config.bookPath);
  }

  /* --------------------------------------------------------------------------
   * Automatic WebRTC P2P Mesh & Background Full-Resolution Sync
   * -------------------------------------------------------------------------- */

  private async sendEphemeral(payload: EphemeralEnvelope): Promise<void> {
    if (this.disposed || !this.aesKey) return;
    try {
      const raw = new TextEncoder().encode(JSON.stringify(payload));
      const enc = await encryptPayload(this.aesKey, raw, true);
      const id = this.getDeviceIdentity();
      const ev = await signNostrEvent(
        id.privKeyHex,
        NOSTR_KIND_EPHEMERAL,
        [["t", this.blindRoomTag]],
        enc
      );
      await this.pool.publish(ev);
    } catch {
      // ignore transient network failure
    }
  }

  async sendPresence(): Promise<void> {
    const id = this.getDeviceIdentity();
    await this.sendEphemeral({
      t: "presence",
      from: id.deviceId,
      name: id.memberName || "メンバー",
      color: id.memberColor || "#7c6bf0",
      ts: Date.now(),
    });
  }

  private getOrCreatePeer(remoteId: string, name = "", color = ""): PeerSession {
    let p = this.peers.get(remoteId);
    if (!p) {
      p = {
        deviceId: remoteId,
        name: name || "メンバー",
        color: color || "#7c6bf0",
        lastSeen: Date.now(),
        pc: null,
        dc: null,
        p2pConnected: false,
        pendingIce: [],
        incomingBlobs: new Map(),
      };
      this.peers.set(remoteId, p);
    } else {
      p.lastSeen = Date.now();
      if (name) p.name = name;
      if (color) p.color = color;
    }
    return p;
  }

  private async handleIncomingEphemeralEvent(ev: SignedNostrEvent): Promise<void> {
    if (this.disposed) return;
    let msg: EphemeralEnvelope;
    try {
      const plain = await decryptPayload(this.aesKey, ev.content);
      msg = JSON.parse(new TextDecoder().decode(plain)) as EphemeralEnvelope;
    } catch {
      return;
    }
    const my = this.getDeviceIdentity();
    if (!msg || msg.from === my.deviceId) return;

    if (msg.t === "presence") {
      const peer = this.getOrCreatePeer(msg.from, msg.name, msg.color);
      this.onStatusUpdated();
      this.maybeInitiateWebRtc(peer);
      return;
    }

    if (msg.t === "y-delta") {
      const peer = this.getOrCreatePeer(msg.from);
      if (!peer.p2pConnected) {
        try {
          Y.applyUpdate(this.doc, base64ToBytes(msg.u), "remote-ephemeral");
          this.markSyncedNow();
        } catch {
          // ignore
        }
      }
      return;
    }

    if (msg.t === "blob-ready") {
      const rawEntry = this.yBlobs.get(msg.relPath);
      if (rawEntry) {
        try {
          const entry = JSON.parse(rawEntry) as BlobManifestEntry;
          if (
            !entry.deleted &&
            this.localBlobShas.get(entry.relPath) !== entry.fullSha &&
            this.localBlobShas.get(entry.relPath) !== entry.relaySha
          ) {
            void this.fetchRelayBlobChunks(entry);
          }
        } catch {
          // ignore
        }
      }
      return;
    }

    // Targeted WebRTC signaling messages
    if ("to" in msg && msg.to !== my.deviceId) return;

    if (msg.t === "rtc-hello") {
      const peer = this.getOrCreatePeer(msg.from, msg.name, msg.color);
      this.onStatusUpdated();
      this.maybeInitiateWebRtc(peer, true);
      return;
    }

    if (msg.t === "rtc-offer") {
      const peer = this.getOrCreatePeer(msg.from, msg.name, msg.color);
      await this.acceptWebRtcOffer(peer, msg.sdp);
      return;
    }

    if (msg.t === "rtc-answer") {
      const peer = this.peers.get(msg.from);
      if (peer?.pc && peer.pc.signalingState === "have-local-offer") {
        try {
          await peer.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
          await this.flushPendingIce(peer);
        } catch {
          // ignore
        }
      }
      return;
    }

    if (msg.t === "rtc-ice") {
      const peer = this.peers.get(msg.from);
      if (!peer) return;
      if (peer.pc && peer.pc.remoteDescription) {
        try {
          await peer.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } catch {
          // ignore
        }
      } else {
        peer.pendingIce.push(msg.candidate);
      }
    }
  }

  private maybeInitiateWebRtc(peer: PeerSession, force = false): void {
    if (typeof RTCPeerConnection === "undefined") return;
    if (peer.p2pConnected) return;
    if (
      peer.pc &&
      !force &&
      peer.pc.connectionState !== "failed" &&
      peer.pc.connectionState !== "closed" &&
      peer.pc.connectionState !== "disconnected"
    ) {
      return;
    }

    const my = this.getDeviceIdentity();
    // Deterministic initiator election prevents simultaneous SDP offer glare
    if (my.deviceId > peer.deviceId) {
      void this.sendEphemeral({
        t: "rtc-hello",
        from: my.deviceId,
        to: peer.deviceId,
        name: my.memberName || "メンバー",
        color: my.memberColor || "#7c6bf0",
      });
      return;
    }

    this.cleanupPeerConnection(peer);
    const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
    peer.pc = pc;
    this.wirePeerConnectionEvents(peer, pc);

    const dc = pc.createDataChannel("ab-sync", { ordered: true });
    this.wireDataChannel(peer, dc);

    void (async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await this.sendEphemeral({
          t: "rtc-offer",
          from: my.deviceId,
          to: peer.deviceId,
          sdp: offer,
          name: my.memberName || "メンバー",
          color: my.memberColor || "#7c6bf0",
        });
      } catch {
        this.cleanupPeerConnection(peer);
      }
    })();
  }

  private async acceptWebRtcOffer(
    peer: PeerSession,
    offer: RTCSessionDescriptionInit
  ): Promise<void> {
    if (typeof RTCPeerConnection === "undefined") return;
    this.cleanupPeerConnection(peer);
    const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
    peer.pc = pc;
    this.wirePeerConnectionEvents(peer, pc);
    pc.ondatachannel = (ev) => {
      this.wireDataChannel(peer, ev.channel);
    };

    try {
      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      await this.flushPendingIce(peer);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const my = this.getDeviceIdentity();
      await this.sendEphemeral({
        t: "rtc-answer",
        from: my.deviceId,
        to: peer.deviceId,
        sdp: answer,
      });
    } catch {
      this.cleanupPeerConnection(peer);
    }
  }

  private async flushPendingIce(peer: PeerSession): Promise<void> {
    if (!peer.pc || !peer.pc.remoteDescription) return;
    const queue = peer.pendingIce.splice(0, peer.pendingIce.length);
    for (const cand of queue) {
      try {
        await peer.pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch {
        // ignore
      }
    }
  }

  private wirePeerConnectionEvents(peer: PeerSession, pc: RTCPeerConnection): void {
    const my = this.getDeviceIdentity();
    pc.onicecandidate = (ev) => {
      if (!ev.candidate || this.disposed) return;
      void this.sendEphemeral({
        t: "rtc-ice",
        from: my.deviceId,
        to: peer.deviceId,
        candidate: ev.candidate.toJSON(),
      });
    };
    pc.onconnectionstatechange = () => {
      if (peer.pc !== pc) return;
      if (
        pc.connectionState === "failed" ||
        pc.connectionState === "closed" ||
        pc.connectionState === "disconnected"
      ) {
        const wasConnected = peer.p2pConnected;
        peer.p2pConnected = false;
        if (wasConnected) {
          this.onStatusUpdated();
          // If we have unsaved edits when P2P drops, immediately checkpoint to relay!
          if (this.dirtyForRelay) {
            void this.flushRelayCheckpointNow();
          }
        }
      }
    };
  }

  private wireDataChannel(peer: PeerSession, dc: RTCDataChannel): void {
    peer.dc = dc;
    dc.onopen = () => {
      if (this.disposed) return;
      peer.p2pConnected = true;
      peer.lastSeen = Date.now();
      this.onStatusUpdated();

      // Automatic background full CRDT handshake + missing/full-res image upgrade!
      const my = this.getDeviceIdentity();
      const sv = bytesToBase64(Y.encodeStateVector(this.doc));
      this.sendDataChannelPacket(peer, {
        t: "hello",
        from: my.deviceId,
        name: my.memberName || "メンバー",
        color: my.memberColor || "#7c6bf0",
        sv,
      });
      this.triggerBackgroundFullBlobSyncWithPeer(peer);
    };

    dc.onclose = () => {
      if (peer.dc === dc) {
        peer.p2pConnected = false;
        this.onStatusUpdated();
      }
    };

    dc.onmessage = (ev) => {
      if (this.disposed) return;
      peer.lastSeen = Date.now();
      try {
        const pkt = JSON.parse(String(ev.data)) as DataChannelPacket;
        void this.handleDataChannelPacket(peer, pkt);
      } catch {
        // ignore malformed packet
      }
    };
  }

  private sendDataChannelPacket(peer: PeerSession, pkt: DataChannelPacket): boolean {
    if (!peer.dc || peer.dc.readyState !== "open") return false;
    try {
      peer.dc.send(JSON.stringify(pkt));
      return true;
    } catch {
      return false;
    }
  }

  private async handleDataChannelPacket(
    peer: PeerSession,
    pkt: DataChannelPacket
  ): Promise<void> {
    if (pkt.t === "hello") {
      if (pkt.name) peer.name = pkt.name;
      if (pkt.color) peer.color = pkt.color;
      this.onStatusUpdated();
      const remoteSv = base64ToBytes(pkt.sv);
      const diff = Y.encodeStateAsUpdate(this.doc, remoteSv);
      this.sendDataChannelPacket(peer, { t: "update", u: bytesToBase64(diff) });
      this.sendDataChannelPacket(peer, {
        t: "sv",
        sv: bytesToBase64(Y.encodeStateVector(this.doc)),
      });
      return;
    }

    if (pkt.t === "sv") {
      const remoteSv = base64ToBytes(pkt.sv);
      const diff = Y.encodeStateAsUpdate(this.doc, remoteSv);
      if (diff.byteLength > 2) {
        this.sendDataChannelPacket(peer, { t: "update", u: bytesToBase64(diff) });
      }
      return;
    }

    if (pkt.t === "update") {
      Y.applyUpdate(this.doc, base64ToBytes(pkt.u), "remote-p2p");
      this.markSyncedNow();
      return;
    }

    if (pkt.t === "blob-req") {
      await this.streamBlobToPeer(peer, pkt.relPath, pkt.fullSha);
      return;
    }

    if (pkt.t === "blob-start") {
      peer.incomingBlobs.set(pkt.relPath, {
        fullSha: pkt.fullSha,
        size: pkt.size,
        chunks: [],
      });
      this.inFlightBlobFetches.add(`p2p:${pkt.relPath}`);
      this.onStatusUpdated();
      return;
    }

    if (pkt.t === "blob-chunk") {
      const slot = peer.incomingBlobs.get(pkt.relPath);
      if (slot && slot.fullSha === pkt.fullSha) {
        slot.chunks[pkt.idx] = pkt.b64;
      }
      return;
    }

    if (pkt.t === "blob-end") {
      const slot = peer.incomingBlobs.get(pkt.relPath);
      peer.incomingBlobs.delete(pkt.relPath);
      this.inFlightBlobFetches.delete(`p2p:${pkt.relPath}`);
      this.onStatusUpdated();
      if (!slot || slot.fullSha !== pkt.fullSha) return;

      const decodedChunks = slot.chunks.map((b64) => base64ToBytes(b64));
      let total = 0;
      for (const c of decodedChunks) total += c.byteLength;
      const fullBytes = new Uint8Array(total);
      let offset = 0;
      for (const c of decodedChunks) {
        fullBytes.set(c, offset);
        offset += c.byteLength;
      }
      const actualSha = await sha256Hex(fullBytes);
      if (actualSha !== pkt.fullSha) return;

      await this.writeSyncedBinaryToVault(pkt.relPath, fullBytes, actualSha);
      this.markSyncedNow();
    }
  }

  private triggerBackgroundFullBlobSyncWithPeer(peer: PeerSession): void {
    for (const rawEntry of this.yBlobs.values()) {
      try {
        const entry = JSON.parse(rawEntry) as BlobManifestEntry;
        if (entry.deleted) continue;
        if (this.localBlobShas.get(entry.relPath) !== entry.fullSha) {
          this.sendDataChannelPacket(peer, {
            t: "blob-req",
            relPath: entry.relPath,
            fullSha: entry.fullSha,
          });
        }
      } catch {
        // ignore
      }
    }
  }

  private requestFullBlobOverP2P(entry: BlobManifestEntry): boolean {
    let sent = false;
    for (const peer of this.peers.values()) {
      if (peer.p2pConnected) {
        if (
          this.sendDataChannelPacket(peer, {
            t: "blob-req",
            relPath: entry.relPath,
            fullSha: entry.fullSha,
          })
        ) {
          sent = true;
          break;
        }
      }
    }
    return sent;
  }

  private async streamBlobToPeer(
    peer: PeerSession,
    relPath: string,
    expectedFullSha: string
  ): Promise<void> {
    if (!this.config.bookPath) return;
    const file = this.app.vault.getAbstractFileByPath(
      normalizePath(`${this.config.bookPath}/${relPath}`)
    );
    if (!(file instanceof TFile)) return;
    const buf = await this.app.vault.readBinary(file);
    const bytes = new Uint8Array(buf);
    const sha = await sha256Hex(bytes);
    if (sha !== expectedFullSha) return;

    if (
      !this.sendDataChannelPacket(peer, {
        t: "blob-start",
        relPath,
        fullSha: sha,
        size: bytes.byteLength,
      })
    ) {
      return;
    }

    const totalChunks = Math.ceil(bytes.byteLength / WEBRTC_BLOB_CHUNK_BYTES);
    for (let i = 0; i < totalChunks; i++) {
      if (!peer.dc || peer.dc.readyState !== "open") return;
      // Smooth WebRTC DataChannel backpressure control for large images
      while (peer.dc.bufferedAmount > 256 * 1024) {
        await new Promise((r) => window.setTimeout(r, 25));
        if (!peer.dc || peer.dc.readyState !== "open") return;
      }
      const slice = bytes.subarray(
        i * WEBRTC_BLOB_CHUNK_BYTES,
        (i + 1) * WEBRTC_BLOB_CHUNK_BYTES
      );
      this.sendDataChannelPacket(peer, {
        t: "blob-chunk",
        relPath,
        fullSha: sha,
        idx: i,
        b64: bytesToBase64(slice),
      });
    }
    this.sendDataChannelPacket(peer, {
      t: "blob-end",
      relPath,
      fullSha: sha,
    });
  }

  private broadcastLocalYjsUpdate(update: Uint8Array): void {
    const b64 = bytesToBase64(update);
    let allOnlinePeersAreP2P = true;
    let onlineCount = 0;

    for (const peer of this.peers.values()) {
      if (Date.now() - peer.lastSeen <= PEER_STALE_MS || peer.p2pConnected) {
        onlineCount++;
        if (peer.p2pConnected) {
          this.sendDataChannelPacket(peer, { t: "update", u: b64 });
        } else {
          allOnlinePeersAreP2P = false;
        }
      }
    }

    // If any peer is online without direct WebRTC (or still handshaking) and delta is compact, stream instant encrypted delta
    if (onlineCount === 0 || !allOnlinePeersAreP2P) {
      if (update.byteLength <= 26 * 1024) {
        const my = this.getDeviceIdentity();
        void this.sendEphemeral({
          t: "y-delta",
          from: my.deviceId,
          u: b64,
        });
      }
    }
  }

  /* --------------------------------------------------------------------------
   * Local Yjs Binary Cache Persistence (.obsidian/plugins/atelier-books/sync-cache)
   * -------------------------------------------------------------------------- */

  private async loadLocalYjsCache(): Promise<void> {
    try {
      if (await this.app.vault.adapter.exists(this.cacheFilePath)) {
        const buf = await this.app.vault.adapter.readBinary(this.cacheFilePath);
        if (buf.byteLength > 0) {
          Y.applyUpdate(this.doc, new Uint8Array(buf), "cache");
        }
      }
    } catch {
      // ignore corrupted/absent cache
    }
  }

  private scheduleSaveLocalYjsCache(): void {
    if (this.cacheSaveTimer !== null) {
      window.clearTimeout(this.cacheSaveTimer);
    }
    this.cacheSaveTimer = window.setTimeout(() => {
      this.cacheSaveTimer = null;
      void this.saveLocalYjsCacheNow();
    }, 800);
  }

  private async saveLocalYjsCacheNow(preEncoded?: Uint8Array): Promise<void> {
    try {
      const bytes = preEncoded ?? Y.encodeStateAsUpdate(this.doc);
      const cacheDir = normalizePath(
        `${this.app.vault.configDir}/plugins/atelier-books/sync-cache`
      );
      if (!(await this.app.vault.adapter.exists(cacheDir))) {
        await this.app.vault.adapter.mkdir(cacheDir);
      }
      await this.app.vault.adapter.writeBinary(this.cacheFilePath, toArrayBuffer(bytes));
    } catch {
      // ignore cache write failure
    }
  }

  async forceResyncNow(): Promise<void> {
    await this.scanLocalFolderIntoYDoc(true);
    await this.flushRelayCheckpointNow();
    const stored = await this.pool.queryOnce(
      [{ kinds: [NOSTR_KIND_STATE], "#t": [this.blindRoomTag], limit: 40 }],
      3500
    );
    for (const ev of stored) {
      await this.applyIncomingRelayStateEvent(ev, false);
    }
    await this.materializeYDocToVault();
    await this.sendPresence();
  }

  private cleanupPeerConnection(peer: PeerSession): void {
    peer.p2pConnected = false;
    if (peer.dc) {
      try {
        peer.dc.onopen = null;
        peer.dc.onclose = null;
        peer.dc.onmessage = null;
        peer.dc.close();
      } catch {
        // ignore
      }
      peer.dc = null;
    }
    if (peer.pc) {
      try {
        peer.pc.onicecandidate = null;
        peer.pc.onconnectionstatechange = null;
        peer.pc.close();
      } catch {
        // ignore
      }
      peer.pc = null;
    }
  }

  destroy(): void {
    const finalSnapshot = Y.encodeStateAsUpdate(this.doc);
    if (this.dirtyForRelay) {
      void this.flushRelayCheckpointNow();
    }
    this.disposed = true;
    this.pool.unsubscribe(this.stateSubId);
    this.pool.unsubscribe(this.ephSubId);
    if (this.relaySnapshotTimer !== null) window.clearTimeout(this.relaySnapshotTimer);
    if (this.cacheSaveTimer !== null) window.clearTimeout(this.cacheSaveTimer);
    if (this.presenceTimer !== null) window.clearInterval(this.presenceTimer);
    if (this.localScanTimer !== null) window.clearTimeout(this.localScanTimer);
    for (const p of this.peers.values()) {
      this.cleanupPeerConnection(p);
    }
    this.peers.clear();
    void this.saveLocalYjsCacheNow(finalSnapshot);
    this.doc.destroy();
  }
}

/* ============================================================================
 * Top-Level AtelierSyncEngine (Orchestrates All Shared Books in the Vault)
 * ============================================================================ */

export class AtelierSyncEngine {
  private pool: NostrRelayPool;
  private sessions = new Map<string, SharedBookRoomSession>(); // roomId -> session
  private listeners = new Set<() => void>();
  private started = false;
  private disposed = false;

  constructor(
    private app: App,
    private repo: BooksRepository,
    private getSettings: () => AtelierBooksSettings,
    private saveSettings: () => Promise<void>,
    private onBookRemoteUpdated: (bookPath: string) => void
  ) {
    this.pool = new NostrRelayPool(
      () => {
        const custom = (this.getSettings().customRelays ?? [])
          .map((u) => u.trim())
          .filter((u) => /^wss?:\/\//i.test(u));
        return custom.length > 0 ? custom : DEFAULT_SYNC_RELAYS;
      },
      () => this.emitStatusChange()
    );
  }

  onStatusChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emitStatusChange(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        // ignore listener error
      }
    }
  }

  private ensureDeviceIdentity(): {
    deviceId: string;
    privKeyHex: string;
    memberName: string;
    memberColor: string;
  } {
    const s = this.getSettings();
    let dirty = false;
    if (!s.syncDeviceId) {
      s.syncDeviceId = `dev_${etc.bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(6)))}`;
      dirty = true;
    }
    if (!s.syncNostrKey || s.syncNostrKey.length !== 64) {
      s.syncNostrKey = etc.bytesToHex(utils.randomSecretKey());
      dirty = true;
    }
    if (dirty) {
      void this.saveSettings();
    }
    return {
      deviceId: s.syncDeviceId,
      privKeyHex: s.syncNostrKey,
      memberName: s.memberName.trim(),
      memberColor: s.memberColor || "#7c6bf0",
    };
  }

  private normalizeBookPath(p: string): string {
    return normalizePath(p).replace(/^\/+|\/+$/g, "").normalize("NFC");
  }

  getSharedConfigForBook(bookPath: string): SharedBookConfig | null {
    const target = this.normalizeBookPath(bookPath);
    if (!target) return null;
    const map = this.getSettings().sharedBooks ?? {};
    for (const cfg of Object.values(map)) {
      if (this.normalizeBookPath(cfg.bookPath) === target) {
        return cfg;
      }
    }
    return null;
  }

  isBookShared(bookPath: string): boolean {
    return this.getSharedConfigForBook(bookPath) !== null;
  }

  getStatusForBook(bookPath: string): RoomSyncStatus | null {
    const cfg = this.getSharedConfigForBook(bookPath);
    if (!cfg) return null;
    const session = this.sessions.get(cfg.roomId);
    if (!session) {
      return {
        roomId: cfg.roomId,
        bookPath: cfg.bookPath,
        inviteCode: encodeInviteCode(cfg.roomId, cfg.secretHex),
        connectedRelays: this.pool.getStats().connected,
        totalRelays: this.pool.getStats().total,
        onlinePeers: [],
        p2pCount: 0,
        syncingBlobs: 0,
        lastSyncedAt: cfg.lastSyncedAt ?? null,
      };
    }
    return session.getStatus();
  }

  getAllSharedStatuses(): RoomSyncStatus[] {
    const map = this.getSettings().sharedBooks ?? {};
    return Object.values(map)
      .map((cfg) => this.getStatusForBook(cfg.bookPath))
      .filter((s): s is RoomSyncStatus => s !== null);
  }

  startAfterLayoutReady(): void {
    if (this.started || this.disposed) return;
    this.started = true;

    const sharedMap = this.getSettings().sharedBooks ?? {};
    const configs = Object.values(sharedMap);
    for (const cfg of configs) {
      void this.spawnSession(cfg, false);
    }
  }

  private async spawnSession(
    cfg: SharedBookConfig,
    isInitialHostSeed: boolean
  ): Promise<SharedBookRoomSession> {
    const existing = this.sessions.get(cfg.roomId);
    if (existing) return existing;

    const session = new SharedBookRoomSession(
      cfg,
      this.app,
      this.repo,
      this.pool,
      () => this.ensureDeviceIdentity(),
      () => this.emitStatusChange(),
      (bookPath) => {
        this.emitStatusChange();
        this.onBookRemoteUpdated(bookPath);
      },
      async () => {
        const s = this.getSettings();
        s.sharedBooks = s.sharedBooks ?? {};
        s.sharedBooks[cfg.roomId] = cfg;
        await this.saveSettings();
      }
    );
    this.sessions.set(cfg.roomId, session);
    await session.start(isInitialHostSeed);
    this.emitStatusChange();
    return session;
  }

  async shareBook(bookPath: string, bookTitle: string): Promise<RoomSyncStatus> {
    const existingCfg = this.getSharedConfigForBook(bookPath);
    if (existingCfg) {
      await this.spawnSession(existingCfg, false);
      return this.getStatusForBook(bookPath)!;
    }

    this.ensureDeviceIdentity();
    const { roomId, secretHex } = generateNewRoomCredentials();
    const cfg: SharedBookConfig = {
      roomId,
      secretHex,
      bookPath: normalizePath(bookPath),
      bookTitle,
      joinedAt: Date.now(),
    };
    const s = this.getSettings();
    s.sharedBooks = s.sharedBooks ?? {};
    s.sharedBooks[roomId] = cfg;
    await this.saveSettings();

    const session = await this.spawnSession(cfg, true);
    return session.getStatus();
  }

  async joinSharedBook(rawInviteCode: string): Promise<{ bookPath: string; status: RoomSyncStatus }> {
    const creds = decodeInviteCode(rawInviteCode);
    if (!creds) {
      throw new Error("招待コードの形式が正しくありません（abshare1:... を入力してください）");
    }

    const s = this.getSettings();
    s.sharedBooks = s.sharedBooks ?? {};
    const existing = s.sharedBooks[creds.roomId];
    if (existing && this.app.vault.getAbstractFileByPath(existing.bookPath) instanceof TFolder) {
      const session = await this.spawnSession(existing, false);
      await session.forceResyncNow();
      return { bookPath: existing.bookPath, status: session.getStatus() };
    }

    this.ensureDeviceIdentity();
    const cfg: SharedBookConfig = {
      roomId: creds.roomId,
      secretHex: creds.secretHex,
      bookPath: "",
      bookTitle: "共有された本",
      joinedAt: Date.now(),
    };

    const session = new SharedBookRoomSession(
      cfg,
      this.app,
      this.repo,
      this.pool,
      () => this.ensureDeviceIdentity(),
      () => this.emitStatusChange(),
      (bookPath) => {
        this.emitStatusChange();
        this.onBookRemoteUpdated(bookPath);
      },
      async () => {
        const cur = this.getSettings();
        cur.sharedBooks = cur.sharedBooks ?? {};
        cur.sharedBooks[cfg.roomId] = cfg;
        await this.saveSettings();
      }
    );
    this.sessions.set(cfg.roomId, session);
    const createdFolderPath = await session.joinAndBootstrapFolder();
    this.emitStatusChange();
    return { bookPath: createdFolderPath, status: session.getStatus() };
  }

  async unshareBook(bookPath: string): Promise<void> {
    const cfg = this.getSharedConfigForBook(bookPath);
    if (!cfg) return;
    const session = this.sessions.get(cfg.roomId);
    if (session) {
      session.destroy();
      this.sessions.delete(cfg.roomId);
    }
    const s = this.getSettings();
    if (s.sharedBooks) {
      delete s.sharedBooks[cfg.roomId];
      await this.saveSettings();
    }
    this.emitStatusChange();
  }

  async forceResyncBook(bookPath: string): Promise<void> {
    const cfg = this.getSharedConfigForBook(bookPath);
    if (!cfg) return;
    const session = await this.spawnSession(cfg, false);
    await session.forceResyncNow();
    new Notice("共有データを最新状態に同期しました");
  }

  handleVaultCreateOrModify(filePath: string): void {
    const norm = normalizePath(filePath);
    for (const session of this.sessions.values()) {
      if (session.isWritingRemote()) continue;
      if (
        norm === session.config.bookPath ||
        norm.startsWith(`${session.config.bookPath}/`)
      ) {
        session.notifyLocalVaultChange(norm);
      }
    }
  }

  handleVaultDelete(filePath: string): void {
    const norm = normalizePath(filePath);
    for (const session of this.sessions.values()) {
      if (session.isWritingRemote()) continue;
      if (this.normalizeBookPath(norm) === this.normalizeBookPath(session.config.bookPath)) {
        // User deleted the entire shared book folder locally -> detach sync cleanly
        void this.unshareBook(session.config.bookPath);
        continue;
      }
      if (norm.startsWith(`${session.config.bookPath}/`)) {
        void session.handleLocalFileDeleted(norm);
      }
    }
  }

  handleVaultRename(newPath: string, oldPath: string): void {
    const normNew = normalizePath(newPath);
    const normOld = normalizePath(oldPath);
    for (const session of this.sessions.values()) {
      if (session.isWritingRemote()) continue;
      if (this.normalizeBookPath(normOld) === this.normalizeBookPath(session.config.bookPath)) {
        void session.handleBookFolderRenamed(normNew);
        continue;
      }
      if (
        normNew.startsWith(`${session.config.bookPath}/`) ||
        normOld.startsWith(`${session.config.bookPath}/`)
      ) {
        session.handleLocalChildRenamed(normNew, normOld);
      }
    }
  }

  flushAllOnAppHide(): void {
    for (const session of this.sessions.values()) {
      void session.flushRelayCheckpointNow();
    }
  }

  handleAppWake(): void {
    if (this.sessions.size === 0) return;
    this.pool.reconnectAllNow();
    for (const session of this.sessions.values()) {
      void session.sendPresence();
    }
  }

  broadcastMemberProfileChanged(): void {
    for (const session of this.sessions.values()) {
      void session.sendPresence();
    }
  }

  destroy(): void {
    this.disposed = true;
    for (const session of this.sessions.values()) {
      session.destroy();
    }
    this.sessions.clear();
    this.pool.destroy();
    this.listeners.clear();
  }
}
