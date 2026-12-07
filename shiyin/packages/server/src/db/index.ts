/**
 * 数据库访问：和标注平台共用同一个 SQLite 文件（平台的 data/chunke.db），用 Node 自带的 node:sqlite，不需要额外依赖。
 * 拾音的表一律加 sy_ 前缀，和平台的表互不干扰；采集结果通过 labelBridge 写进平台的项目/任务表，标注平台直接可见。
 *
 * 约定（SQL 按 SQLite 写）：
 * - 参数用 $1、$2…（这里换成 SQLite 的 ?1、?2）；数组参数自动转成 JSON 文本，SQL 里用 json_each($n) 展开；
 * - 时间统一存 ISO 8601 UTC 文本（2026-12-05T06:00:00.000Z），可以直接按字符串比较大小；SQL 里用 now()、ts_add(时间, 秒)；
 * - 布尔列存 0/1，JSON 列存文本；查询结果按列名还原成 true/false 和对象（见 BOOL_COLUMNS、BOOL_EXPRS、JSON_KEYS）。
 * - 平台的 Python 进程也在写这个文件：开 WAL，写事务用 BEGIN IMMEDIATE，遇锁等待 busy_timeout。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { migrate } from './migrations';

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Db extends Queryable {
  kind: 'sqlite';
  /** 数据库文件；内存库为 :memory: */
  file: string;
  /** 事务：fn 抛错则回滚 */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface OpenDbOptions {
  /** SQLite 文件路径；不传则在内存里（测试用） */
  file?: string;
}

/** 表里存 0/1 的布尔列（按来源列判断，别名随意；同名的 count(*) 等计算列不受影响） */
const BOOL_COLUMNS = new Set([
  'active', 'must_change_password', 'is_trial', 'forced', 'published', 'long_term_local', 'parents_local', 'preschool_dialect', 'other_dialects', 'literate',
  'can_review',
]);
/** 查询里算出来的布尔表达式（没有来源列），按别名还原 */
const BOOL_EXPRS = new Set(['overdue', 'urgent', 'mine', 'exported']);
/** 这些列存的是 JSON 文本，取出来解析成对象 */
const JSON_KEYS = new Set([
  'template', 'client_analysis', 'server_analysis', 'clientAnalysis', 'serverAnalysis', 'device', 'options', 'report',
  'detail', 'issues', 'region_ids', 'regionIds',
  'review_tags', 'reviewTags', 'counties',
]);

/** 当前时间，和 strftime('%Y-%m-%dT%H:%M:%fZ','now') 同一格式 */
export const nowIso = () => new Date().toISOString();

/** 标注平台表里的时间格式：本地时间 YYYY-MM-DD HH:MM:SS（同 app/db.py now()） */
export function platformNow(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** SQLite 扩展错误码：主键冲突、唯一约束冲突 */
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

/**
 * 是否为唯一约束冲突（相当于 PG 的 23505）。node:sqlite 抛的错误 code 统一是 ERR_SQLITE_ERROR，
 * 具体原因在 errcode（扩展错误码）里；保险起见再看一下 message。
 */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { errcode?: unknown; message?: unknown } | null;
  if (!e || typeof e !== 'object') return false;
  if (e.errcode === SQLITE_CONSTRAINT_PRIMARYKEY || e.errcode === SQLITE_CONSTRAINT_UNIQUE) return true;
  return typeof e.message === 'string' && e.message.includes('UNIQUE constraint failed');
}

function toParam(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'bigint') return v;
  if (v instanceof Uint8Array) return v;
  return JSON.stringify(v);
}

type Col = { name: string; column: string | null; table: string | null };
type Kind = 'bool' | 'json' | null;
function kinds(cols: Col[]): Map<string, Kind> {
  const m = new Map<string, Kind>();
  for (const c of cols) {
    const bool = c.table ? c.column !== null && BOOL_COLUMNS.has(c.column) : BOOL_EXPRS.has(c.name);
    const json = JSON_KEYS.has(c.name) || (c.column !== null && JSON_KEYS.has(c.column));
    m.set(c.name, bool ? 'bool' : json ? 'json' : null);
  }
  return m;
}

function fromRow(r: Record<string, unknown>, k: Map<string, Kind>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(r)) {
    const kind = k.get(key);
    if (kind === 'bool' && (v === 0 || v === 1)) out[key] = v === 1;
    else if (kind === 'json' && typeof v === 'string') {
      try {
        out[key] = JSON.parse(v);
      } catch {
        out[key] = v;
      }
    } else out[key] = v;
  }
  return out;
}

export async function openDb(opts: OpenDbOptions = {}): Promise<Db> {
  const file = opts.file ?? ':memory:';
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const sqlite = new DatabaseSync(file);
  sqlite.exec('PRAGMA busy_timeout = 15000');
  if (file !== ':memory:') sqlite.exec('PRAGMA journal_mode = WAL');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.function('now', { deterministic: false }, () => nowIso());
  // ts_add(时间, 秒)：时间为空返回空
  sqlite.function('ts_add', { deterministic: true }, (ts: unknown, secs: unknown) =>
    ts == null ? null : new Date(new Date(String(ts)).getTime() + Number(secs) * 1000).toISOString());

  const cache = new Map<string, { stmt: StatementSync; kinds: Map<string, Kind> | null }>();
  function run<T>(sql: string, params: unknown[] = []): QueryResult<T> {
    const text = sql.replace(/\$(\d+)/g, '?$1');
    let c = cache.get(text);
    if (!c) {
      const stmt = sqlite.prepare(text);
      const cols = stmt.columns() as Col[];
      c = { stmt, kinds: cols.length ? kinds(cols) : null };
      cache.set(text, c);
    }
    const { stmt, kinds: k } = c;
    const args = params.map(toParam) as never[];
    if (k) {
      const rows = (stmt.all(...args) as Record<string, unknown>[]).map((r) => fromRow(r, k)) as T[];
      return { rows, rowCount: rows.length };
    }
    const r = stmt.run(...args);
    return { rows: [], rowCount: Number(r.changes) };
  }

  // 只有一个连接：事务进行中，其他请求的语句要排队，不能混进别人的事务；事务内部（同一个异步调用链）直接执行
  const inTx = new AsyncLocalStorage<boolean>();
  let lock: Promise<unknown> = Promise.resolve();
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = lock.then(fn);
    lock = next.catch(() => {});
    return next;
  }
  const inner: Queryable = { query: async (sql, params) => run(sql, params) };

  const db: Db = {
    kind: 'sqlite',
    file,
    query: (sql, params) => (inTx.getStore() ? inner.query(sql, params) : exclusive(async () => run(sql, params))),
    tx<T>(fn: (q: Queryable) => Promise<T>) {
      if (inTx.getStore()) return fn(inner); // 嵌套调用并入外层事务
      return exclusive(() =>
        inTx.run(true, async () => {
          sqlite.exec('BEGIN IMMEDIATE');
          try {
            const out = await fn(inner);
            sqlite.exec('COMMIT');
            return out;
          } catch (err) {
            sqlite.exec('ROLLBACK');
            throw err;
          }
        }),
      );
    },
    async close() {
      await lock;
      sqlite.close();
    },
  };
  await migrate(db);
  return db;
}
