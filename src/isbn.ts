import { requestUrl } from "obsidian";

export interface IsbnLookupResult {
  isbn: string;
  title: string;
  author: string;
  publisher: string;
  publishedYear: number | null;
  pageCount: number | null;
  cover: string;
  toc: string;
  sources: string[];
}

interface SourceResult {
  title: string | null;
  author: string | null;
  publisher: string | null;
  publishedYear: number | null;
  pageCount: number | null;
  coverCandidates: string[];
  toc: string | null;
  source: string;
}

export function normalizeIsbn(raw: string): string {
  return raw
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[^0-9Xx]/g, "")
    .toUpperCase();
}

export function isValidIsbn(raw: string): boolean {
  const isbn = normalizeIsbn(raw);
  return isbn.length === 10 || isbn.length === 13;
}

function isbn13ToIsbn10(isbn: string): string | null {
  if (!/^978\d{10}$/.test(isbn)) return null;
  const body = isbn.slice(3, 12);
  const sum = body
    .split("")
    .reduce((total, d, i) => total + Number.parseInt(d, 10) * (10 - i), 0);
  const check = (11 - (sum % 11)) % 11;
  return `${body}${check === 10 ? "X" : String(check)}`;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function stripTags(value: string): string {
  return decodeXmlEntities(
    value
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|li|div|tr|h[1-6])>/gi, "\n")
      .replace(/<[^>]*>/g, "")
  ).trim();
}

function firstXmlValue(xml: string, tagName: string): string | null {
  const m = xml.match(new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i"));
  return m ? stripTags(m[1] ?? "") || null : null;
}

function allXmlValues(xml: string, tagName: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "gi"))]
    .map((m) => stripTags(m[1] ?? ""))
    .filter(Boolean);
}

function parseYear(raw?: string | number | null): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (!raw) return null;
  const m = String(raw).match(/\d{4}/);
  return m ? Number.parseInt(m[0], 10) : null;
}

function parseIntOrNull(raw?: string | number | null): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (!raw) return null;
  const m = String(raw).match(/\d+/);
  return m ? Number.parseInt(m[0], 10) : null;
}

const BAD_COVER_RE = /no[-_]?phoo?to|no[-_]?image|nowprinting|blank\.|dummy/i;

function normalizeCoverUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const withProto = value.startsWith("//") ? `https:${value}` : value.trim();
  if (BAD_COVER_RE.test(withProto)) return null;
  try {
    const u = new URL(withProto);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.hostname.endsWith("image.rakuten.co.jp") && u.searchParams.has("_ex")) {
      u.searchParams.set("_ex", "600x600");
    }
    return u.toString().replace(/^http:\/\//i, "https://");
  } catch {
    return null;
  }
}

function cleanTocText(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const text = stripTags(raw)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length >= 4 ? text : null;
}

/** 1. openBD (Japanese publishers / Hanmoto ONIX — strong metadata, cover, and TOC) */
async function lookupOpenBd(isbn: string): Promise<SourceResult | null> {
  try {
    const res = await requestUrl({
      url: `https://api.openbd.jp/v1/get?isbn=${encodeURIComponent(isbn)}`,
      method: "GET",
      throw: false,
    });
    if (res.status >= 400) return null;
    const data = res.json;
    const rec = Array.isArray(data) ? data[0] : null;
    if (!rec) return null;

    const summary = rec.summary ?? {};
    const extents = rec.onix?.DescriptiveDetail?.Extent;
    const pagesFromOnix = Array.isArray(extents)
      ? extents.find((e: { ExtentValue?: string }) => e?.ExtentValue)?.ExtentValue
      : null;

    const textContents: Array<{ TextType?: string; Text?: string }> =
      rec.onix?.CollateralDetail?.TextContent ?? [];
    const onixToc = textContents.find((t) => t.TextType === "04")?.Text;
    const toc =
      cleanTocText(rec.hanmoto?.toc) ||
      cleanTocText(onixToc) ||
      cleanTocText(rec.hanmoto?.maegakinado);

    const coverCandidates = [
      normalizeCoverUrl(summary.cover),
      `https://cover.openbd.jp/${isbn}.jpg`,
    ].filter((u): u is string => Boolean(u));

    return {
      title: summary.title?.trim() || null,
      author: summary.author?.trim() || null,
      publisher: summary.publisher?.trim() || null,
      publishedYear: parseYear(summary.pubdate),
      pageCount: parseIntOrNull(pagesFromOnix),
      coverCandidates,
      toc,
      source: "openBD",
    };
  } catch {
    return null;
  }
}

/** 2. NDL Search (国立国会図書館 OpenSearch + SRU dcndl — strongest Japanese catalog + TOC + NDL thumbnail) */
async function lookupNdl(isbn: string): Promise<SourceResult | null> {
  try {
    const [openRes, sruRes] = await Promise.all([
      requestUrl({
        url: `https://ndlsearch.ndl.go.jp/api/opensearch?isbn=${encodeURIComponent(isbn)}`,
        method: "GET",
        throw: false,
      }),
      requestUrl({
        url: `https://ndlsearch.ndl.go.jp/api/sru?operation=searchRetrieve&recordSchema=dcndl&recordPacking=xml&query=isbn%3D%22${encodeURIComponent(isbn)}%22`,
        method: "GET",
        throw: false,
      }),
    ]);

    const xml = openRes.status < 400 ? openRes.text : "";
    const sruXml = sruRes.status < 400 ? sruRes.text : "";

    const tocParts = [
      ...allXmlValues(sruXml, "dcterms:tableOfContents"),
      ...allXmlValues(sruXml, "dcndl:partInformation"),
    ];
    const toc = cleanTocText(tocParts.join("\n"));

    const itemMatch = xml.match(/<item>([\s\S]*?)<\/item>/i);
    const item = itemMatch?.[1] ?? "";

    const title =
      firstXmlValue(item, "dc:title") ||
      firstXmlValue(item, "title") ||
      firstXmlValue(sruXml, "dcterms:title") ||
      firstXmlValue(sruXml, "dc:title");
    const author =
      firstXmlValue(item, "dc:creator") ||
      firstXmlValue(sruXml, "dcterms:creator") ||
      firstXmlValue(sruXml, "dc:creator");
    const publisher =
      firstXmlValue(item, "dc:publisher") ||
      firstXmlValue(sruXml, "dcterms:publisher") ||
      firstXmlValue(sruXml, "dc:publisher");
    const publishedYear = parseYear(
      firstXmlValue(item, "dcterms:issued") ||
        firstXmlValue(item, "dc:date") ||
        firstXmlValue(sruXml, "dcterms:issued") ||
        firstXmlValue(sruXml, "dc:date")
    );
    const pageCount = parseIntOrNull(
      firstXmlValue(item, "dc:extent") ||
        firstXmlValue(sruXml, "dcterms:extent") ||
        firstXmlValue(sruXml, "dc:extent")
    );

    if (!title && !toc) return null;

    return {
      title,
      author,
      publisher,
      publishedYear,
      pageCount,
      coverCandidates: [`https://ndlsearch.ndl.go.jp/thumbnail/${isbn}.jpg`],
      toc,
      source: "NDL Search",
    };
  } catch {
    return null;
  }
}

/** 3. Google Books API (global + Japanese covers & metadata) */
async function lookupGoogleBooks(isbn: string): Promise<SourceResult | null> {
  try {
    const res = await requestUrl({
      url: `https://www.googleapis.com/books/v1/volumes?q=isbn:${encodeURIComponent(isbn)}&maxResults=1&projection=full`,
      method: "GET",
      throw: false,
    });
    if (res.status >= 400) return null;
    const vol = res.json?.items?.[0]?.volumeInfo;
    if (!vol) return null;

    const links = vol.imageLinks ?? {};
    const coverCandidates = [
      links.extraLarge,
      links.large,
      links.medium,
      links.small,
      links.thumbnail,
      links.smallThumbnail,
    ]
      .map((u: string | undefined) => normalizeCoverUrl(u))
      .filter((u): u is string => Boolean(u));

    return {
      title: vol.title?.trim() || null,
      author: Array.isArray(vol.authors) ? vol.authors.join(", ") : null,
      publisher: vol.publisher?.trim() || null,
      publishedYear: parseYear(vol.publishedDate),
      pageCount: parseIntOrNull(vol.pageCount),
      coverCandidates,
      toc: null,
      source: "Google Books",
    };
  } catch {
    return null;
  }
}

/** 4. Open Library API (international books + direct cover fallbacks) */
async function lookupOpenLibrary(isbn: string): Promise<SourceResult | null> {
  try {
    const res = await requestUrl({
      url: `https://openlibrary.org/api/books?bibkeys=ISBN:${encodeURIComponent(isbn)}&jscmd=data&format=json`,
      method: "GET",
      throw: false,
    });
    if (res.status >= 400) return null;
    const rec = res.json?.[`ISBN:${isbn}`];
    if (!rec) return null;

    const coverCandidates = [
      normalizeCoverUrl(rec.cover?.large),
      normalizeCoverUrl(rec.cover?.medium),
      normalizeCoverUrl(rec.cover?.small),
    ].filter((u): u is string => Boolean(u));

    const tocLines = Array.isArray(rec.table_of_contents)
      ? rec.table_of_contents
          .map((entry: { title?: string }) => entry?.title?.trim())
          .filter(Boolean)
          .join("\n")
      : null;

    return {
      title: rec.title?.trim() || null,
      author: Array.isArray(rec.authors)
        ? rec.authors
            .map((a: { name?: string }) => a?.name)
            .filter(Boolean)
            .join(", ") || null
        : null,
      publisher: rec.publishers?.[0]?.name?.trim() || null,
      publishedYear: parseYear(rec.publish_date),
      pageCount: parseIntOrNull(rec.number_of_pages),
      coverCandidates,
      toc: cleanTocText(tocLines),
      source: "Open Library",
    };
  } catch {
    return null;
  }
}

/** 5. Hanmoto (版元ドットコム HTML — richest Japanese chapter + subsection TOC!) */
async function lookupHanmotoToc(isbn: string): Promise<SourceResult | null> {
  try {
    const res = await requestUrl({
      url: `https://www.hanmoto.com/bd/isbn/${encodeURIComponent(isbn)}`,
      method: "GET",
      throw: false,
    });
    if (res.status >= 400) return null;
    const html = res.text;
    const tocMatch = html.match(
      /data-book-contents-name=["']toc["'][^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i
    );
    const toc = cleanTocText(tocMatch?.[1]);
    if (!toc) return null;
    return {
      title: null,
      author: null,
      publisher: null,
      publishedYear: null,
      pageCount: null,
      coverCandidates: [`https://www.hanmoto.com/bd/img/${isbn}.jpg`],
      toc,
      source: "版元ドットコム",
    };
  } catch {
    return null;
  }
}

/** 6. Kinokuniya (紀伊國屋書店 HTML — strong Japanese TOC & cover fallback) */
async function lookupKinokuniyaToc(isbn: string): Promise<SourceResult | null> {
  try {
    const res = await requestUrl({
      url: `https://www.kinokuniya.co.jp/f/dsg-01-${encodeURIComponent(isbn)}`,
      method: "GET",
      throw: false,
    });
    if (res.status >= 400) return null;
    const html = res.text;
    const tocMatch = html.match(/<h3[^>]*>\s*目次\s*<\/h3>\s*<p[^>]*>([\s\S]*?)<\/p>/i);
    const toc = cleanTocText(tocMatch?.[1]);
    const ogImgMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
    const cover = normalizeCoverUrl(ogImgMatch?.[1]);
    if (!toc && !cover) return null;
    return {
      title: null,
      author: null,
      publisher: null,
      publishedYear: null,
      pageCount: null,
      coverCandidates: cover ? [cover] : [],
      toc,
      source: "紀伊國屋書店",
    };
  } catch {
    return null;
  }
}

/** Verify a cover URL actually returns a valid non-empty image (rejecting No Photo placeholders) */
async function checkCoverUrl(url: string): Promise<string | null> {
  if (BAD_COVER_RE.test(url)) return null;
  try {
    const res = await requestUrl({
      url,
      method: "GET",
      throw: false,
    });
    if (res.status < 200 || res.status >= 300) return null;
    const ct = (res.headers["content-type"] ?? res.headers["Content-Type"] ?? "").toLowerCase();
    if (!ct.startsWith("image/")) return null;
    if (res.arrayBuffer.byteLength < 1500) return null;
    return url;
  } catch {
    return null;
  }
}

async function resolveBestCoverUrl(isbn: string, candidates: string[]): Promise<string> {
  const isbn10 = isbn13ToIsbn10(isbn);
  const directFallbacks = [
    `https://cover.openbd.jp/${isbn}.jpg`,
    `https://ndlsearch.ndl.go.jp/thumbnail/${isbn}.jpg`,
    `https://www.hanmoto.com/bd/img/${isbn}.jpg`,
    `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`,
    ...(isbn10 ? [`https://covers.openlibrary.org/b/isbn/${isbn10}-L.jpg?default=false`] : []),
  ];

  const unique = [...new Set([...candidates, ...directFallbacks])];
  for (const url of unique) {
    const ok = await checkCoverUrl(url);
    if (ok) return ok;
  }
  return "";
}

export async function lookupBookByIsbn(rawIsbn: string): Promise<IsbnLookupResult | null> {
  const isbn = normalizeIsbn(rawIsbn);
  if (isbn.length !== 10 && isbn.length !== 13) {
    return null;
  }

  // Query all 6 APIs/sources in parallel for maximum speed & Japanese + international coverage
  const [openBd, ndl, google, openLib, hanmoto, kinokuniya] = await Promise.all([
    lookupOpenBd(isbn),
    lookupNdl(isbn),
    lookupGoogleBooks(isbn),
    lookupOpenLibrary(isbn),
    lookupHanmotoToc(isbn),
    lookupKinokuniyaToc(isbn),
  ]);

  // Priority order for Japanese metadata: openBD -> NDL Search -> Google Books -> Open Library
  const ordered = [openBd, ndl, google, openLib, hanmoto, kinokuniya].filter(
    (r): r is SourceResult => Boolean(r)
  );

  // Priority order for TOC: Hanmoto (full chapters+subsections) -> openBD -> Kinokuniya -> NDL -> Open Library
  const tocOrdered = [hanmoto, openBd, kinokuniya, ndl, openLib].filter(
    (r): r is SourceResult => Boolean(r)
  );

  const title = ordered.find((r) => r.title)?.title ?? "";
  const author = ordered.find((r) => r.author)?.author ?? "";
  const publisher = ordered.find((r) => r.publisher)?.publisher ?? "";
  const publishedYear = ordered.find((r) => r.publishedYear !== null)?.publishedYear ?? null;
  const pageCount = ordered.find((r) => r.pageCount !== null)?.pageCount ?? null;
  const toc = tocOrdered.find((r) => r.toc)?.toc ?? "";

  const allCoverCandidates = ordered.flatMap((r) => r.coverCandidates);
  const cover = await resolveBestCoverUrl(isbn, allCoverCandidates);

  if (!title && !cover && !toc) {
    return null;
  }

  return {
    isbn,
    title,
    author,
    publisher,
    publishedYear,
    pageCount,
    cover,
    toc,
    sources: ordered.map((r) => r.source),
  };
}
