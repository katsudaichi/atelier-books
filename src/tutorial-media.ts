export type TutorialMediaId =
  | "shelf_overview"
  | "shelf_search"
  | "shelf_sort"
  | "shelf_cols"
  | "shelf_scan"
  | "shelf_add"
  | "shelf_graph"
  | "detail_back"
  | "detail_pin"
  | "detail_ocr"
  | "detail_share"
  | "detail_canvas"
  | "detail_delete"
  | "detail_cover"
  | "detail_meta"
  | "detail_excerpt_tools"
  | "detail_add_excerpt";

const TUTORIAL_ASSET_BASE =
  "https://raw.githubusercontent.com/katsudaichi/atelier-books/main/assets/tutorial";

export function getTutorialVideoRemoteUrl(mediaId: TutorialMediaId, mobile: boolean): string {
  const folder = mobile ? "mobile" : "pc";
  return `${TUTORIAL_ASSET_BASE}/${folder}/${mediaId}.mp4`;
}
