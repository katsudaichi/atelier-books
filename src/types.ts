import type { TFile, TFolder } from "obsidian";

export type EntryType = "excerpt" | "memo";

export type BookSortKey =
  | "normal"
  | "newest"
  | "oldest"
  | "tag"
  | "author"
  | "publisher"
  | "updated";

export type ExcerptSortKey =
  | "normal"
  | "newest"
  | "oldest"
  | "page"
  | "dogeared"
  | "updated";

export interface SavedGraphSettings {
  showTags?: boolean;
  showOrphans?: boolean;
  textFadeThreshold?: number;
  nodeSize?: number;
  linkThickness?: number;
  centerForce?: number;
  repelForce?: number;
  linkForce?: number;
  linkDistance?: number;
}

export interface OcrUsageStats {
  geminiDate: string; // YYYY-MM-DD (America/Los_Angeles reset window)
  geminiCount: number;
  geminiDailyLimit: number;
}

export interface TutorialState {
  shelfDismissed?: boolean;
  detailDismissed?: boolean;
}

export interface SharedBookConfig {
  roomId: string;
  secretHex: string;
  bookPath: string;
  bookTitle: string;
  joinedAt: number;
  lastSyncedAt?: number;
}

export interface AtelierBooksSettings {
  booksRootFolder: string;
  geminiApiKey: string;
  ocrEllipsis: string;
  memberName: string;
  memberColor: string;
  syncDeviceId?: string;
  syncNostrKey?: string;
  customRelays?: string[];
  sharedBooks?: Record<string, SharedBookConfig>;
  graphSettings?: SavedGraphSettings;
  ocrUsage?: OcrUsageStats;
  tutorial?: TutorialState;
}

export const DEFAULT_SETTINGS: AtelierBooksSettings = {
  booksRootFolder: "Books",
  geminiApiKey: "",
  ocrEllipsis: " |...| ",
  memberName: "",
  memberColor: "#7c6bf0",
};

export interface BookMeta {
  title: string;
  author: string;
  publisher: string;
  publishedYear: number | null;
  pageCount: number | null;
  isbn: string;
  cover: string;
  toc: string;
  tags: string[];
  pinned: boolean;
  shared?: boolean;
}

export interface BookRecord {
  id: string; // folder path
  folder: TFolder;
  indexFile: TFile;
  meta: BookMeta;
  excerptCount: number;
  maxPage: number;
  shelfOrder: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ExcerptRecord {
  id: string; // file path
  file: TFile;
  bookPath: string;
  entryType: EntryType;
  text: string;
  page: string;
  pageNumber: number | null;
  chapter: string;
  dogEared: boolean;
  tags: string[];
  by?: string;
  byColor?: string;
  linkedTargets: string[];
  order: number | null;
  createdAt: number;
  updatedAt: number;
}
