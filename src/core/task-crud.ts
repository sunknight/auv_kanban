import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import type { Task, TaskMeta, TodoItem } from './types.js';
import { taskEntityPath } from './paths.js';
import { readBoardConfig, writeBoardConfig } from './board-yml.js';
import { allocateId, buildDirName, sanitizeName } from './task-id.js';
import { locateById, locateAll } from './locate.js';
import type { LocatedTask } from './locate.js';
import { parseMainMd, serializeMainMd } from './main-md.js';
import { parseTodoMd } from './todo-md.js';
import { computeProgress } from './progress.js';
import { syncSymlinks, removeSymlinksForTask } from './sync.js';

const MAIN_TEMPLATE = (name: string) => `# ${name}

## 描述


## 提示词


## 子任务
`;

export async function createTask(projectRoot: string, name: string, column = 'backlog'): Promise<Task> {
  let config = readBoardConfig(projectRoot);
  const { id, config: newConfig } = allocateId(config);
  config = newConfig;

  const dirName = buildDirName(id, sanitizeName(name));
  const taskPath = taskEntityPath(projectRoot, dirName); // .kanban/tasks/<dir>
  mkdirSync(taskPath, { recursive: true });
  writeFileSync(join(taskPath, 'main.md'), MAIN_TEMPLATE(name), 'utf8');

  // 更新 order：新任务默认放该栏末尾；记录 created 元数据
  config.order[column] = [...(config.order[column] ?? []), id];
  config.tasks = { ...(config.tasks ?? {}), [id]: { created: new Date().toISOString() } };
  writeBoardConfig(projectRoot, config);

  // 栏目录建软链
  syncSymlinks(projectRoot, id, config);

  return getTask(projectRoot, id)!;
}

export function getTask(projectRoot: string, id: string): Task | null {
  const config = readBoardConfig(projectRoot);
  const loc = locateById(projectRoot, id, config);
  if (!loc) return null;
  return buildTask(loc, config.tasks?.[id]);
}

/**
 * 由已定位的任务实体组装 Task：读它的 main.md（含 mtime）与 todo.md，拼上元数据。
 * 不定位、不读 board.yml——listTasks 会逐任务调用，这两件事若放在这里就是 O(N²) 次读盘。
 */
function buildTask(loc: LocatedTask, meta: TaskMeta | undefined): Task {
  const mainPath = join(loc.path, 'main.md');
  let main = null;
  let mtime: number | undefined;
  if (existsSync(mainPath)) {
    try {
      main = parseMainMd(readFileSync(mainPath, 'utf8'));
    } catch { main = null; }
    try {
      mtime = statSync(mainPath).mtimeMs;
    } catch { mtime = undefined; }
  }
  const todoPath = join(loc.path, 'todo.md');
  let todos: TodoItem[] = [];
  if (existsSync(todoPath)) {
    try { todos = parseTodoMd(readFileSync(todoPath, 'utf8')); } catch { todos = []; }
  }
  return {
    ...loc,
    main,
    progress: main ? computeProgress(main) : [0, 0],
    mtime,
    todos,
    ...(meta?.due ? { due: meta.due } : {}),
    ...(meta?.people?.length ? { people: meta.people } : {}),
    ...(meta?.type ? { type: meta.type } : {}),
  };
}

/**
 * 更新任务元数据（到期/相关人/类型，board.yml tasks 映射）。
 * 字段语义：undefined = 不动原值；'' / [] = 清除；有值 = 覆盖。
 */
export async function updateTaskMeta(
  projectRoot: string,
  id: string,
  meta: { due?: string; people?: string[]; type?: string },
): Promise<Task> {
  const loc = locateById(projectRoot, id);
  if (!loc) throw new Error(`任务 ${id} 不存在`);
  const config = readBoardConfig(projectRoot);
  const cur: TaskMeta = config.tasks?.[id] ?? { created: new Date().toISOString() };
  const next: TaskMeta = { ...cur };
  if (meta.due !== undefined) {
    if (meta.due.trim() === '') delete next.due;
    else next.due = meta.due.trim();
  }
  if (meta.people !== undefined) {
    const people = [...new Set(meta.people.map(x => x.trim()).filter(x => x !== ''))];
    if (people.length === 0) delete next.people;
    else next.people = people;
  }
  if (meta.type !== undefined) {
    if (meta.type.trim() === '') delete next.type;
    else next.type = meta.type.trim();
  }
  config.tasks = { ...(config.tasks ?? {}), [id]: next };
  writeBoardConfig(projectRoot, config);
  return getTask(projectRoot, id)!;
}

/** 汇总全项目已录入的相关人（去重、按首次出现排序），作为 Web 录入候选列表 */
export function collectPeople(projectRoot: string): string[] {
  const config = readBoardConfig(projectRoot);
  const out: string[] = [];
  for (const meta of Object.values(config.tasks ?? {})) {
    for (const p of meta.people ?? []) {
      if (!out.includes(p)) out.push(p);
    }
  }
  return out;
}

export function listTasks(projectRoot: string): Task[] {
  // board.yml 只读一次、只解析一次：定位排序与元数据共用这份 config。
  // 每个任务直接由定位结果组装，不再各自 getTask（那会为每个任务重新扫一遍全部任务）。
  const config = readBoardConfig(projectRoot);
  // 同 ID 多目录（异常数据，zh_code_v2 实测存在）时每个 id 只列 readdir 靠前的那条，
  // 与 getTask / locateById 定位到的是同一个——卡片 id 才与详情一一对应。
  // 旧实现给每个目录都返回靠前那条任务，同一任务出两张卡（key 还重复）。
  const seen = new Set<string>();
  const all = locateAll(projectRoot, config).filter(loc => {
    if (seen.has(loc.id)) return false;
    seen.add(loc.id);
    return true;
  });
  // 按 board.yml 的 order 排序：order 里靠前的在前，未列出的按 dirName 字母序补末尾
  return all.sort((a, b) => {
    const oa = config.order[a.column]?.indexOf(a.id) ?? -1;
    const ob = config.order[b.column]?.indexOf(b.id) ?? -1;
    if (oa !== -1 && ob !== -1) return oa - ob;
    if (oa !== -1) return -1;
    if (ob !== -1) return 1;
    return a.dirName.localeCompare(b.dirName);
  }).map(loc => buildTask(loc, config.tasks?.[loc.id]));
}

export async function deleteTask(projectRoot: string, id: string): Promise<void> {
  const loc = locateById(projectRoot, id);
  if (!loc) throw new Error(`任务 ${id} 不存在`);
  const config = readBoardConfig(projectRoot);

  // 删 tasks/ 实体 + 所有栏软链
  rmSync(taskEntityPath(projectRoot, loc.dirName), { recursive: true, force: true });
  removeSymlinksForTask(projectRoot, id, config);

  // 从 order/tasks 移除（next-id 不变，ID 不回收）
  if (config.order[loc.column]) {
    config.order[loc.column] = config.order[loc.column].filter(x => x !== id);
  }
  if (config.tasks) {
    delete config.tasks[id];
  }
  writeBoardConfig(projectRoot, config);
}

/**
 * 整体更新任务内容（标题/描述/提示词/子任务）。
 * 标题与目录名解耦：只重写 main.md 的 H1，**不重命名目录**。
 * 采用"读最新 → 序列化 → 写回"策略。
 */
export async function updateTaskContent(
  projectRoot: string,
  id: string,
  input: { title: string; description: string; prompt: string; subtasks: { no?: string; tag?: string; text: string; done: boolean }[] },
): Promise<Task> {
  const loc = locateById(projectRoot, id);
  if (!loc) throw new Error(`任务 ${id} 不存在`);

  // 写 main.md（serializeMainMd 整体重写，含新 H1）。实体目录永不改名。
  const mainPath = join(loc.path, 'main.md');
  writeFileSync(mainPath, serializeMainMd(input), 'utf8');

  return getTask(projectRoot, id)!;
}
