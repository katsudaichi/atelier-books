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

export interface OcrPageResult {
  writingMode: WritingMode;
  detectedPageNumber: string;
  lines: OcrLine[];
  glyphs: OcrGlyph[];
}

const GEMINI_MAX_IMAGE_DIM = 1080;
const GEMINI_JPEG_QUALITY = 0.76;

const CANDIDATE_MODELS = [
  "gemini-3.6-flash",
  "gemini-flash-latest",
  "gemini-3.5-flash",
  "gemini-flash-lite-latest",
];

function normalizePageNumber(raw: string): string {
  const trimmed = raw.trim().replace(/^[pP頁.\s\-–—]+|[pP頁.\s\-–—]+$/g, "");
  if (!trimmed) return "";
  const half = trimmed.replace(/[０-９]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  );
  if (/^\d{1,4}$/.test(half)) {
    const n = Number.parseInt(half, 10);
    if (n >= 1 && n <= 2500) return String(n);
  }
  return "";
}

async function prepareImageBase64(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("画像の読み込みに失敗しました"));
      el.src = url;
    });

    const scale = Math.min(
      1,
      GEMINI_MAX_IMAGE_DIM / Math.max(img.naturalWidth, img.naturalHeight)
    );
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas context unavailable");
    // Preserve full color so Gemini visually distinguishes blue/red pen marks & underlines from printed ink
    ctx.drawImage(img, 0, 0, width, height);

    const dataUrl = canvas.toDataURL("image/jpeg", GEMINI_JPEG_QUALITY);
    return dataUrl.split(",")[1] ?? "";
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function parsePlainOcrText(rawText: string): OcrPageResult | null {
  const cleaned = rawText
    .replace(/^```[a-z]*\r?\n?/i, "")
    .replace(/\r?\n?```$/i, "")
    .replace(/\r\n/g, "\n");
  const allLines = cleaned.split("\n");
  if (allLines.length === 0) return null;

  let writingMode: WritingMode = "vertical";
  let detectedPageNumber = "";
  let bodyStartIdx = 0;

  const first = (allLines[0] ?? "").trim();
  const headerMatch = first.match(/^([vhVH])\|(.*)$/);
  if (headerMatch) {
    writingMode = headerMatch[1].toLowerCase() === "h" ? "horizontal" : "vertical";
    detectedPageNumber = normalizePageNumber(headerMatch[2] ?? "");
    bodyStartIdx = 1;
  } else if (allLines.length === 1 && /^[vhVH]\|?/.test(first)) {
    // Header line is still streaming
    return null;
  }

  const lines: OcrLine[] = [];
  const flatGlyphs: OcrGlyph[] = [];
  let globalIdx = 0;

  for (let i = bodyStartIdx; i < allLines.length; i++) {
    const rawLine = allLines[i];
    const indentPrefix = rawLine.match(/^[>＞　 \t]+/)?.[0] ?? "";
    const indentChars = Math.min(4, indentPrefix.length);
    const text = rawLine.slice(indentPrefix.length).trim();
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
    lines.push({
      lineIndex,
      glyphs: lineGlyphs,
      text,
      indentChars,
    });
  }

  return {
    writingMode,
    detectedPageNumber,
    lines,
    glyphs: flatGlyphs,
  };
}

const OCR_PROMPT =
  "Transcribe ONLY the printed book body text verbatim as plain text (no markdown, no explanation).\n" +
  "Line 1 format: v|PAGE or h|PAGE (v=vertical Japanese, h=horizontal, PAGE=margin page number digits or empty).\n" +
  "From line 2 onward, output ONE exact printed physical line/column per line in reading order (typically 25-55 chars; NEVER merge wrapped lines into paragraphs). " +
  "IMPORTANT INDENTATION: Whenever a printed line starts indented (e.g., a 1-character Japanese paragraph start, or an indented quote/heading), ALWAYS prefix that line with '>' (one '>' per indented character, e.g. '>原始的科学というより…'; NO '>' on unindented or wrapped lines). " +
  "Omit furigana/ruby, inline footnote numbers like (1)(2)(3), running headers, page numbers, and handwritten pen/pencil marks/stars/circles/underlines. " +
  "Keep foreign words (e.g. bricolage) intact; use full-width （）「」『』 for vertical Japanese.";

/** Ultra-fast Gemini OCR with real-time SSE streaming (falls back to requestUrl if streaming is unavailable) */
export async function scanBookPageWithGemini(
  file: File,
  apiKey: string,
  options?: {
    onProgress?: (partial: OcrPageResult) => void;
    signal?: AbortSignal;
  }
): Promise<OcrPageResult> {
  const key = apiKey.trim();
  if (!key) {
    throw new Error("設定 → Atelier Books で Gemini API キーを設定してください");
  }

  const base64 = await prepareImageBase64(file);
  const payload = JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [
          { text: OCR_PROMPT },
          { inline_data: { mime_type: "image/jpeg", data: base64 } },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      thinkingConfig: { thinkingLevel: "minimal" },
    },
  });

  let lastError: Error | null = null;

  for (const model of CANDIDATE_MODELS) {
    // 1. Try real-time SSE streaming via native ReadableStream for lowest perceived latency
    if (typeof globalThis.fetch === "function") {
      try {
        const streamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`;
        const res = await globalThis.fetch(streamUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
          signal: options?.signal,
        });

        if (res.ok && res.body) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let sseBuf = "";
          let fullText = "";
          let lastEmitAt = 0;

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            sseBuf += decoder.decode(value, { stream: true });
            const sseLines = sseBuf.split("\n");
            sseBuf = sseLines.pop() ?? "";
            let appended = false;

            for (const ln of sseLines) {
              if (!ln.startsWith("data: ")) continue;
              const jsonStr = ln.slice(6).trim();
              if (!jsonStr || jsonStr === "[DONE]") continue;
              try {
                const obj = JSON.parse(jsonStr);
                const chunk: string = obj?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
                if (chunk) {
                  fullText += chunk;
                  appended = true;
                }
              } catch {
                // ignore partial SSE chunk
              }
            }

            if (appended && options?.onProgress) {
              const now = Date.now();
              if (now - lastEmitAt >= 90) {
                const partial = parsePlainOcrText(fullText);
                if (partial && partial.lines.length > 0) {
                  lastEmitAt = now;
                  options.onProgress(partial);
                }
              }
            }
          }

          const finalParsed = parsePlainOcrText(fullText);
          if (finalParsed && finalParsed.glyphs.length > 0) {
            return finalParsed;
          }
          throw new Error("文字を検出できませんでした");
        }

        if (res.status === 404 || res.status === 503 || res.status === 429) {
          lastError = new Error(`Gemini API エラー (${res.status})`);
          continue;
        }
        // Other HTTP error -> fall through to requestUrl fallback
      } catch (err) {
        if (options?.signal?.aborted) {
          throw err;
        }
        // Network/CORS fallback to Obsidian requestUrl below
      }
    }

    // 2. Fallback: Obsidian requestUrl (non-streaming)
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
      const res = await requestUrl({
        url,
        method: "POST",
        contentType: "application/json",
        body: payload,
        throw: false,
      });
      if (res.status < 400) {
        const rawText: string =
          res.json?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
        const parsed = parsePlainOcrText(rawText);
        if (parsed && parsed.glyphs.length > 0) {
          return parsed;
        }
        throw new Error("文字を検出できませんでした");
      }
      const msg = res.json?.error?.message || `HTTP ${res.status}`;
      lastError = new Error(`Gemini API エラー (${res.status}): ${msg}`);
      if (res.status !== 404 && res.status !== 503 && res.status !== 429) {
        throw lastError;
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError ?? new Error("Gemini APIの呼び出しに失敗しました");
}
