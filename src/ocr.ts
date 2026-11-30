import { requestUrl } from "obsidian";

export type WritingMode = "vertical" | "horizontal";

export interface OcrGlyph {
  index: number;
  text: string;
  lineIndex: number;
}

export interface OcrLine {
  lineIndex: number;
  glyphs: OcrGlyph[];
  text: string;
  indentChars: number;
}

export interface OcrRawData {
  pageW: number;
  pageH: number;
  bodySize: number;
  glyphs: RawGlyph[];
}

export interface OcrPageResult {
  writingMode: WritingMode;
  skewDegrees: number;
  detectedPageNumber: string;
  lines: OcrLine[];
  glyphs: OcrGlyph[];
  raw: OcrRawData;
}

interface RawVertex {
  x?: number;
  y?: number;
}

interface RawSymbol {
  text?: string;
  boundingBox?: { vertices?: RawVertex[] };
}

interface RawWord {
  symbols?: RawSymbol[];
}

interface RawParagraph {
  words?: RawWord[];
}

interface RawBlock {
  paragraphs?: RawParagraph[];
}

interface RawPage {
  width?: number;
  height?: number;
  blocks?: RawBlock[];
}

interface RawGlyph {
  text: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  paraId: number;
  wordId: number;
}

interface ServiceAccountJson {
  type?: string;
  client_email?: string;
  private_key?: string;
  token_uri?: string;
}

const MAX_IMAGE_DIM = 2200;
const JPEG_QUALITY = 0.90;

let cachedBearerToken: { token: string; expiresAt: number; email: string } | null = null;

function base64UrlEncode(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(cleaned);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function getBearerTokenFromServiceAccount(sa: ServiceAccountJson): Promise<string> {
  const email = sa.client_email?.trim();
  const privateKeyPem = sa.private_key?.trim();
  const tokenUri = sa.token_uri?.trim() || "https://oauth2.googleapis.com/token";
  if (!email || !privateKeyPem) {
    throw new Error("サービスアカウントJSONに client_email / private_key が含まれていません");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (
    cachedBearerToken &&
    cachedBearerToken.email === email &&
    cachedBearerToken.expiresAt > nowSec + 60
  ) {
    return cachedBearerToken.token;
  }

  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: email,
      scope: "https://www.googleapis.com/auth/cloud-vision",
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const signingInput = `${header}.${claim}`;

  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );
  const jwt = `${signingInput}.${base64UrlEncode(new Uint8Array(sigBuf))}`;

  const tokenRes = await requestUrl({
    url: tokenUri,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${encodeURIComponent(jwt)}`,
  });

  if (tokenRes.status >= 400 || !tokenRes.json?.access_token) {
    const msg = tokenRes.json?.error_description || tokenRes.json?.error || `HTTP ${tokenRes.status}`;
    throw new Error(`Google認証エラー: ${msg}`);
  }

  const token: string = tokenRes.json.access_token;
  const expiresIn: number = Number(tokenRes.json.expires_in) || 3500;
  cachedBearerToken = { token, expiresAt: nowSec + expiresIn, email };
  return token;
}

function median(nums: number[]): number {
  const valid = nums.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (valid.length === 0) return 0;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 0 ? (valid[mid - 1] + valid[mid]) / 2 : valid[mid];
}

function normalizeKanjiPageNumber(raw: string): string | null {
  const trimmed = raw.trim().replace(/^[pP頁.\s\-–—]+|[pP頁.\s\-–—]+$/g, "");
  if (!trimmed) return null;
  const fullToHalf = trimmed.replace(/[０-９]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  );
  if (/^\d{1,4}$/.test(fullToHalf)) {
    const n = Number.parseInt(fullToHalf, 10);
    if (n >= 1 && n <= 2500) return String(n);
  }
  const kanjiMap: Record<string, string> = {
    "〇": "0", "零": "0", "一": "1", "二": "2", "三": "3",
    "四": "4", "五": "5", "六": "6", "七": "7", "八": "8", "九": "9",
  };
  if (/^[〇零一二三四五六七八九]{1,4}$/.test(trimmed)) {
    const digits = Array.from(trimmed).map((c) => kanjiMap[c]).join("");
    const n = Number.parseInt(digits, 10);
    if (n >= 1 && n <= 2500) return String(n);
  }
  return null;
}

async function prepareImageBase64(
  file: File,
  enhanceForVision = true
): Promise<{ base64: string; width: number; height: number }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("画像の読み込みに失敗しました"));
      el.src = url;
    });

    const maxDim = enhanceForVision ? MAX_IMAGE_DIM : 1800;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas context unavailable");
    ctx.drawImage(img, 0, 0, width, height);

    // For Cloud Vision: flatten shadows & boost grayscale contrast.
    // For Gemini: preserve full color so Gemini can distinguish colored pen marks/underlines from black printed ink!
    if (enhanceForVision) {
      try {
        const imgData = ctx.getImageData(0, 0, width, height);
        const data = imgData.data;

        const bgW = Math.max(16, Math.round(width / 32));
        const bgH = Math.max(16, Math.round(height / 32));
        const smallCanvas = document.createElement("canvas");
        smallCanvas.width = bgW;
        smallCanvas.height = bgH;
        const smallCtx = smallCanvas.getContext("2d");
        const bgCanvas = document.createElement("canvas");
        bgCanvas.width = width;
        bgCanvas.height = height;
        const bgCtx = bgCanvas.getContext("2d");

        if (smallCtx && bgCtx) {
          smallCtx.drawImage(canvas, 0, 0, bgW, bgH);
          bgCtx.imageSmoothingEnabled = true;
          bgCtx.drawImage(smallCanvas, 0, 0, width, height);
          const bgData = bgCtx.getImageData(0, 0, width, height).data;

          const blackPt = 115;
          const whitePt = 232;
          const invRange = 255 / (whitePt - blackPt);

          for (let i = 0; i < data.length; i += 4) {
            const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            const bgLum = Math.max(32, 0.299 * bgData[i] + 0.587 * bgData[i + 1] + 0.114 * bgData[i + 2]);
            const normalized = (lum / bgLum) * 242;
            let stretched = (normalized - blackPt) * invRange;
            if (stretched < 0) stretched = 0;
            else if (stretched > 255) stretched = 255;
            data[i] = stretched;
            data[i + 1] = stretched;
            data[i + 2] = stretched;
          }
          ctx.putImageData(imgData, 0, 0);
        }
      } catch {
        // Fallback to original color canvas if getImageData fails
      }
    }

    const dataUrl = canvas.toDataURL("image/jpeg", enhanceForVision ? JPEG_QUALITY : 0.88);
    const base64 = dataUrl.split(",")[1] ?? "";
    return { base64, width, height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function getBBox(vertices?: RawVertex[]): { cx: number; cy: number; w: number; h: number } | null {
  if (!vertices || vertices.length < 2) return null;
  const xs = vertices.map((v) => v.x ?? 0);
  const ys = vertices.map((v) => v.y ?? 0);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const w = Math.max(1, maxX - minX);
  const h = Math.max(1, maxY - minY);
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, w, h };
}

/** Robust writing mode detection modeled after Atelier's proven multi-signal classifier */
function detectWritingMode(glyphs: RawGlyph[], bodySize: number): WritingMode {
  if (glyphs.length < 4) return "vertical";

  const maxStep = bodySize * 2.4;
  let hStepVotes = 0;
  let vStepVotes = 0;

  // Signal 1: Consecutive symbol traversal inside same paragraph
  for (let i = 0; i < glyphs.length - 1; i++) {
    const a = glyphs[i];
    const b = glyphs[i + 1];
    if (a.paraId !== b.paraId) continue;
    const dx = Math.abs(b.cx - a.cx);
    const dy = Math.abs(b.cy - a.cy);
    if (Math.hypot(dx, dy) > maxStep) continue;
    if (dx > dy * 1.35) hStepVotes += 1;
    else if (dy > dx * 1.35) vStepVotes += 1;
  }

  if (hStepVotes + vStepVotes >= 6) {
    if (vStepVotes >= hStepVotes * 1.15) return "vertical";
    if (hStepVotes >= vStepVotes * 1.15) return "horizontal";
  }

  // Signal 2: Word bounding-box aspect ratio
  const wordMap = new Map<number, RawGlyph[]>();
  for (const g of glyphs) {
    const arr = wordMap.get(g.wordId) ?? [];
    arr.push(g);
    wordMap.set(g.wordId, arr);
  }
  let hWordVotes = 0;
  let vWordVotes = 0;
  for (const grp of wordMap.values()) {
    if (grp.length < 2) continue;
    const minX = Math.min(...grp.map((g) => g.cx - g.w / 2));
    const maxX = Math.max(...grp.map((g) => g.cx + g.w / 2));
    const minY = Math.min(...grp.map((g) => g.cy - g.h / 2));
    const maxY = Math.max(...grp.map((g) => g.cy + g.h / 2));
    const w = maxX - minX;
    const h = maxY - minY;
    if (h > w * 1.3) vWordVotes += 1;
    else if (w > h * 1.3) hWordVotes += 1;
  }

  return vWordVotes >= hWordVotes ? "vertical" : "horizontal";
}

/** Estimate exact tilt angle from consecutive adjacent glyph steps along the detected reading axis */
function estimateSkewRad(glyphs: RawGlyph[], mode: WritingMode, bodySize: number): number {
  const maxStep = bodySize * 2.2;
  const angles: number[] = [];

  for (let i = 0; i < glyphs.length - 1; i++) {
    const a = glyphs[i];
    const b = glyphs[i + 1];
    if (a.paraId !== b.paraId) continue;
    const dx = b.cx - a.cx;
    const dy = b.cy - a.cy;
    const dist = Math.hypot(dx, dy);
    if (dist < bodySize * 0.45 || dist > maxStep) continue;

    if (mode === "vertical") {
      // Downward vector: dy > 0, ideal angle = +PI/2
      if (dy > 0 && Math.abs(dx) < dy * 0.45) {
        angles.push(Math.atan2(dy, dx) - Math.PI / 2);
      }
    } else {
      // Rightward vector: dx > 0, ideal angle = 0
      if (dx > 0 && Math.abs(dy) < dx * 0.45) {
        angles.push(Math.atan2(dy, dx));
      }
    }
  }

  if (angles.length < 4) return 0;
  const raw = median(angles);
  const maxRad = (20 * Math.PI) / 180;
  return Math.max(-maxRad, Math.min(maxRad, raw));
}

/** Reconstruct clean flat lines for a given writing mode (also callable when user manually toggles mode!) */
export function reconstructPageLayout(raw: OcrRawData, mode: WritingMode): OcrPageResult {
  const { pageW, pageH, bodySize, glyphs } = raw;
  const skewRad = estimateSkewRad(glyphs, mode, bodySize);

  const cos = Math.cos(-skewRad);
  const sin = Math.sin(-skewRad);
  const ox = pageW / 2;
  const oy = pageH / 2;

  const deskewedRaw = glyphs.map((g) => {
    const dx = g.cx - ox;
    const dy = g.cy - oy;
    return {
      ...g,
      cx: ox + dx * cos - dy * sin,
      cy: oy + dx * sin + dy * cos,
    };
  });

  // Deduplicate ONLY identical overlapping glyphs (never delete distinct narrow Latin letters like "bricolage"!)
  const deskewed: RawGlyph[] = [];
  for (const g of deskewedRaw) {
    const dup = deskewed.some(
      (existing) =>
        existing.text === g.text &&
        Math.hypot(existing.cx - g.cx, existing.cy - g.cy) < bodySize * 0.28
    );
    if (!dup) deskewed.push(g);
  }

  // 1. Detect margin page number (nombre) relative to the PRINTED BODY TEXT bounding box
  const pageNumGlyphSet = new Set<RawGlyph>();
  let detectedPageNumber = "";

  const bodySized = deskewed.filter((g) => Math.max(g.w, g.h) >= bodySize * 0.65);
  const refGlyphs = bodySized.length >= 10 ? bodySized : deskewed;
  const sortedRefX = refGlyphs.map((g) => g.cx).sort((a, b) => a - b);
  const sortedRefY = refGlyphs.map((g) => g.cy).sort((a, b) => a - b);
  const bodyMinX = sortedRefX[Math.floor(sortedRefX.length * 0.02)] ?? 0;
  const bodyMaxX = sortedRefX[Math.floor(sortedRefX.length * 0.98)] ?? pageW;
  const bodyMinY = sortedRefY[Math.floor(sortedRefY.length * 0.02)] ?? 0;
  const bodyMaxY = sortedRefY[Math.floor(sortedRefY.length * 0.98)] ?? pageH;
  const textW = Math.max(1, bodyMaxX - bodyMinX);
  const textH = Math.max(1, bodyMaxY - bodyMinY);

  const edgeGlyphs = deskewed.filter(
    (g) =>
      g.cy < bodyMinY + Math.max(bodySize * 2.4, textH * 0.08) ||
      g.cy > bodyMaxY - Math.max(bodySize * 2.4, textH * 0.08) ||
      g.cx < bodyMinX + Math.max(bodySize * 2.0, textW * 0.07) ||
      g.cx > bodyMaxX - Math.max(bodySize * 2.0, textW * 0.07)
  );

  // Group nearby edge glyphs into tight 2D connected components (respecting digit spacing, never merging distant blocks)
  const visited = new Set<RawGlyph>();
  const edgeComponents: RawGlyph[][] = [];
  const proximity = bodySize * 1.25;

  for (const seed of edgeGlyphs) {
    if (visited.has(seed)) continue;
    const comp: RawGlyph[] = [];
    const queue: RawGlyph[] = [seed];
    visited.add(seed);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(cur);
      for (const cand of edgeGlyphs) {
        if (visited.has(cand)) continue;
        if (Math.hypot(cand.cx - cur.cx, cand.cy - cur.cy) <= proximity) {
          visited.add(cand);
          queue.push(cand);
        }
      }
    }
    edgeComponents.push(comp);
  }

  // Score candidate page-number components: explicitly prioritize horizontal 1-4 digit numbers in top/bottom outer margins
  let bestPageScore = -1;
  let bestPageComp: RawGlyph[] | null = null;
  let bestPageNum = "";

  for (const comp of edgeComponents) {
    if (comp.length === 0 || comp.length > 5) continue;
    const minX = Math.min(...comp.map((g) => g.cx));
    const maxX = Math.max(...comp.map((g) => g.cx));
    const minY = Math.min(...comp.map((g) => g.cy));
    const maxY = Math.max(...comp.map((g) => g.cy));
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const avgY = (minY + maxY) / 2;

    // Sort horizontal numbers strictly LEFT-to-RIGHT, vertical numbers strictly TOP-to-BOTTOM
    const isHorizontalDigits = comp.length === 1 || spanX >= spanY * 0.7;
    const ordered = [...comp].sort((a, b) =>
      isHorizontalDigits ? a.cx - b.cx : a.cy - b.cy
    );
    const text = ordered.map((g) => g.text).join("");
    const maybePage = normalizeKanjiPageNumber(text);

    // Strictly outside the top/bottom body box (classic running-header / footer nombre like "23" or "26")
    const outsideTopOrBottom =
      avgY < bodyMinY - bodySize * 0.35 || avgY > bodyMaxY + bodySize * 0.35;

    const isIsolated = !deskewed.some(
      (g) =>
        !comp.includes(g) &&
        comp.some((cg) => Math.hypot(g.cx - cg.cx, g.cy - cg.cy) < bodySize * 0.95)
    );
    if (!isIsolated && !outsideTopOrBottom) continue;

    if (!maybePage) {
      if (/^[0-9０-９]{1,5}$/.test(text) && (isIsolated || outsideTopOrBottom)) {
        for (const g of comp) pageNumGlyphSet.add(g);
      }
      continue;
    }

    const isTopOrBottom =
      outsideTopOrBottom || avgY < bodyMinY + textH * 0.12 || avgY > bodyMaxY - textH * 0.12;
    const score =
      (outsideTopOrBottom ? 20 : isTopOrBottom ? 10 : 2) +
      (isHorizontalDigits ? 6 : 0) +
      (comp.length <= 4 ? 3 : 0);
    if (score > bestPageScore) {
      bestPageScore = score;
      bestPageComp = comp;
      bestPageNum = maybePage;
    }
  }

  if (bestPageComp && bestPageNum) {
    detectedPageNumber = bestPageNum;
    for (const g of bestPageComp) pageNumGlyphSet.add(g);
  }

  // Filter only tiny furigana/ruby while keeping ALL legitimate body hiragana/small-kana/Latin letters intact
  const minRubyThreshold = bodySize * 0.50;
  const punctRe = /^[。、.,「」『』（）()・ー―…！？!?：:；;'"’”\-–—]$/;
  const smallKanaRe = /^[ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヶヵ]$/;
  const latinRe = /^[A-Za-z0-9]$/;
  const mainGlyphs = deskewed.filter((g) => {
    if (pageNumGlyphSet.has(g)) return false;
    const size = Math.max(g.w, g.h);
    if (latinRe.test(g.text)) return size >= bodySize * 0.34;
    if (punctRe.test(g.text)) return size >= bodySize * 0.24;
    if (smallKanaRe.test(g.text)) return size >= bodySize * 0.45;
    return size >= minRubyThreshold;
  });

  // 2. Reading-axis-first tail-tracking clustering (follows curved/tilted book columns smoothly without ever splitting lines!)
  const crossOf = (g: RawGlyph) => (mode === "vertical" ? g.cx : g.cy);
  const alongOf = (g: RawGlyph) => (mode === "vertical" ? g.cy : g.cx);

  type Cluster = {
    axisMean: number;
    tailAxis: number;
    lastAlong: number;
    lastParaId: number;
    items: RawGlyph[];
  };

  const updateClusterStats = (c: Cluster) => {
    const tailSlice = c.items.slice(-4);
    c.tailAxis = tailSlice.reduce((s, item) => s + crossOf(item), 0) / tailSlice.length;
    c.axisMean = median(c.items.map(crossOf));
    const last = c.items[c.items.length - 1];
    c.lastAlong = alongOf(last);
    c.lastParaId = last.paraId;
  };

  const clusters: Cluster[] = [];
  const baseTol = bodySize * 0.56;
  const contTol = bodySize * 0.68;

  // Sweep strictly along the reading axis (top->bottom for vertical, left->right for horizontal)
  const sortedAlong = [...mainGlyphs].sort((a, b) =>
    mode === "vertical" ? a.cy - b.cy || b.cx - a.cx : a.cx - b.cx || a.cy - b.cy
  );

  for (const g of sortedAlong) {
    const crossVal = crossOf(g);
    const alongVal = alongOf(g);
    let best: Cluster | null = null;
    let bestDist = Infinity;

    const isTinyNonBody =
      !latinRe.test(g.text) && !punctRe.test(g.text) && Math.max(g.w, g.h) < bodySize * 0.62;
    const isTinyPunct = punctRe.test(g.text) && Math.max(g.w, g.h) < bodySize * 0.48;

    for (const c of clusters) {
      const d = Math.abs(crossVal - c.tailAxis);
      const alongStep = alongVal - c.lastAlong;
      const isContinuation =
        alongStep >= -bodySize * 0.45 &&
        alongStep <= bodySize * 2.2 &&
        (g.paraId === c.lastParaId || alongStep <= bodySize * 1.45);
      // Prevent tiny gutter ruby/footnotes sitting beside a column from getting sucked into the body line
      const tol =
        isTinyNonBody || isTinyPunct
          ? bodySize * 0.36
          : isContinuation
            ? contTol
            : baseTol;
      if (d <= tol && d < bestDist) {
        best = c;
        bestDist = d;
      }
    }

    if (best) {
      best.items.push(g);
      updateClusterStats(best);
    } else {
      clusters.push({
        axisMean: crossVal,
        tailAxis: crossVal,
        lastAlong: alongVal,
        lastParaId: g.paraId,
        items: [g],
      });
    }
  }

  // Sort items inside each cluster in authentic reading order
  const sortClusterItems = (c: Cluster) => {
    if (mode === "vertical") {
      c.items.sort((a, b) =>
        Math.abs(a.cy - b.cy) < bodySize * 0.35 ? a.cx - b.cx : a.cy - b.cy
      );
    } else {
      c.items.sort((a, b) => a.cx - b.cx);
    }
    updateClusterStats(c);
  };
  for (const c of clusters) sortClusterItems(c);

  // 3. Merge fragments that belong to the same curved/annotated column (e.g. split by a hand-drawn mark or pen underline)
  const prelimSubstantial = clusters.filter((c) => c.items.length >= 8);
  prelimSubstantial.sort((a, b) => (mode === "vertical" ? b.axisMean - a.axisMean : a.axisMean - b.axisMean));
  const prelimPitches: number[] = [];
  for (let i = 1; i < prelimSubstantial.length; i++) {
    const d = Math.abs(prelimSubstantial[i].axisMean - prelimSubstantial[i - 1].axisMean);
    if (d > bodySize * 0.9 && d < bodySize * 3.2) prelimPitches.push(d);
  }
  const estPitch = prelimPitches.length > 0 ? median(prelimPitches) : bodySize * 1.65;

  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < clusters.length && !merged; i++) {
      for (let j = i + 1; j < clusters.length && !merged; j++) {
        const a = clusters[i];
        const b = clusters[j];
        const aStart = alongOf(a.items[0]);
        const aEnd = alongOf(a.items[a.items.length - 1]);
        const bStart = alongOf(b.items[0]);
        const bEnd = alongOf(b.items[b.items.length - 1]);

        const overlap = Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
        const minSpan = Math.max(bodySize, Math.min(aEnd - aStart, bEnd - bStart));
        // Two real adjacent columns overlap across most of the page; split fragments have minimal overlap
        if (overlap > Math.max(bodySize * 1.8, minSpan * 0.3)) continue;

        const upper = aStart <= bStart ? a : b;
        const lower = upper === a ? b : a;
        const gap = alongOf(lower.items[0]) - alongOf(upper.items[upper.items.length - 1]);
        const junctionCrossDiff = Math.abs(
          crossOf(lower.items[0]) - crossOf(upper.items[upper.items.length - 1])
        );
        const meanCrossDiff = Math.abs(upper.axisMean - lower.axisMean);

        const sameColumnSlot =
          junctionCrossDiff <= bodySize * 0.85 || meanCrossDiff < estPitch * 0.65;
        if (sameColumnSlot && gap <= bodySize * 2.5) {
          upper.items.push(...lower.items);
          sortClusterItems(upper);
          clusters.splice(upper === a ? j : i, 1);
          merged = true;
        }
      }
    }
  }

  // Sort clusters in authentic reading order (right->left for vertical, top->bottom for horizontal)
  clusters.sort((a, b) => (mode === "vertical" ? b.axisMean - a.axisMean : a.axisMean - b.axisMean));

  // 4. Split a cluster if a separate bold heading or multiple gutter footnotes sit in the same column with a wide gap (> 1.85 * bodySize)
  // Running split BEFORE gutter pruning ensures stacked footnotes like (2), (3), (5) in the same gutter split apart and get pruned cleanly!
  const splitClusters: Cluster[] = [];
  for (const c of clusters) {
    if (c.items.length < 2) {
      splitClusters.push(c);
      continue;
    }
    let curGroup: RawGlyph[] = [c.items[0]];
    for (let i = 1; i < c.items.length; i++) {
      const prev = c.items[i - 1];
      const cur = c.items[i];
      const alongGap = alongOf(cur) - alongOf(prev);
      if (cur.paraId !== prev.paraId && alongGap > bodySize * 1.85) {
        splitClusters.push({
          axisMean: median(curGroup.map(crossOf)),
          tailAxis: c.tailAxis,
          lastAlong: alongOf(curGroup[curGroup.length - 1]),
          lastParaId: curGroup[curGroup.length - 1].paraId,
          items: curGroup,
        });
        curGroup = [cur];
      } else {
        curGroup.push(cur);
      }
    }
    splitClusters.push({
      axisMean: median(curGroup.map(crossOf)),
      tailAxis: c.tailAxis,
      lastAlong: alongOf(curGroup[curGroup.length - 1]),
      lastParaId: curGroup[curGroup.length - 1].paraId,
      items: curGroup,
    });
  }

  // 5. Prune tiny gutter ruby / footnote marker clusters (like ") 01 (", "(3)", "5 ()", "ラ", "ブー")
  const substantialClusters = splitClusters.filter((c) => c.items.length >= 6);
  const pitches: number[] = [];
  for (let i = 1; i < substantialClusters.length; i++) {
    const d = Math.abs(substantialClusters[i].axisMean - substantialClusters[i - 1].axisMean);
    if (d > bodySize * 0.9 && d < bodySize * 3.2) pitches.push(d);
  }
  const medianPitch = pitches.length > 0 ? median(pitches) : bodySize * 1.65;
  const hasJapaneseRe = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;

  const bodyClusters = splitClusters.filter((c) => {
    const text = c.items.map((g) => g.text).join("").trim();
    if (!text) return false;

    // In vertical Japanese books, any short cluster (<= 8 chars) with ZERO Japanese characters
    // (only digits/parens/punctuation/tiny misread Latin like ") 01 (", "(3)", "5 ()") is footnote noise!
    if (mode === "vertical" && c.items.length <= 8 && !hasJapaneseRe.test(text)) {
      return false;
    }

    if (c.items.length >= 6) return true;

    // Drop pure footnote / punctuation / tiny alphanumeric marker noise in any mode
    if (/^[0-9０-９a-zA-Z()（）\[\]［］〜~・ー―\-–—。、.,*＊†‡※\s]{1,6}$/.test(text)) {
      return false;
    }

    // Check if this tiny cluster sits tightly in the gutter next to a substantial body column
    const minDistToBody = substantialClusters.reduce(
      (min, sc) => Math.min(min, Math.abs(sc.axisMean - c.axisMean)),
      Infinity
    );
    const avgGlyphSize =
      c.items.reduce((sum, g) => sum + Math.max(g.w, g.h), 0) / Math.max(1, c.items.length);

    if (minDistToBody < medianPitch * 0.78 && (c.items.length <= 4 || avgGlyphSize < bodySize * 0.86)) {
      return false;
    }
    return true;
  });

  // Split clusters into page groups whenever there is a wide book-spine gap (> 2.8 * bodySize)
  // so 2-page spreads compute independent, clean indentation baselines per page!
  const pageGroupOfLine: number[] = [];
  let currentPageGroup = 0;
  for (let i = 0; i < bodyClusters.length; i++) {
    if (i > 0) {
      const gap = Math.abs(bodyClusters[i].axisMean - bodyClusters[i - 1].axisMean);
      if (gap > bodySize * 2.8) {
        currentPageGroup += 1;
      }
    }
    pageGroupOfLine.push(currentPageGroup);
  }

  const getClusterStart = (c: Cluster): number => {
    const first = c.items[0];
    if (!first) return 0;
    return mode === "vertical" ? first.cy - first.h / 2 : first.cx - first.w / 2;
  };

  // Compute local baseline per line from nearby lines in the same page group
  const localBaselines: number[] = bodyClusters.map((_, idx) => {
    const grp = pageGroupOfLine[idx];
    const nearbyStarts: number[] = [];
    for (let j = Math.max(0, idx - 3); j <= Math.min(bodyClusters.length - 1, idx + 3); j++) {
      if (pageGroupOfLine[j] !== grp) continue;
      if (bodyClusters[j].items.length < 4) continue;
      nearbyStarts.push(getClusterStart(bodyClusters[j]));
    }
    if (nearbyStarts.length === 0) {
      for (let j = 0; j < bodyClusters.length; j++) {
        if (pageGroupOfLine[j] === grp && bodyClusters[j].items.length > 0) {
          nearbyStarts.push(getClusterStart(bodyClusters[j]));
        }
      }
    }
    nearbyStarts.sort((a, b) => a - b);
    if (nearbyStarts.length === 0) return 0;
    return nearbyStarts[Math.floor(nearbyStarts.length * 0.2)];
  });

  const lines: OcrLine[] = [];
  const flatGlyphs: OcrGlyph[] = [];
  let globalIdx = 0;

  const normalizeVerticalSymbol = (ch: string): string => {
    if (mode !== "vertical") return ch;
    switch (ch) {
      case "(": return "（";
      case ")": return "）";
      case "[": return "［";
      case "]": return "］";
      case "~": return "〜";
      default: return ch;
    }
  };

  bodyClusters.forEach((c, lineIndex) => {
    const lineGlyphs: OcrGlyph[] = [];
    for (const g of c.items) {
      const glyph: OcrGlyph = {
        index: globalIdx++,
        text: normalizeVerticalSymbol(g.text),
        lineIndex,
      };
      lineGlyphs.push(glyph);
      flatGlyphs.push(glyph);
    }
    const startPos = getClusterStart(c);
    const baseStart = localBaselines[lineIndex] ?? startPos;
    const rawIndent = (startPos - baseStart) / Math.max(bodySize, 1);

    // A mid-sentence wrapped continuation line (previous line did not end a sentence/quote)
    // is never paragraph-indented; prevents false 1-char indent caused by page curvature near the spine!
    const prevLineText = lineIndex > 0 ? lines[lineIndex - 1].text.trimEnd() : "";
    const prevEndedSentence =
      lineIndex === 0 ||
      /[。！？!?」』）)…―—]$/.test(prevLineText) ||
      pageGroupOfLine[lineIndex] !== pageGroupOfLine[lineIndex - 1];

    const indentChars =
      rawIndent >= 0.82 && (prevEndedSentence || rawIndent >= 1.35)
        ? Math.min(4, Math.round(rawIndent))
        : 0;

    lines.push({
      lineIndex,
      glyphs: lineGlyphs,
      text: lineGlyphs.map((g) => g.text).join(""),
      indentChars,
    });
  });

  return {
    writingMode: mode,
    skewDegrees: Math.round(((skewRad * 180) / Math.PI) * 10) / 10,
    detectedPageNumber,
    lines,
    glyphs: flatGlyphs,
    raw,
  };
}

export async function scanBookPageWithVision(
  file: File,
  apiKey: string
): Promise<OcrPageResult> {
  const key = apiKey.trim();
  if (!key) {
    throw new Error("Google Cloud Vision APIキーが未設定です（設定 → Atelier Books から入力してください）");
  }

  const { base64, width: imgW, height: imgH } = await prepareImageBase64(file);

  let visionUrl = `https://vision.googleapis.com/v1/images:annotate?key=${encodeURIComponent(key)}`;
  const headers: Record<string, string> = {};

  if (key.startsWith("{")) {
    let parsed: ServiceAccountJson;
    try {
      parsed = JSON.parse(key) as ServiceAccountJson;
    } catch {
      throw new Error("サービスアカウントJSONの形式が正しくありません");
    }
    const bearer = await getBearerTokenFromServiceAccount(parsed);
    visionUrl = "https://vision.googleapis.com/v1/images:annotate";
    headers.Authorization = `Bearer ${bearer}`;
  }

  const response = await requestUrl({
    url: visionUrl,
    method: "POST",
    contentType: "application/json",
    headers,
    body: JSON.stringify({
      requests: [
        {
          image: { content: base64 },
          features: [{ type: "DOCUMENT_TEXT_DETECTION" }],
          imageContext: { languageHints: ["ja", "en"] },
        },
      ],
    }),
  });

  if (response.status >= 400) {
    const msg = response.json?.error?.message || `HTTP ${response.status}`;
    throw new Error(`Vision API エラー: ${msg}`);
  }

  const pages: RawPage[] = response.json?.responses?.[0]?.fullTextAnnotation?.pages ?? [];
  if (pages.length === 0) {
    return {
      writingMode: "horizontal",
      skewDegrees: 0,
      detectedPageNumber: "",
      lines: [],
      glyphs: [],
      raw: { pageW: imgW, pageH: imgH, bodySize: 20, glyphs: [] },
    };
  }

  const page = pages[0];
  const pageW = page.width || imgW;
  const pageH = page.height || imgH;

  const rawGlyphs: RawGlyph[] = [];
  let paraCounter = 0;
  let wordCounter = 0;

  for (const block of page.blocks ?? []) {
    for (const para of block.paragraphs ?? []) {
      paraCounter += 1;
      for (const word of para.words ?? []) {
        wordCounter += 1;
        for (const sym of word.symbols ?? []) {
          const text = sym.text ?? "";
          if (!text.trim()) continue;
          const b = getBBox(sym.boundingBox?.vertices);
          if (!b) continue;
          rawGlyphs.push({
            text,
            cx: b.cx,
            cy: b.cy,
            w: b.w,
            h: b.h,
            paraId: paraCounter,
            wordId: wordCounter,
          });
        }
      }
    }
  }

  const bodySize = median(rawGlyphs.map((g) => Math.max(g.w, g.h))) || 20;
  const raw: OcrRawData = { pageW, pageH, bodySize, glyphs: rawGlyphs };
  if (rawGlyphs.length === 0) {
    return {
      writingMode: "horizontal",
      skewDegrees: 0,
      detectedPageNumber: "",
      lines: [],
      glyphs: [],
      raw,
    };
  }

  const detectedMode = detectWritingMode(rawGlyphs, bodySize);
  return reconstructPageLayout(raw, detectedMode);
}

interface GeminiOcrResponseJson {
  writingMode?: string;
  pageNumber?: string;
  lines?: Array<{ text?: string; indent?: number }>;
}

/** High-accuracy multimodal book-page OCR via Gemini 2.5 Flash (handles tilt, curves, shadows, pen marks, footnotes, and tiny nombres!) */
export async function scanBookPageWithGemini(
  file: File,
  apiKey: string
): Promise<OcrPageResult> {
  const key = apiKey.trim();
  if (!key) {
    throw new Error("Gemini APIキーが未設定です");
  }

  // Keep full color so Gemini can visually distinguish blue/red pen marks & underlines from black printed ink
  const { base64, width: imgW, height: imgH } = await prepareImageBase64(file, false);

  const prompt = [
    "You are a precision Japanese & multilingual book-page OCR transcriber.",
    "Transcribe ONLY the printed body text of the book page in this photo, verbatim, with 100% fidelity.",
    "Rules:",
    "1. Detect whether the printed body text is vertical Japanese (writingMode: 'vertical') or horizontal (writingMode: 'horizontal').",
    "2. Preserve exact printed line breaks: emit ONE item in `lines` per printed line in authentic reading order (right-to-left columns for vertical; top-to-bottom rows for horizontal).",
    "3. Preserve indentation: set `indent` to 1 for a 1-character paragraph indent, 0 for unindented lines (including wrapped continuation lines), or 2-4 for deeper indents.",
    "4. OMIT furigana/ruby readings, tiny inline footnote numbers like (1)(2)(3), running page headers, page numbers, and any handwritten pen/pencil marks, stars, circles, or underlines.",
    "5. Keep inline foreign/Latin words (e.g. bricolage, bricoler) accurately in place. For vertical Japanese, use full-width Japanese parentheses （） and brackets 「」『』.",
    "6. Extract the printed page number (nombre, e.g. '22', '23', '145') from the top/bottom margin into `pageNumber` (digits only; empty string '' if no page number is visible).",
    "7. Do NOT summarize, correct, modernize, or invent any text. Transcribe strictly what is printed.",
  ].join("\n");

  const candidateModels = [
    "gemini-3.6-flash",
    "gemini-flash-latest",
    "gemini-3.5-flash",
    "gemini-flash-lite-latest",
  ];

  const payload = JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [
          { text: prompt },
          { inline_data: { mime_type: "image/jpeg", data: base64 } },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          writingMode: { type: "STRING", enum: ["vertical", "horizontal"] },
          pageNumber: { type: "STRING" },
          lines: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                text: { type: "STRING" },
                indent: { type: "INTEGER" },
              },
              required: ["text", "indent"],
            },
          },
        },
        required: ["writingMode", "pageNumber", "lines"],
      },
    },
  });

  let response: Awaited<ReturnType<typeof requestUrl>> | null = null;
  let lastError: Error | null = null;

  for (const model of candidateModels) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
    try {
      const res = await requestUrl({
        url,
        method: "POST",
        contentType: "application/json",
        body: payload,
        throw: false,
      });
      if (res.status < 400) {
        response = res;
        break;
      }
      const msg = res.json?.error?.message || `HTTP ${res.status}`;
      lastError = new Error(`Gemini API エラー (${res.status}): ${msg}`);
      // Retry next Flash model on 404 (deprecated model) or 503/429 (temporary overload/quota)
      if (res.status !== 404 && res.status !== 503 && res.status !== 429) {
        throw lastError;
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  if (!response) {
    throw lastError ?? new Error("Gemini APIの呼び出しに失敗しました");
  }

  const rawText: string =
    response.json?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  if (!rawText.trim()) {
    throw new Error("Gemini APIからテキストを取得できませんでした");
  }

  let parsed: GeminiOcrResponseJson;
  try {
    parsed = JSON.parse(rawText) as GeminiOcrResponseJson;
  } catch {
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("Gemini APIの応答形式を解析できませんでした");
    parsed = JSON.parse(jsonMatch[0]) as GeminiOcrResponseJson;
  }

  const writingMode: WritingMode = parsed.writingMode === "horizontal" ? "horizontal" : "vertical";
  const detectedPageNumber = normalizeKanjiPageNumber(parsed.pageNumber ?? "") ?? "";

  const lines: OcrLine[] = [];
  const flatGlyphs: OcrGlyph[] = [];
  let globalIdx = 0;

  for (const rawLine of parsed.lines ?? []) {
    const text = (rawLine.text ?? "").replace(/\r?\n/g, "").trim();
    if (!text) continue;
    const lineIndex = lines.length;
    const lineGlyphs: OcrGlyph[] = [];
    for (const ch of Array.from(text)) {
      const glyph: OcrGlyph = {
        index: globalIdx++,
        text: ch,
        lineIndex,
      };
      lineGlyphs.push(glyph);
      flatGlyphs.push(glyph);
    }
    const indentNum = Number.isFinite(rawLine.indent) ? Math.max(0, Math.min(4, Math.round(rawLine.indent!))) : 0;
    lines.push({
      lineIndex,
      glyphs: lineGlyphs,
      text,
      indentChars: indentNum,
    });
  }

  return {
    writingMode,
    skewDegrees: 0,
    detectedPageNumber,
    lines,
    glyphs: flatGlyphs,
    raw: { pageW: imgW, pageH: imgH, bodySize: 20, glyphs: [] },
  };
}

/** Unified OCR entry point: prefers Gemini 2.5 Flash if configured, automatically falling back to Cloud Vision if rate-limited or unavailable */
export async function scanBookPage(
  file: File,
  keys: { geminiApiKey?: string; visionApiKey?: string }
): Promise<{ result: OcrPageResult; engine: "gemini" | "vision"; fellBack: boolean }> {
  const geminiKey = keys.geminiApiKey?.trim() ?? "";
  const visionKey = keys.visionApiKey?.trim() ?? "";

  if (!geminiKey && !visionKey) {
    throw new Error("設定 → Atelier Books で Gemini API キー（または Google Cloud Vision API キー）を設定してください");
  }

  if (geminiKey) {
    try {
      const result = await scanBookPageWithGemini(file, geminiKey);
      return { result, engine: "gemini", fellBack: false };
    } catch (err) {
      if (visionKey) {
        const result = await scanBookPageWithVision(file, visionKey);
        return { result, engine: "vision", fellBack: true };
      }
      throw err;
    }
  }

  const result = await scanBookPageWithVision(file, visionKey);
  return { result, engine: "vision", fellBack: false };
}
