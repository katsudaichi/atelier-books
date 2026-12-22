import { App, TFile, TFolder, normalizePath, requestUrl } from "obsidian";
import type { BookMeta, BookRecord, EntryType, ExcerptRecord } from "./types";

function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim() || "Untitled";
}

function extractInlineTags(text: string): string[] {
  const out = new Set<string>();
  const re = /(?:^|[\s　])#([^\s#.,、。()（）\[\]]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.add(m[1]);
  }
  return [...out];
}

function extractWikilinks(text: string): string[] {
  const out = new Set<string>();
  const re = /\[\[([^\[\]|]+)(?:\|[^\]]+)?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > 0 && text[m.index - 1] === "!") continue;
    out.add(m[1].trim());
  }
  return [...out];
}

function parseTags(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t).replace(/^#/, "").trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(/[,\s]+/)
      .map((t) => t.replace(/^#/, "").trim())
      .filter(Boolean);
  }
  return [];
}

function parseNumberOrNull(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const m = raw.match(/\d+/);
    if (m) return Number.parseInt(m[0], 10);
  }
  return null;
}

function extractPageNumber(pageRef: string): number | null {
  if (!pageRef) return null;
  const matches = pageRef.match(/\d+/g);
  if (!matches || matches.length === 0) return null;
  return Math.max(...matches.map((m) => Number.parseInt(m, 10)).filter(Number.isFinite));
}

function stripFrontmatter(content: string): string {
  if (!content.startsWith("---")) return content.trim();
  const endIdx = content.indexOf("\n---", 3);
  if (endIdx === -1) return content.trim();
  return content.slice(endIdx + 4).trim();
}

function buildExcerptBaseName(page: string, text: string, entryType: EntryType): string {
  // Strip Markdown formatting & embeds to get clean leading 5 characters
  const plain = text
    .replace(/!\[\[[^\]]+\]\]/g, "")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => b || a)
    .replace(/[#*_~`>=\-]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const chars = Array.from(plain);
  const head =
    chars.length > 5
      ? `${chars.slice(0, 5).join("")}…`
      : chars.length > 0
      ? chars.join("")
      : entryType === "memo"
      ? "メモ"
      : "抜書き";

  const cleanPage = page.trim().replace(/^[pP]\.?\s*/, "");
  const raw = cleanPage ? `p.${cleanPage} ${head}` : head;
  return sanitizeFileName(raw) || (entryType === "memo" ? "メモ" : "抜書き");
}

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

export class BooksRepository {
  private pendingShelfOrders = new Map<string, { order: number; expiresAt: number }>();
  private pendingBookMeta = new Map<string, { patch: Partial<BookMeta>; expiresAt: number }>();
  private relaySharedPaths = new Set<string>();
  private relaySharedLoadedAt = 0;
  private nativeShareChecker: ((bookFolderPath: string) => boolean) | null = null;
  private bookRecordCache = new Map<
    string,
    {
      indexPath: string;
      indexMtime: number;
      excerptCount: number;
      latestMtime: number;
      fmRef: unknown;
      record: BookRecord;
    }
  >();
  private excerptRecordCache = new Map<
    string,
    { mtime: number; fmRef: unknown; record: ExcerptRecord }
  >();

  private cacheKey(filePath: string): string {
    return filePath.normalize("NFC");
  }

  private normalizeFolderKey(folderPath: string): string {
    return normalizePath(folderPath).replace(/^\/+|\/+$/g, "").normalize("NFC");
  }

  private collectLiveRelayPaths(): string[] {
    const out: string[] = [];
    try {
      const plugins = (
        this.app as unknown as {
          plugins?: {
            enabledPlugins?: Set<string>;
            plugins?: Record<string, Record<string, unknown>>;
          };
        }
      ).plugins;
      if (!plugins?.enabledPlugins?.has("system3-relay")) return out;
      const relay = plugins.plugins?.["system3-relay"];
      if (!relay) return out;

      const extractFrom = (container: unknown) => {
        if (!container) return;
        const pushEntry = (item: unknown) => {
          if (typeof item === "string" && item.trim()) {
            out.push(this.normalizeFolderKey(item));
          } else if (item && typeof item === "object" && "path" in item) {
            const p = (item as { path?: unknown }).path;
            if (typeof p === "string" && p.trim()) {
              out.push(this.normalizeFolderKey(p));
            }
          }
        };
        if (Array.isArray(container)) {
          container.forEach(pushEntry);
        } else if (container instanceof Set || container instanceof Map) {
          for (const v of container.values()) pushEntry(v);
        } else if (typeof container === "object") {
          const rec = container as Record<string, unknown>;
          if (Array.isArray(rec.items)) rec.items.forEach(pushEntry);
          else if (typeof (container as Iterable<unknown>)[Symbol.iterator] === "function") {
            for (const v of container as Iterable<unknown>) pushEntry(v);
          }
        }
      };

      extractFrom(relay.sharedFolders);
      const settings = relay.settings as Record<string, unknown> | undefined;
      extractFrom(settings?.sharedFolders);
    } catch {
      // ignore if Relay internals change
    }
    return out;
  }

  async refreshRelaySharedFolders(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - this.relaySharedLoadedAt < 2500) return;
    this.relaySharedLoadedAt = now;

    const next = new Set<string>(this.collectLiveRelayPaths());
    try {
      const plugins = (
        this.app as unknown as {
          plugins?: { enabledPlugins?: Set<string> };
        }
      ).plugins;
      if (plugins?.enabledPlugins?.has("system3-relay")) {
        const dataPath = normalizePath(`${this.app.vault.configDir}/plugins/system3-relay/data.json`);
        if (await this.app.vault.adapter.exists(dataPath)) {
          const raw = await this.app.vault.adapter.read(dataPath);
          const parsed = JSON.parse(raw) as { sharedFolders?: Array<{ path?: string }> };
          if (Array.isArray(parsed?.sharedFolders)) {
            for (const entry of parsed.sharedFolders) {
              if (typeof entry?.path === "string" && entry.path.trim()) {
                next.add(this.normalizeFolderKey(entry.path));
              }
            }
          }
        }
      }
    } catch {
      // ignore unreadable or absent Relay data.json
    }
    this.relaySharedPaths = next;
  }

  setNativeShareChecker(fn: (bookFolderPath: string) => boolean): void {
    this.nativeShareChecker = fn;
  }

  isBookShared(bookFolderPath: string): boolean {
    if (this.nativeShareChecker?.(bookFolderPath)) return true;
    return this.isBookRelayShared(bookFolderPath);
  }

  isBookRelayShared(bookFolderPath: string): boolean {
    const norm = this.normalizeFolderKey(bookFolderPath);
    if (!norm) return false;
    const candidates = new Set<string>([
      ...this.relaySharedPaths,
      ...this.collectLiveRelayPaths(),
    ]);
    for (const sp of candidates) {
      if (!sp) continue;
      if (norm === sp || norm.startsWith(`${sp}/`)) {
        return true;
      }
    }
    return false;
  }

  constructor(private app: App, private getRootFolder: () => string) {}

  getRootPath(): string {
    return normalizePath(this.getRootFolder().trim() || "Books");
  }

  async ensureRootFolder(): Promise<TFolder> {
    const rootPath = this.getRootPath();
    const existing = this.app.vault.getAbstractFileByPath(rootPath);
    if (existing instanceof TFolder) return existing;
    return await this.app.vault.createFolder(rootPath);
  }

  resolveCoverSrc(cover: string, sourcePath: string, isbn?: string): string | null {
    const trimmed = cover.trim();
    if (trimmed) {
      if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("data:")) {
        return trimmed;
      }
      const linkTarget = trimmed.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
      const linked = this.app.metadataCache.getFirstLinkpathDest(linkTarget, sourcePath);
      if (linked instanceof TFile) {
        return this.app.vault.getResourcePath(linked);
      }
      const direct = this.app.vault.getAbstractFileByPath(normalizePath(linkTarget));
      if (direct instanceof TFile) {
        return this.app.vault.getResourcePath(direct);
      }
    }
    // Fallback: local per-vault cover cache outside shared book folders (immune to Relay free-tier image blocking!)
    const normIsbn = (isbn ?? "").replace(/[^0-9Xx]/g, "");
    if (normIsbn.length === 10 || normIsbn.length === 13) {
      const cachePath = normalizePath(`${this.getRootPath()}/covers/${normIsbn}.jpg`);
      const cached = this.app.vault.getAbstractFileByPath(cachePath);
      if (cached instanceof TFile) {
        return this.app.vault.getResourcePath(cached);
      }
    }
    return null;
  }

  private findBookIndexFile(folder: TFolder): TFile | null {
    const mdFiles = folder.children.filter((c): c is TFile => c instanceof TFile && c.extension === "md");
    if (mdFiles.length === 0) return null;

    // 1. Exact folder-name match (e.g., Books/思考の整理学/思考の整理学.md)
    const sameName = mdFiles.find((f) => f.basename === folder.name);
    if (sameName) return sameName;

    // 2. Frontmatter type === "book"
    const typed = mdFiles.find((f) => {
      const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
      return fm?.type === "book";
    });
    if (typed) return typed;

    // 3. index.md or _book.md
    const fallback = mdFiles.find((f) => f.basename.toLowerCase() === "index" || f.basename === "_book");
    return fallback ?? null;
  }

  listBooks(): BookRecord[] {
    const rootPath = this.getRootPath();
    const root = this.app.vault.getAbstractFileByPath(rootPath);
    if (!(root instanceof TFolder)) return [];

    const books: BookRecord[] = [];
    const seenFolders = new Set<string>();
    const now = Date.now();

    for (const child of root.children) {
      if (!(child instanceof TFolder)) continue;
      if (child.name.startsWith(".") || child.name.toLowerCase() === "covers") continue;

      const indexFile = this.findBookIndexFile(child);
      if (!indexFile) continue;

      seenFolders.add(child.path);
      const rawFm = this.app.metadataCache.getFileCache(indexFile)?.frontmatter;
      const fm = rawFm ?? {};
      const key = this.cacheKey(indexFile.path);
      const pendingMetaEntry = this.pendingBookMeta.get(key);
      const pm =
        pendingMetaEntry && pendingMetaEntry.expiresAt > now ? pendingMetaEntry.patch : undefined;
      if (pendingMetaEntry && pendingMetaEntry.expiresAt <= now) {
        this.pendingBookMeta.delete(key);
      }

      const pendingOrderEntry = this.pendingShelfOrders.get(key);

      let excerptCount = 0;
      let latestMtime = indexFile.stat.mtime;
      for (const c of child.children) {
        if (c instanceof TFile && c.extension === "md" && c.path !== indexFile.path) {
          excerptCount += 1;
          if (c.stat.mtime > latestMtime) latestMtime = c.stat.mtime;
        }
      }

      // Fast O(1) cache hit when book metadata & children haven't changed (scales effortlessly to 5,000+ books!)
      if (!pm && !pendingOrderEntry && now - indexFile.stat.ctime >= 60_000) {
        const hit = this.bookRecordCache.get(child.path);
        if (
          hit &&
          hit.indexPath === indexFile.path &&
          hit.indexMtime === indexFile.stat.mtime &&
          hit.excerptCount === excerptCount &&
          hit.latestMtime === latestMtime &&
          hit.fmRef === rawFm
        ) {
          hit.record.folder = child;
          hit.record.indexFile = indexFile;
          books.push(hit.record);
          continue;
        }
      }

      const meta: BookMeta = {
        title:
          (typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : "") ||
          (pm?.title?.trim() || child.name),
        author:
          (typeof fm.author === "string" && fm.author.trim() ? fm.author.trim() : "") ||
          (pm?.author?.trim() ?? ""),
        publisher:
          (typeof fm.publisher === "string" && fm.publisher.trim() ? fm.publisher.trim() : "") ||
          (pm?.publisher?.trim() ?? ""),
        publishedYear: parseNumberOrNull(fm.published ?? fm.publishedYear) ?? pm?.publishedYear ?? null,
        pageCount: parseNumberOrNull(fm.pages ?? fm.pageCount) ?? pm?.pageCount ?? null,
        isbn: (fm.isbn ? String(fm.isbn).trim() : "") || (pm?.isbn?.trim() ?? ""),
        cover:
          (typeof fm.cover === "string" && fm.cover.trim() ? fm.cover.trim() : "") ||
          (pm?.cover?.trim() ?? ""),
        toc: (typeof fm.toc === "string" && fm.toc ? fm.toc : "") || (pm?.toc ?? ""),
        tags: parseTags(fm.tags).length > 0 ? parseTags(fm.tags) : (pm?.tags ?? []),
        pinned: fm.pinned !== undefined ? Boolean(fm.pinned) : Boolean(pm?.pinned),
        shared: fm.shared !== undefined ? Boolean(fm.shared) : Boolean(pm?.shared),
      };
      if (pm?.cover && !fm.cover) {
        meta.cover = pm.cover;
      }

      const cachedOrder =
        typeof fm.shelfOrder === "number" && Number.isFinite(fm.shelfOrder) ? fm.shelfOrder : null;
      let shelfOrder = cachedOrder;
      if (pendingOrderEntry) {
        if (pendingOrderEntry.expiresAt > now) {
          shelfOrder = cachedOrder ?? pendingOrderEntry.order;
          if (cachedOrder === pendingOrderEntry.order) {
            this.pendingShelfOrders.delete(key);
          }
        } else {
          this.pendingShelfOrders.delete(key);
        }
      }
      // Guarantee: a freshly created book whose metadataCache hasn't indexed shelfOrder yet NEVER sinks to the back
      if (shelfOrder === null && now - indexFile.stat.ctime < 60_000) {
        shelfOrder = -1_000_000;
      }

      const record: BookRecord = {
        id: child.path,
        folder: child,
        indexFile,
        meta,
        excerptCount,
        maxPage: 0,
        shelfOrder,
        createdAt: indexFile.stat.ctime,
        updatedAt: latestMtime,
      };

      if (!pm && !pendingOrderEntry) {
        this.bookRecordCache.set(child.path, {
          indexPath: indexFile.path,
          indexMtime: indexFile.stat.mtime,
          excerptCount,
          latestMtime,
          fmRef: rawFm,
          record,
        });
      }

      books.push(record);
    }

    if (this.bookRecordCache.size > seenFolders.size) {
      for (const k of this.bookRecordCache.keys()) {
        if (!seenFolders.has(k)) this.bookRecordCache.delete(k);
      }
    }

    return books;
  }

  async listExcerpts(book: BookRecord): Promise<ExcerptRecord[]> {
    const mdFiles = book.folder.children.filter(
      (c): c is TFile => c instanceof TFile && c.extension === "md" && c.path !== book.indexFile.path
    );

    const records = await Promise.all(
      mdFiles.map(async (file): Promise<ExcerptRecord> => {
        const rawFm = this.app.metadataCache.getFileCache(file)?.frontmatter;
        const cached = this.excerptRecordCache.get(file.path);
        if (cached && cached.mtime === file.stat.mtime && cached.fmRef === rawFm) {
          cached.record.file = file;
          cached.record.bookPath = book.id;
          return cached.record;
        }

        const raw = await this.app.vault.cachedRead(file);
        const fm = rawFm ?? {};
        const body = stripFrontmatter(raw);
        const entryType: EntryType = fm.type === "memo" || fm.entryType === "memo" ? "memo" : "excerpt";
        let page = fm.page !== undefined && fm.page !== null ? String(fm.page).trim() : "";
        let chapter = fm.chapter !== undefined && fm.chapter !== null ? String(fm.chapter).trim() : "";

        const fmTags = parseTags(fm.tags);
        const inlineTags = extractInlineTags(body);
        const mergedTags = [...new Set([...fmTags, ...inlineTags])];
        const linkedTargets = extractWikilinks(body);
        let orderVal: number | null =
          typeof fm.order === "number" && Number.isFinite(fm.order) ? fm.order : null;
        if (raw.startsWith("---") && (orderVal === null || !page || !chapter)) {
          const endFm = raw.indexOf("\n---", 3);
          if (endFm !== -1) {
            const fmBlock = raw.slice(3, endFm);
            const parseRawYamlStr = (key: string): string => {
              const m = fmBlock.match(new RegExp(`^${key}:\\s*(.+)\\s*$`, "m"));
              if (!m) return "";
              let v = m[1].trim();
              if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
                try {
                  v = JSON.parse(v);
                } catch {
                  v = v.slice(1, -1);
                }
              }
              return v.trim();
            };
            if (!page) page = parseRawYamlStr("page");
            if (!chapter) chapter = parseRawYamlStr("chapter");
            if (orderVal === null) {
              const m = fmBlock.match(/^order:\s*(-?\d+(?:\.\d+)?)\s*$/m);
              if (m) {
                const parsed = Number(m[1]);
                if (Number.isFinite(parsed)) orderVal = parsed;
              }
            }
          }
        }

        const record: ExcerptRecord = {
          id: file.path,
          file,
          bookPath: book.id,
          entryType,
          text: body,
          page,
          pageNumber: extractPageNumber(page),
          chapter,
          dogEared: Boolean(fm.dogEared),
          tags: mergedTags,
          by: typeof fm.by === "string" && fm.by.trim() ? fm.by.trim() : undefined,
          byColor: typeof fm.byColor === "string" && fm.byColor.trim() ? fm.byColor.trim() : undefined,
          linkedTargets,
          order: orderVal,
          createdAt: file.stat.ctime,
          updatedAt: file.stat.mtime,
        };
        this.excerptRecordCache.set(file.path, { mtime: file.stat.mtime, fmRef: rawFm, record });
        return record;
      })
    );

    return records;
  }

  async createBook(meta: BookMeta): Promise<BookRecord> {
    await this.ensureRootFolder();
    const safeTitle = sanitizeFileName(meta.title);
    const folderPath = normalizePath(`${this.getRootPath()}/${safeTitle}`);

    let folder = this.app.vault.getAbstractFileByPath(folderPath);
    if (!(folder instanceof TFolder)) {
      folder = await this.app.vault.createFolder(folderPath);
    }

    // Assign shelfOrder smaller than all existing books so newly added books appear at the top/start
    const existingBooks = this.listBooks();
    const minShelfOrder = existingBooks.reduce(
      (min, b) => (b.shelfOrder !== null ? Math.min(min, b.shelfOrder) : min),
      0
    );
    const nextShelfOrder = minShelfOrder - 1;

    const indexPath = normalizePath(`${folderPath}/${safeTitle}.md`);
    let indexFile = this.app.vault.getAbstractFileByPath(indexPath);
    if (!(indexFile instanceof TFile)) {
      const lines: string[] = [
        "---",
        "type: book",
        `title: ${yamlString(meta.title.trim() || safeTitle)}`,
        `author: ${yamlString(meta.author.trim())}`,
        `publisher: ${yamlString(meta.publisher.trim())}`,
        `published: ${meta.publishedYear ?? ""}`,
        `pages: ${meta.pageCount ?? ""}`,
        `isbn: ${yamlString(meta.isbn.trim())}`,
        `cover: ${yamlString(meta.cover.trim())}`,
        `pinned: ${meta.pinned ? "true" : "false"}`,
        `shelfOrder: ${nextShelfOrder}`,
      ];
      if (meta.tags.length > 0) {
        lines.push("tags:");
        for (const t of meta.tags) {
          lines.push(`  - ${yamlString(t)}`);
        }
      } else {
        lines.push("tags: []");
      }
      lines.push("---", "", `# ${meta.title.trim() || safeTitle}`, "");
      indexFile = await this.app.vault.create(indexPath, lines.join("\n"));
      const expiresAt = Date.now() + 60_000;
      const key = this.cacheKey((indexFile as TFile).path);
      this.pendingShelfOrders.set(key, { order: nextShelfOrder, expiresAt });
      this.pendingBookMeta.set(key, {
        patch: { ...meta, title: meta.title.trim() || safeTitle },
        expiresAt,
      });
      if (meta.toc && meta.toc.trim()) {
        await this.app.fileManager.processFrontMatter(indexFile as TFile, (fm) => {
          fm.toc = meta.toc;
          fm.shelfOrder = nextShelfOrder;
        });
      }
    } else {
      // Even if a folder/file with the same title already existed, bring it to the front!
      const expiresAt = Date.now() + 60_000;
      const key = this.cacheKey(indexFile.path);
      this.pendingShelfOrders.set(key, { order: nextShelfOrder, expiresAt });
      await this.app.fileManager.processFrontMatter(indexFile, (fm) => {
        fm.shelfOrder = nextShelfOrder;
      });
    }

    return {
      id: folder.path,
      folder: folder as TFolder,
      indexFile: indexFile as TFile,
      meta: { ...meta, title: meta.title.trim() || safeTitle },
      excerptCount: 0,
      maxPage: 0,
      shelfOrder: nextShelfOrder,
      createdAt: (indexFile as TFile).stat.ctime,
      updatedAt: (indexFile as TFile).stat.mtime,
    };
  }

  async updateBookMeta(book: BookRecord, patch: Partial<BookMeta>): Promise<void> {
    const prevKey = this.cacheKey(book.indexFile.path);
    const expiresAt = Date.now() + 60_000;
    const prevPending = this.pendingBookMeta.get(prevKey)?.patch ?? {};
    this.pendingBookMeta.set(prevKey, { patch: { ...prevPending, ...patch }, expiresAt });
    const prevOrder = this.pendingShelfOrders.get(prevKey);
    if (prevOrder) {
      this.pendingShelfOrders.set(prevKey, { order: prevOrder.order, expiresAt });
    }

    await this.app.fileManager.processFrontMatter(book.indexFile, (fm) => {
      fm.type = "book";
      if (patch.title !== undefined) fm.title = patch.title;
      if (patch.author !== undefined) fm.author = patch.author;
      if (patch.publisher !== undefined) fm.publisher = patch.publisher;
      if (patch.publishedYear !== undefined) fm.published = patch.publishedYear ?? "";
      if (patch.pageCount !== undefined) fm.pages = patch.pageCount ?? "";
      if (patch.isbn !== undefined) fm.isbn = patch.isbn;
      if (patch.cover !== undefined) fm.cover = patch.cover;
      if (patch.toc !== undefined) fm.toc = patch.toc;
      if (patch.tags !== undefined) fm.tags = patch.tags;
      if (patch.pinned !== undefined) fm.pinned = patch.pinned;
      if (patch.shared !== undefined) fm.shared = patch.shared;
    });

    // Always keep the note's H1 heading, filename, and book folder in sync with the book title!
    const nextTitle = (patch.title ?? book.meta.title).trim();
    if (nextTitle && !nextTitle.startsWith("無題の本")) {
      // 1. Sync first `# Heading` inside the index note body
      try {
        const raw = await this.app.vault.read(book.indexFile);
        let fmPart = "";
        let bodyPart = raw;
        if (raw.startsWith("---")) {
          const endIdx = raw.indexOf("\n---", 3);
          if (endIdx !== -1) {
            fmPart = raw.slice(0, endIdx + 4);
            bodyPart = raw.slice(endIdx + 4);
          }
        }
        const updatedBody = /^(\s*)#\s+.+$/m.test(bodyPart)
          ? bodyPart.replace(/^(\s*)#\s+.+$/m, `$1# ${nextTitle}`)
          : `\n\n# ${nextTitle}\n${bodyPart}`;
        const nextRaw = `${fmPart}${updatedBody}`;
        if (nextRaw !== raw) {
          await this.app.vault.modify(book.indexFile, nextRaw);
        }
      } catch {
        // ignore body sync error
      }

      // 2. Rename index file & folder via fileManager.renameFile (auto-updates [[wikilinks]]!)
      const safeName = sanitizeFileName(nextTitle);
      if (safeName && book.indexFile.basename !== safeName) {
        let targetFilePath = normalizePath(`${book.folder.path}/${safeName}.md`);
        let s = 2;
        while (this.app.vault.getAbstractFileByPath(targetFilePath)) {
          targetFilePath = normalizePath(`${book.folder.path}/${safeName} ${s}.md`);
          s += 1;
        }
        try {
          await this.app.fileManager.renameFile(book.indexFile, targetFilePath);
        } catch {
          // ignore rename error
        }
      }
      if (safeName && book.folder.name !== safeName) {
        const oldFolderPath = book.folder.path;
        const parentPath = book.folder.parent?.path ?? this.getRootPath();
        const baseFolderPath = parentPath ? `${parentPath}/${safeName}` : safeName;
        let targetFolderPath = normalizePath(baseFolderPath);
        let s = 2;
        while (this.app.vault.getAbstractFileByPath(targetFolderPath)) {
          targetFolderPath = normalizePath(`${baseFolderPath} ${s}`);
          s += 1;
        }
        try {
          await this.app.fileManager.renameFile(book.folder, targetFolderPath);
          book.id = book.folder.path;
          // Keep local cover path in sync with the renamed book folder!
          if (book.meta.cover && book.meta.cover.startsWith(`${oldFolderPath}/`)) {
            const nextCover = `${book.folder.path}/${book.meta.cover.slice(oldFolderPath.length + 1)}`;
            book.meta.cover = nextCover;
            await this.app.fileManager.processFrontMatter(book.indexFile, (fm) => {
              fm.cover = nextCover;
            });
          }
        } catch {
          // ignore rename error
        }
      }
    }

    // Migrate pending caches if indexFile path changed during rename
    const nextKey = this.cacheKey(book.indexFile.path);
    if (nextKey !== prevKey) {
      const pOrder = this.pendingShelfOrders.get(prevKey);
      if (pOrder) {
        this.pendingShelfOrders.delete(prevKey);
        this.pendingShelfOrders.set(nextKey, { order: pOrder.order, expiresAt: Date.now() + 60_000 });
      }
      const pMeta = this.pendingBookMeta.get(prevKey);
      if (pMeta) {
        this.pendingBookMeta.delete(prevKey);
        this.pendingBookMeta.set(nextKey, {
          patch: { ...pMeta.patch, cover: book.meta.cover },
          expiresAt: Date.now() + 60_000,
        });
      }
    }
  }

  async createExcerpt(
    book: BookRecord,
    input: {
      entryType: EntryType;
      text: string;
      page: string;
      chapter: string;
      tags: string[];
      dogEared?: boolean;
      by?: string;
      byColor?: string;
    }
  ): Promise<ExcerptRecord> {
    // Place newly created excerpt at the very top (order smaller than all existing)
    const existingExcerpts = await this.listExcerpts(book);
    const minOrder = existingExcerpts.reduce(
      (min, e) => (e.order !== null ? Math.min(min, e.order) : min),
      0
    );
    const nextOrder = minOrder - 1;

    const baseName = buildExcerptBaseName(input.page, input.text, input.entryType);
    let filePath = normalizePath(`${book.folder.path}/${baseName}.md`);
    let suffix = 1;
    while (this.app.vault.getAbstractFileByPath(filePath)) {
      filePath = normalizePath(`${book.folder.path}/${baseName} (${suffix}).md`);
      suffix += 1;
    }
    const dogEared = Boolean(input.dogEared);
    const byName = input.by?.trim().replace(/^#+/, "") || "";
    const byColor = input.byColor?.trim() || "";
    const mergedInitTags = [...new Set([...input.tags, ...(byName ? [byName] : [])])];

    const lines: string[] = [
      "---",
      `type: ${input.entryType}`,
      `book: ${yamlString(`[[${book.indexFile.basename}]]`)}`,
      `page: ${yamlString(input.page.trim())}`,
      `chapter: ${yamlString(input.chapter.trim())}`,
      `dogEared: ${dogEared ? "true" : "false"}`,
      `order: ${nextOrder}`,
    ];
    if (byName) {
      lines.push(`by: ${yamlString(byName)}`);
      if (byColor) lines.push(`byColor: ${yamlString(byColor)}`);
    }
    if (mergedInitTags.length > 0) {
      lines.push("tags:");
      for (const t of mergedInitTags) {
        lines.push(`  - ${yamlString(t)}`);
      }
    } else {
      lines.push("tags: []");
    }
    lines.push("---", "", input.text.trim(), "");

    const file = await this.app.vault.create(filePath, lines.join("\n"));
    const trimmed = input.text.trim();
    const pageStr = input.page.trim();
    const chapterStr = input.chapter.trim();

    return {
      id: file.path,
      file,
      bookPath: book.id,
      entryType: input.entryType,
      text: trimmed,
      page: pageStr,
      pageNumber: extractPageNumber(pageStr),
      chapter: chapterStr,
      dogEared,
      tags: [...new Set([...mergedInitTags, ...extractInlineTags(trimmed)])],
      by: byName || undefined,
      byColor: byColor || undefined,
      linkedTargets: extractWikilinks(trimmed),
      order: nextOrder,
      createdAt: file.stat.ctime,
      updatedAt: file.stat.mtime,
    };
  }

  private async syncExcerptFileName(excerpt: ExcerptRecord): Promise<void> {
    const folder = excerpt.file.parent;
    if (!folder) return;
    const baseName = buildExcerptBaseName(excerpt.page, excerpt.text, excerpt.entryType);
    if (!baseName) return;
    // Skip if already matches exact name or numbered variant (e.g. "p.24 学校はグラ… (1)")
    if (
      excerpt.file.basename === baseName ||
      excerpt.file.basename.startsWith(`${baseName} (`) ||
      excerpt.file.basename.startsWith(`${baseName} `)
    ) {
      return;
    }
    let targetPath = normalizePath(`${folder.path}/${baseName}.md`);
    let suffix = 1;
    while (this.app.vault.getAbstractFileByPath(targetPath)) {
      targetPath = normalizePath(`${folder.path}/${baseName} (${suffix}).md`);
      suffix += 1;
    }
    try {
      await this.app.fileManager.renameFile(excerpt.file, targetPath);
      excerpt.id = excerpt.file.path;
    } catch {
      // ignore rename error
    }
  }

  async updateExcerptBody(excerpt: ExcerptRecord, nextBody: string): Promise<void> {
    const raw = await this.app.vault.read(excerpt.file);
    let frontmatterBlock = "";
    if (raw.startsWith("---")) {
      const endIdx = raw.indexOf("\n---", 3);
      if (endIdx !== -1) {
        frontmatterBlock = raw.slice(0, endIdx + 4);
      }
    }
    const nextContent = frontmatterBlock
      ? `${frontmatterBlock}\n\n${nextBody.trimEnd()}\n`
      : `${nextBody.trimEnd()}\n`;
    if (nextContent !== raw) {
      await this.app.vault.modify(excerpt.file, nextContent);
    }
    excerpt.text = nextBody;
    await this.syncExcerptFileName(excerpt);
  }

  async updateExcerptMeta(
    excerpt: ExcerptRecord,
    patch: { entryType?: EntryType; page?: string; chapter?: string; dogEared?: boolean }
  ): Promise<void> {
    await this.app.fileManager.processFrontMatter(excerpt.file, (fm) => {
      if (patch.entryType !== undefined) fm.type = patch.entryType;
      if (patch.page !== undefined) fm.page = patch.page.trim();
      if (patch.chapter !== undefined) fm.chapter = patch.chapter.trim();
      if (patch.dogEared !== undefined) fm.dogEared = patch.dogEared;
    });
    if (patch.entryType !== undefined) excerpt.entryType = patch.entryType;
    if (patch.page !== undefined) {
      excerpt.page = patch.page.trim();
      excerpt.pageNumber = extractPageNumber(excerpt.page);
      await this.syncExcerptFileName(excerpt);
    }
    if (patch.chapter !== undefined) excerpt.chapter = patch.chapter.trim();
    if (patch.dogEared !== undefined) excerpt.dogEared = patch.dogEared;
  }

  async toggleDogEar(excerpt: ExcerptRecord): Promise<void> {
    await this.app.fileManager.processFrontMatter(excerpt.file, (fm) => {
      fm.dogEared = !Boolean(fm.dogEared);
    });
  }

  async saveBookOrder(books: BookRecord[], orderedIds: string[]): Promise<void> {
    const map = new Map(books.map((b) => [b.id, b]));
    for (let i = 0; i < orderedIds.length; i++) {
      const rec = map.get(orderedIds[i]);
      if (!rec) continue;
      rec.shelfOrder = i;
      this.pendingShelfOrders.set(this.cacheKey(rec.indexFile.path), { order: i, expiresAt: Date.now() + 60_000 });
      await this.app.fileManager.processFrontMatter(rec.indexFile, (fm) => {
        fm.shelfOrder = i;
      });
    }
  }

  async saveExcerptOrder(excerpts: ExcerptRecord[], orderedIds: string[]): Promise<void> {
    const map = new Map(excerpts.map((e) => [e.id, e]));
    for (let i = 0; i < orderedIds.length; i++) {
      const rec = map.get(orderedIds[i]);
      if (!rec) continue;
      await this.app.fileManager.processFrontMatter(rec.file, (fm) => {
        fm.order = i;
      });
    }
  }

  async saveBookCoverBlob(book: BookRecord, blob: Blob): Promise<string> {
    const stamp = formatTimestamp(new Date());
    const imgDir = normalizePath(`${book.folder.path}/images`);
    const existingDir = this.app.vault.getAbstractFileByPath(imgDir);
    if (!(existingDir instanceof TFolder)) {
      await this.app.vault.createFolder(imgDir);
    }
    const imgPath = normalizePath(`${imgDir}/cover-${stamp}.jpg`);
    const buffer = await blob.arrayBuffer();
    const created = await this.app.vault.createBinary(imgPath, buffer);
    // Delete previous cover files in images/ (and book root if any) so replacing or re-fetching never leaves duplicates
    const dir = this.app.vault.getAbstractFileByPath(imgDir);
    if (dir instanceof TFolder) {
      const stale = dir.children.filter(
        (c): c is TFile =>
          c instanceof TFile &&
          c.path !== created.path &&
          /^cover(-.*)?\.(jpe?g|png|webp|gif)$/i.test(c.name)
      );
      for (const oldFile of stale) {
        try {
          await this.app.fileManager.trashFile(oldFile);
        } catch {
          // ignore cleanup failure
        }
      }
    }
    return imgPath;
  }

  /** Download a remote cover URL, resize/compress to lightweight JPEG (max 560px), and store locally in the book folder */
  async downloadAndStoreCompressedCover(book: BookRecord, remoteUrl: string): Promise<string> {
    if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl)) return remoteUrl;
    try {
      const res = await requestUrl({ url: remoteUrl, method: "GET", throw: false });
      if (res.status < 200 || res.status >= 300 || res.arrayBuffer.byteLength < 1024) {
        return remoteUrl;
      }
      const ct = res.headers["content-type"] || res.headers["Content-Type"] || "image/jpeg";
      const rawBlob = new Blob([res.arrayBuffer], { type: ct });
      const objUrl = URL.createObjectURL(rawBlob);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error("image load failed"));
          el.src = objUrl;
        });
        const maxEdge = 560;
        const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return await this.saveBookCoverBlob(book, rawBlob);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const compressed = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error("toBlob failed"))),
            "image/jpeg",
            0.8
          );
        });
        return await this.saveBookCoverBlob(book, compressed);
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    } catch {
      return remoteUrl;
    }
  }

  /** Download and store a compressed cover in the vault-local `.covers/<isbn>.jpg` cache (outside Relay-shared book folders) */
  async downloadCoverToLocalCache(isbn: string, remoteUrl: string): Promise<string | null> {
    const normIsbn = isbn.replace(/[^0-9Xx]/g, "");
    if (!normIsbn || !remoteUrl || !/^https?:\/\//i.test(remoteUrl)) return null;
    try {
      const res = await requestUrl({ url: remoteUrl, method: "GET", throw: false });
      if (res.status < 200 || res.status >= 300 || res.arrayBuffer.byteLength < 1024) {
        return null;
      }
      const ct = res.headers["content-type"] || res.headers["Content-Type"] || "image/jpeg";
      const rawBlob = new Blob([res.arrayBuffer], { type: ct });
      const objUrl = URL.createObjectURL(rawBlob);
      let finalBlob: Blob = rawBlob;
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error("image load failed"));
          el.src = objUrl;
        });
        const maxEdge = 560;
        const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          const compressed = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob((b) => resolve(b), "image/jpeg", 0.8)
          );
          if (compressed) finalBlob = compressed;
        }
      } finally {
        URL.revokeObjectURL(objUrl);
      }

      const cacheDir = normalizePath(`${this.getRootPath()}/covers`);
      if (!(this.app.vault.getAbstractFileByPath(cacheDir) instanceof TFolder)) {
        await this.app.vault.createFolder(cacheDir);
      }
      const cachePath = normalizePath(`${cacheDir}/${normIsbn}.jpg`);
      const buf = await finalBlob.arrayBuffer();
      const existing = this.app.vault.getAbstractFileByPath(cachePath);
      if (existing instanceof TFile) {
        await this.app.vault.modifyBinary(existing, buf);
        return this.app.vault.getResourcePath(existing);
      }
      const created = await this.app.vault.createBinary(cachePath, buf);
      return this.app.vault.getResourcePath(created);
    } catch {
      return null;
    }
  }

  async saveAttachedImage(book: BookRecord, file: File): Promise<string> {
    const rawExt = file.name.includes(".")
      ? file.name.split(".").pop()?.toLowerCase() || ""
      : "";
    const isGifOrSvg = rawExt === "gif" || rawExt === "svg" || file.type === "image/gif" || file.type === "image/svg+xml";

    let outBlob: Blob = file;
    let outExt = rawExt && /^[a-z0-9]{2,5}$/.test(rawExt) ? rawExt : "jpg";
    if (outExt === "heic" || outExt === "heif" || !["png", "jpg", "jpeg", "webp", "gif", "svg"].includes(outExt)) {
      outExt = "jpg";
    }

    // Normalize HEIC / large camera photos into lightweight universally-renderable JPEG (or PNG if small PNG)
    if (!isGifOrSvg) {
      const keepPng = (rawExt === "png" || file.type === "image/png") && file.size <= 800 * 1024;
      if (!keepPng) {
        const objUrl = URL.createObjectURL(file);
        try {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("image decode failed"));
            el.src = objUrl;
          });
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            const maxEdge = 1400;
            const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
            const w = Math.max(1, Math.round(img.naturalWidth * scale));
            const h = Math.max(1, Math.round(img.naturalHeight * scale));
            const canvas = document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext("2d");
            if (ctx) {
              ctx.fillStyle = "#ffffff";
              ctx.fillRect(0, 0, w, h);
              ctx.drawImage(img, 0, 0, w, h);
              const jpegBlob = await new Promise<Blob | null>((resolve) =>
                canvas.toBlob((b) => resolve(b), "image/jpeg", 0.85)
              );
              if (jpegBlob) {
                outBlob = jpegBlob;
                outExt = "jpg";
              }
            }
          }
        } catch {
          // Fallback to original binary if browser cannot decode into canvas
        } finally {
          URL.revokeObjectURL(objUrl);
        }
      } else {
        outExt = "png";
      }
    }

    const stamp = formatTimestamp(new Date());
    const imgDir = normalizePath(`${book.folder.path}/images`);
    const existingDir = this.app.vault.getAbstractFileByPath(imgDir);
    if (!(existingDir instanceof TFolder)) {
      await this.app.vault.createFolder(imgDir);
    }

    let imgPath = normalizePath(`${imgDir}/img-${stamp}.${outExt}`);
    let suffix = 1;
    while (this.app.vault.getAbstractFileByPath(imgPath)) {
      imgPath = normalizePath(`${imgDir}/img-${stamp}-${suffix}.${outExt}`);
      suffix += 1;
    }

    const buffer = await outBlob.arrayBuffer();
    await this.app.vault.createBinary(imgPath, buffer);
    return `![[${imgPath}]]`;
  }

  async deleteExcerpt(excerpt: ExcerptRecord): Promise<void> {
    await this.app.vault.trash(excerpt.file, true);
  }

  async deleteBook(book: BookRecord): Promise<void> {
    await this.app.vault.trash(book.folder, true);
  }

  async openOrCreateBookCanvas(book: BookRecord): Promise<TFile> {
    const canvasPath = normalizePath(`${book.folder.path}/${book.indexFile.basename}.canvas`);
    const existing = this.app.vault.getAbstractFileByPath(canvasPath);
    if (existing instanceof TFile) {
      return existing;
    }

    const initialCanvas = {
      nodes: [
        {
          id: "book-root-node",
          type: "file",
          file: book.indexFile.path,
          x: -200,
          y: -140,
          width: 400,
          height: 280,
        },
      ],
      edges: [],
    };

    return await this.app.vault.create(canvasPath, JSON.stringify(initialCanvas, null, 2));
  }
}
