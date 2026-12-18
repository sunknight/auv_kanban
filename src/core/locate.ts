import { readdirSync, readFileSync, existsSync } from 'fs';
import type { Dirent } from 'fs';
import { join } from 'path';
import { tasksDir } from './paths.js';
import { readBoardConfig } from './board-yml.js';
import { parseDirName } from './task-id.js';
import type { ParsedDir } from './task-id.js';
import { parseMainMd } from './main-md.js';
import type { BoardConfig } from './types.js';

export interface LocatedTask {
  id: string;
  name: string;
  dirName: string;
  column: string;
  /** 实体目录绝对路径（.kanban/tasks/<dir>），永不漂移 */
  path: string;
}

/**
 * 按 ID 定位任务：在 tasks/ 里找目录名 ID 段匹配的实体，从 order 反查归属。
 * 只读该任务自己的 main.md——定位单个任务的成本不随任务总数增长。
 * 传入已读出的 config 时不再读 board.yml。
 */
export function locateById(
  projectRoot: string,
  id: string,
  config: BoardConfig = readBoardConfig(projectRoot),
): LocatedTask | null {
  const entity = listEntityDirs(projectRoot).find(e => e.parsed.id === id);
  return entity ? toLocated(projectRoot, entity, columnIndexOf(config)) : null;
}

/**
 * 列出所有任务。真相源 = .kanban/tasks/ 实体 + board.yml.order 归属。
 * 不扫描栏目录、不信任栏软链。孤儿（实体存在但不在任何 order）临时归 backlog，
 * 但**不写回 order**（locate 保持纯读，持久自愈由 rebuildAllSymlinks 负责）。
 * 传入已读出的 config 时不再读 board.yml。
 */
export function locateAll(
  projectRoot: string,
  config: BoardConfig = readBoardConfig(projectRoot),
): LocatedTask[] {
  const columnOf = columnIndexOf(config);
  return listEntityDirs(projectRoot).map(e => toLocated(projectRoot, e, columnOf));
}

/** tasks/ 下的任务实体：一次 readdir 连类型一起取，不逐项 stat；目录名不符合 <ID>-<名称> 的条目跳过 */
function listEntityDirs(projectRoot: string): { dirName: string; parsed: ParsedDir }[] {
  const tdir = tasksDir(projectRoot);
  let entries: Dirent[];
  try { entries = readdirSync(tdir, { withFileTypes: true }); } catch { return []; }
  const out: { dirName: string; parsed: ParsedDir }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const parsed = parseDirName(entry.name);
    if (parsed) out.push({ dirName: entry.name, parsed });
  }
  return out;
}

/** 反查 order 得到 id → 栏；不在任何 order 的孤儿归第一栏（兜底） */
function columnIndexOf(config: BoardConfig): (id: string) => string {
  const idToCol: Record<string, string> = {};
  for (const col of config.columns) {
    for (const id of config.order[col.name] ?? []) {
      idToCol[id] = col.name;
    }
  }
  const backlog = config.columns[0]?.name;
  return id => idToCol[id] ?? backlog ?? 'backlog';
}

function toLocated(projectRoot: string, entity: { dirName: string; parsed: ParsedDir }, columnOf: (id: string) => string): LocatedTask {
  const full = join(tasksDir(projectRoot), entity.dirName);
  return {
    id: entity.parsed.id,
    name: readH1(join(full, 'main.md')) ?? entity.parsed.name,
    dirName: entity.dirName,
    column: columnOf(entity.parsed.id),
    path: full,
  };
}

/** 读 main.md 的 H1 作为显示名；失败返回 null */
function readH1(mainPath: string): string | null {
  if (!existsSync(mainPath)) return null;
  try {
    const parsed = parseMainMd(readFileSync(mainPath, 'utf8'));
    return parsed.title || null;
  } catch {
    return null;
  }
}
