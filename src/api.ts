import { invoke } from "@tauri-apps/api/core";
import type { FsNode } from "./types";

export const scanVault = (root: string) => invoke<FsNode[]>("vault_scan", { root });

export interface TemplateEntry {
  name: string;
  path: string;
  content: string;
}

/** 列出知识库 `.templates/*.md`（vault_scan 会跳过点目录，必须走专用命令）。 */
export const templateList = (root: string) => invoke<TemplateEntry[]>("template_list", { root });

/** 把已有文档复制成模板，返回模板文件路径。 */
export const templateSave = (root: string, path: string) =>
  invoke<string>("template_save", { root, path });

/** 删除 `.templates/` 下的一个模板。 */
export const templateDelete = (root: string, path: string) =>
  invoke<void>("template_delete", { root, path });

export const readDoc = (path: string) => invoke<string>("doc_read", { path });

export const writeDoc = (path: string, content: string) =>
  invoke<void>("doc_write", { path, content });

/* ---------- 只读表格（.xlsx / .xlsm）---------- */

export interface XlsxStyle {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  underline?: boolean;
  wrap?: boolean;
  color?: string;
  fill?: string;
  align?: "left" | "center" | "right" | string;
  valign?: "top" | "center" | "bottom" | string;
  size?: number;
  numFmt?: string;
}

export interface XlsxCell {
  /** 列号（0 起始） */
  c: number;
  text: string;
  kind: "text" | "number" | "date" | "bool" | "error" | string;
  formula?: string;
  /** 数字/日期单元格的原始数值（公式缓存数字也带），编辑与公式求值使用 */
  rawNumber?: number;
  style?: XlsxStyle;
}

export interface XlsxRow {
  r: number;
  h?: number;
  cells: XlsxCell[];
}

export interface XlsxCol {
  c: number;
  width: number;
}

export interface XlsxMerge {
  r: number;
  c: number;
  rowspan: number;
  colspan: number;
}

export interface XlsxFreeze {
  rows: number;
  cols: number;
}

export interface XlsxSheet {
  name: string;
  rowCount: number;
  colCount: number;
  defaultRowHeight: number;
  defaultColWidth: number;
  rows: XlsxRow[];
  cols: XlsxCol[];
  merges: XlsxMerge[];
  freeze?: XlsxFreeze;
  truncated: boolean;
}

export interface XlsxSheetMeta {
  name: string;
}

export interface XlsxInfo {
  fileName: string;
  size: number;
  modified: number;
  sheets: XlsxSheetMeta[];
}

/** 读取工作簿目录（工作表名与文件信息），不解析具体单元格。 */
export const xlsxInfo = (path: string) => invoke<XlsxInfo>("xlsx_info", { path });

/** 解析指定序号（0 起始）的工作表数据。 */
export const xlsxSheet = (path: string, index: number) =>
  invoke<XlsxSheet>("xlsx_sheet", { path, index });

/** 用系统默认应用（Excel / WPS 等）打开文件。 */
export const openExternal = (path: string) => invoke<void>("open_external", { path });

/* ---------- 表格编辑操作与写回 ---------- */

export type XlsxFormulaResultKind = "number" | "text" | "bool" | "error" | "blank";

export interface XlsxFormulaResult {
  kind: XlsxFormulaResultKind;
  number?: number;
  text?: string;
  bool?: boolean;
}

export type XlsxCellInput =
  | { kind: "blank" }
  | { kind: "text"; text: string }
  | { kind: "number"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "error"; text: string }
  | { kind: "formula"; formula: string; cached?: XlsxFormulaResult };

export interface XlsxStylePatch {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  underline?: boolean;
  wrap?: boolean;
  size?: number;
  color?: string;
  fill?: string;
  align?: string;
  valign?: string;
  numFmt?: string;
}

export interface XlsxCellUpdate {
  r: number;
  c: number;
  value?: XlsxCellInput;
  style?: XlsxStylePatch;
}

export type XlsxOp =
  | { type: "setCells"; sheet: string; cells: XlsxCellUpdate[] }
  | { type: "merge"; sheet: string; r: number; c: number; rowspan: number; colspan: number }
  | { type: "unmerge"; sheet: string; r: number; c: number }
  | { type: "insertRows"; sheet: string; at: number; count: number }
  | { type: "deleteRows"; sheet: string; at: number; count: number }
  | { type: "insertCols"; sheet: string; at: number; count: number }
  | { type: "deleteCols"; sheet: string; at: number; count: number }
  | { type: "addSheet"; name: string }
  | { type: "renameSheet"; old: string; new: string }
  | { type: "deleteSheet"; name: string };

/** 把编辑操作写回 .xlsx 文件，返回保存后的最新工作簿信息。 */
export const xlsxSave = (path: string, ops: XlsxOp[]) =>
  invoke<XlsxInfo>("xlsx_save", { path, ops });

export const createDoc = (dir: string, name: string) =>
  invoke<string>("doc_create", { dir, name });

export const createDir = (dir: string, name: string) =>
  invoke<string>("dir_create", { dir, name });

export const copyNode = (path: string) => invoke<string>("node_copy", { path });

export const renameNode = (path: string, newName: string) =>
  invoke<string>("node_rename", { path, newName });

/** 移动到目标文件夹（同一知识库内），返回新路径 */
export const moveNode = (root: string, path: string, targetDir: string) =>
  invoke<string>("node_move", { root, path, targetDir });

export const trashNode = (root: string, path: string) =>
  invoke<void>("node_trash", { root, path });

export const importAsset = (vault: string, docPath: string, src: string) =>
  invoke<string>("asset_import", { vault, docPath, src });

export interface DataDirInfo {
  path: string;
  fallback: boolean;
}

export interface RenamedEntry {
  from: string;
  to: string;
}

export interface ImportReport {
  imported: number;
  renamed: RenamedEntry[];
}

export interface ExportReport {
  files: number;
  bytes: number;
}

/** 解析内置数据目录（<exe 目录>/data，不可写时降级 AppData）。 */
export const dataDir = () => invoke<DataDirInfo>("data_dir");

/** 在资源管理器中打开数据目录。 */
export const openDataDir = (path: string) => invoke<void>("open_data_dir", { path });

/** 把 Markdown 文件批量复制进目标目录，重名自动加序号。 */
export const importDocs = (destDir: string, sources: string[]) =>
  invoke<ImportReport>("import_docs", { destDir, sources });

/** 导出为 zip：entries 为空打包整库，否则只打包列出的文件 / 文件夹。 */
export const exportZip = (sourceRoot: string, destFile: string, entries: string[] | null) =>
  invoke<ExportReport>("export_zip", { sourceRoot, destFile, entries });

/** 导出单个文档：本地小图内嵌成 data URL，导出后自包含。 */
export const exportDocInlined = (source: string, destFile: string, maxBytes?: number) =>
  invoke<{
    filesScanned: number;
    imagesFound: number;
    inlined: number;
    skippedLarge: number;
    missing: number;
    filesChanged: number;
  }>("export_doc_inlined", { source, destFile, maxBytes });

/** 单文件导出：按字节复制，不压缩、不改名。 */
export const exportFile = (source: string, destFile: string) =>
  invoke<ExportReport>("export_file", { source, destFile });

/** 读取置顶列表（数据根 .md-rust.json）。 */
export const pinList = (root: string) => invoke<string[]>("pin_list", { root });

/** 保存置顶列表（整表覆盖）。 */
export const pinSet = (root: string, paths: string[]) =>
  invoke<void>("pin_set", { root, paths });

/* ---------- git 同步 ---------- */

export interface SyncStatus {
  installed: boolean;
  initialized: boolean;
  hasRemote: boolean;
  remote: string;
  branch: string;
  dirty: boolean;
  ahead: number;
  behind: number;
  conflicted: boolean;
}

export interface SyncResult {
  ok: boolean;
  conflicted: boolean;
  message: string;
}

/** 本地同步状态（不访问网络，随时可查）。 */
export const gitSyncStatus = (vault: string) =>
  invoke<SyncStatus>("git_sync_status", { vault });

/** 连接远程：init（如需）+ .gitignore + 提交本地全部内容 + 合流推送。 */
export const gitSyncSetup = (vault: string, remote: string) =>
  invoke<SyncResult>("git_sync_setup", { vault, remote });

/**
 * 一次同步：提交 →（`pull` 为真时）拉取 rebase → 推送。
 *
 * 自动同步必须传 `pull = false`：拉取会改写工作区，随后被服务器通道
 * 当成「本地新增改动」再推一遍，两条通道互相回声覆盖。
 */
export const gitSyncNow = (vault: string, pull = true) =>
  invoke<SyncResult>("git_sync_now", { vault, pull });

/** 从远程同步：拉取远程，内容冲突以远程为准。 */
export const gitSyncFromRemote = (vault: string) =>
  invoke<SyncResult>("git_sync_from_remote", { vault });

/** 同步本地到远程：推送本地，内容冲突以本地为准。 */
export const gitSyncToRemote = (vault: string) =>
  invoke<SyncResult>("git_sync_to_remote", { vault });

/** 冲突处理：放弃本次同步（rebase --abort），本地保持原样。 */
export const gitSyncAbort = (vault: string) => invoke<void>("git_sync_abort", { vault });

/** 冲突处理：放弃本地未同步修改，强制对齐云端。 */
export const gitSyncResetRemote = (vault: string) =>
  invoke<void>("git_sync_reset_remote", { vault });

export function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function dirName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 2] || path;
}

export function stripExt(name: string): string {
  return name.replace(/\.(?:mdx?|xlsx|xlsm)$/i, "");
}

/** 是否为只读预览的电子表格文件（.xlsx / .xlsm）。 */
export function isSpreadsheetPath(path: string): boolean {
  return /\.(?:xlsx|xlsm)$/i.test(path);
}

export function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  return String(err);
}
