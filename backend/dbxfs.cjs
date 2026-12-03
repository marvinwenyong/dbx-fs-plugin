#!/usr/bin/env node
/**
 * dbxfs — DBX 文件系统插件 Sidecar
 * ---------------------------------------------------------------------------
 * 实现 DBX Sidecar Protocol v1（JSON-RPC 2.0 / stdio-jsonl），
 * 为 DBX 内置 AI 助手提供「授权目录内的文件读写工具」。
 *
 * 协议方法：
 *   plugin/initialize                握手，返回协议版本 + 插件身份
 *   connection/test|connect|disconnect  连接生命周期（幂等）
 *   mcp/tools                        返回 MCP 工具 schema（DBX 传入 connectionId）
 *   mcp/call                         执行工具，返回 MCP CallToolResult
 *
 * 权限模型（"赋予权限"的唯一入口 = DBX 连接配置，不读任何环境变量）：
 *   root_path       授权根目录，多个用 ; 分隔（Windows）/ : 分隔（POSIX）
 *   fs_mode         read_only | safe_write | full_access
 *   max_read_bytes  单次读取上限
 *   max_write_bytes 单次写入上限
 *
 * 硬编码安全约束（不可通过配置绕过）：
 *   - 路径必须落在授权根之内（realpath 解析后校验，防符号链接逃逸）
 *   - 拒绝 .. 穿越、拒绝绝对路径跳出授权范围
 *   - 敏感文件（密钥/证书/凭据/dbx.db）一律拒绝，读也不允许
 *   - stdout 只输出协议消息，日志全部走 stderr / 审计文件
 *   - 请求 ID 支持并发关联，stdout 写入串行化
 * ---------------------------------------------------------------------------
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

/* ------------------------------ 常量 ------------------------------ */

const PLUGIN_ID = "com.mawen.dbxfs";
const PLUGIN_VERSION = "0.1.4";
const SIDECAR_PROTOCOL_VERSION = 1;

/**
 * 后端能力声明。必须是**字符串数组**（DBX 反序列化 initialize 结果时
 * 要求 Vec<String>，返回对象会在安装时报
 * "initialize result has invalid 'capabilities': expected an array of strings"）。
 * 取值参考官方 Rust SDK（PluginMetadata::with_capability）与官方模板：
 * "connections" 表示实现了 connection/test|connect|disconnect 生命周期。
 * DBX 是否调用 mcp/tools 由 manifest 的 mcp contribution 决定，不依赖此处声明。
 */
const PLUGIN_CAPABILITIES = ["connections"];

const VALID_MODES = ["read_only", "safe_write", "full_access"];
const DEFAULT_MODE = "read_only";
const DEFAULT_MAX_READ = 512 * 1024;
const DEFAULT_MAX_WRITE = 1024 * 1024;
const MAX_ALLOWED_READ = 16 * 1024 * 1024;
const MAX_ALLOWED_WRITE = 16 * 1024 * 1024;

const MAX_LIST = 500;
const MAX_SEARCH_HITS = 200;
const DEFAULT_READ_LINES = 2000;

/**
 * 敏感文件判定：按 basename 的前缀/后缀匹配，而不是枚举个别文件名。
 *
 * v0.1.3 的教训：DENY_FILE 只枚举了 id_rsa / id_ed25519，漏掉 id_ecdsa、id_dsa；
 * .env(\.|$) 又不覆盖 .env-prod / .env_prod。审查实测这些文件能被 read_file /
 * search 原样返回、write_file 覆写。改为按模式匹配后，任何 id_* 私钥变体、
 * .env* 变体都会被拦，不再逐个补名字。
 *
 * 所有路径（read_file / search / write_file / edit_file）必须共用这一判定，
 * 不允许各自实现一套——两条路径规则不一致正是这个缺陷反复出现的根因。
 */
const DENY_SUFFIX = [
  ".pem", ".key", ".pfx", ".p12", ".jks", ".keystore", ".dpapi",
  ".ppk", ".gpg", ".asc", ".db-wal", ".db-shm",
];
const DENY_PREFIX = [
  "id_",          // id_rsa / id_ed25519 / id_ecdsa / id_dsa / id_* 任何变体
  ".env",         // .env / .env-prod / .env_prod / .env.local
  ".netrc",       // 凭据文件
  "credentials",  // credentials.json / credentials-*.txt
  "dbx.db",       // dbx 自身数据库
];
const DENY_SUBSTR = ["credential", "secret", "passwd", "password", "private_key"];

function isDeniedName(name) {
  const s = String(name || "").toLowerCase();
  if (!s) return false;
  if (DENY_SUFFIX.some(x => s.endsWith(x))) return true;
  if (DENY_PREFIX.some(x => s.startsWith(x))) return true;
  if (DENY_SUBSTR.some(x => s.includes(x))) return true;
  return false;
}

/**
 * Windows NTFS 备用数据流（ADS）检测：`.env::$DATA`、`.env:stream` 这类写法
 * 能绕过后缀型黑名单——路径不以 .env 结尾，但 readFileSync 读的是 .env 的内容。
 * 盘符后的路径段只要出现冒号，就是 ADS 语法；POSIX 下没有这个概念。
 */
function hasAds(p) {
  if (process.platform !== "win32") return false;
  return String(p).replace(/^[A-Za-z]:/, "").includes(":");
}
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "dist", "out", ".next",
  "__pycache__", ".venv", ".dbx-dev", "AppData", "$RECYCLE.BIN", "System Volume Information",
]);

/* ------------------------------ 会话管理 ------------------------------ */

/** connectionId -> 该连接的授权配置 */
const sessions = new Map();

class FsError extends Error {
  constructor(msg) { super(msg); this.name = "FsError"; }
}

function log(line) {
  process.stderr.write(`[dbxfs] ${line}\n`);
}

/** DBX 为每个插件保留的持久化目录；宿主不预创建，首次写入前自行创建 */
function dataDir() {
  const d = process.env.DBX_PLUGIN_DATA_DIR;
  if (!d) return "";
  try { fs.mkdirSync(d, { recursive: true }); return d; } catch { return ""; }
}

function auditFile() {
  const d = dataDir();
  return d ? path.join(d, "audit.jsonl") : "";
}

function audit(tool, target, ok, detail, mode) {
  const rec = { t: new Date().toISOString(), tool, target: target ?? null, ok, detail: detail ?? null, mode: mode ?? null };
  log(JSON.stringify(rec));
  const f = auditFile();
  if (!f) return;
  try { fs.appendFileSync(f, JSON.stringify(rec) + "\n"); } catch { /* 审计失败不影响主流程 */ }
}

/* ------------------------------ 配置解析 ------------------------------ */

function splitRoots(raw) {
  if (Array.isArray(raw)) return raw.filter(s => typeof s === "string");
  if (typeof raw !== "string") return [];
  const sep = process.platform === "win32" ? ";" : ":";
  return raw.split(sep).map(s => s.trim()).filter(Boolean);
}

/**
 * 授权配置可能出现的键名。DBX 侧存储用 snake_case（external_config），
 * 传输层可能用 camelCase，也可能平铺——穷举比猜准。
 */
const ROOT_KEYS = ["root_path", "rootPath", "roots", "root_paths", "rootPaths", "authorized_roots", "authorizedRoots", "allowed_roots", "allowedRoots", "directories"];
const MODE_KEYS = ["fs_mode", "fsMode", "mode", "access_mode", "accessMode"];
const MAX_READ_KEYS = ["max_read_bytes", "maxReadBytes", "max_read", "read_limit_bytes"];
const MAX_WRITE_KEYS = ["max_write_bytes", "maxWriteBytes", "max_write", "write_limit_bytes"];
const ID_KEYS = ["id", "connectionId", "connection_id"];
const NAME_KEYS = ["name", "connection_name", "connectionName", "display_name", "displayName"];

/** 递归搜索时要跳过的子树：工具参数不是连接配置 */
const SEARCH_SKIP = new Set(["arguments", "args", "params", "tool", "method"]);

/**
 * 在对象树里广度优先查找键，越浅层越优先。
 * 用于把 DBX 的连接配置从任意嵌套层级里挖出来（external_config /
 * externalConfig / config / 平铺都不例外），同时避开工具参数子树，
 * 防止调用方通过 arguments 注入伪造的授权配置。
 */
function deepFind(root, keys, maxDepth = 8) {
  if (!root || typeof root !== "object") return undefined;
  const queue = [[root, 0]];
  while (queue.length) {
    const [cur, depth] = queue.shift();
    if (depth > maxDepth) continue;
    if (Array.isArray(cur)) {
      for (const v of cur) if (v && typeof v === "object") queue.push([v, depth + 1]);
      continue;
    }
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(cur, k)) {
        const v = cur[k];
        if (v !== undefined && v !== null && v !== "") return v;
      }
    }
    for (const k of Object.keys(cur)) {
      if (SEARCH_SKIP.has(k)) continue;
      const v = cur[k];
      if (v && typeof v === "object") queue.push([v, depth + 1]);
    }
  }
  return undefined;
}

/** 脱敏：Secret / 凭据类字段不写入审计 */
const REDACT_KEYS = /secret|password|passwd|token|credential|api_?key|private|auth/i;
function redact(value, depth = 0) {
  if (depth > 6) return "[deep]";
  if (Array.isArray(value)) return value.slice(0, 20).map(v => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = REDACT_KEYS.test(k) ? "***" : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "string" && value.length > 400) return value.slice(0, 400) + `…(${value.length} chars)`;
  return value;
}

/**
 * 从载荷中提取授权配置。
 *
 * DBX 侧权威载荷（读 crates/dbx-plugin-runtime/src/plugins/host.rs 的
 * plugin_connection_params 确认）：
 *   connection/test | connection/connect →
 *     { provider:{id,databaseType}, connection:<ConnectionConfig>,
 *       runtime:{host,port}, operationId }
 *   mcp/call →
 *     { tool, arguments, lifecycle:<上面同一份载荷> }
 * ConnectionConfig.external_config 按 Rust 字段名原样序列化（snake_case，
 * 无 camelCase rename），授权配置就在 connection.external_config 里。
 *
 * 搜索范围优先 lifecycle（mcp/call 的连接载荷），其次整个 params；
 * 键名递归匹配，兼容 external_config / externalConfig / config / 平铺等形态。
 */
function resolveConfig(params) {
  const p = params || {};
  const life = p.lifecycle && typeof p.lifecycle === "object" ? p.lifecycle : null;
  const scope = life || p;
  const conn = scope.connection && typeof scope.connection === "object" ? scope.connection : null;

  const rootsRaw = deepFind(scope, ROOT_KEYS);
  // 根路径必须先 realpath 再比对：若授权根本身是个符号链接（D:\link -> E:\real），
  // 不解析的话每个真实文件解析出来都在 E:\real 下，与 D:\link 比对必然不匹配，
  // 会导致整个授权目录被全量误拒。去重避免同一目录多条。
  const roots = [...new Set(splitRoots(rootsRaw).map(r => realpathSecure(path.resolve(r))))];

  const modeRaw = String(deepFind(scope, MODE_KEYS) ?? DEFAULT_MODE).toLowerCase();
  if (!VALID_MODES.includes(modeRaw)) {
    throw new FsError(`fs_mode 非法: ${modeRaw}，可选 ${VALID_MODES.join(" / ")}`);
  }

  const maxRead = clampInt(deepFind(scope, MAX_READ_KEYS) ?? DEFAULT_MAX_READ, 1024, MAX_ALLOWED_READ, DEFAULT_MAX_READ);
  const maxWrite = clampInt(deepFind(scope, MAX_WRITE_KEYS) ?? DEFAULT_MAX_WRITE, 1024, MAX_ALLOWED_WRITE, DEFAULT_MAX_WRITE);

  // id/name 必须优先取 connection 子树：provider.id 与 connection.id 键名相同，
  // 整树 BFS 会先命中 provider.id，导致同一插件的多个连接共用一个 session key。
  const connectionId = String(
    (conn ? deepFind(conn, ID_KEYS) : undefined) ??
    deepFind(scope, ["connectionId", "connection_id"]) ?? ""
  );
  const name = String(
    (conn ? deepFind(conn, NAME_KEYS) : undefined) ??
    deepFind(scope, NAME_KEYS) ?? ""
  );

  return { connectionId, name, roots, mode: modeRaw, maxRead, maxWrite };
}

function clampInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

/**
 * 取得某个连接生效的配置。
 * 优先级：连接载荷 > connect 时缓存 > 未授权占位。
 * 注意：载荷永远优先于缓存，避免连接配置改窄后仍沿用旧的宽权限。
 */
function sessionFor(params) {
  const cfg = resolveConfig(params);
  if (cfg.roots.length > 0) return cfg;
  const id = cfg.connectionId;
  if (id && sessions.has(id)) {
    const c = sessions.get(id);
    return { ...cfg, name: cfg.name || c.name, roots: c.roots, mode: c.mode, maxRead: c.maxRead, maxWrite: c.maxWrite };
  }
  return cfg;
}

/* ------------------------------ 路径与权限 ------------------------------ */

function abs(p) {
  if (typeof p !== "string" || !p.trim()) throw new FsError("path 不能为空");
  return path.resolve(p.trim());
}

/** realpath 解析（防符号链接逃逸）；不存在则解析最深的存在的父目录 */
function realpathSecure(p) {
  let cur = p;
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...tail.reverse()); }
    catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function norm(p) { return process.platform === "win32" ? p.toLowerCase() : p; }

function inRoots(realPath, roots) {
  const target = norm(realPath);
  return roots.some(root => {
    const rel = path.relative(norm(root), target);
    return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
  });
}

/** 权限总闸：任何文件操作前必须调用 */
function guard(cfg, p, need) {
  if (!cfg.roots || cfg.roots.length === 0) {
    throw new FsError("未授权：该连接没有配置 root_path，本插件未获得任何目录权限。请在连接配置中填写授权根目录。");
  }
  const rp = abs(p);
  // ADS 必须在 realpath 之前拦：realpathSync 对 `.env::$DATA` 的解析行为不可依赖
  if (hasAds(rp)) {
    throw new FsError("拒绝访问：路径包含 NTFS 备用数据流语法（冒号），可能用于绕过文件类型检查");
  }
  const real = realpathSecure(rp);
  if (!inRoots(real, cfg.roots)) {
    throw new FsError(`拒绝访问：${rp} 不在授权目录内（授权根：${cfg.roots.join(", ")}）`);
  }
  const base = path.basename(real);
  // 统一判定：realpath 结果与原始输入的 basename 都要查，防止"改名链接"绕过
  if (isDeniedName(base) || isDeniedName(path.basename(rp))) {
    throw new FsError(`拒绝访问：${base} 是敏感文件（密钥/证书/凭据），禁止读取和写入`);
  }
  if (need === "write" && cfg.mode === "read_only") {
    throw new FsError("权限不足：当前连接模式为 read_only，未赋予写权限。请在连接配置中把 fs_mode 改为 safe_write。");
  }
  if (need === "delete" && cfg.mode !== "full_access") {
    throw new FsError(`权限不足：删除/移动需要 full_access 模式，当前连接为 ${cfg.mode}。`);
  }
  if (need === "write") {
    // realpathSecure 对不存在的目标会回退到最近存在的父目录；如果最后一段本身是
    // 悬空符号链接，realpath 看起来仍在根内，但 writeFileSync 会跟随链接写到根外。
    // v0.1.4：写入目标一律不允许是符号链接（包括悬空链接）。
    let lst;
    try { lst = fs.lstatSync(rp); }
    catch (e) { if (e.code !== "ENOENT") throw new FsError(`无法检查写入目标: ${e.message}`); }
    if (lst && lst.isSymbolicLink()) {
      throw new FsError(`拒绝写入：${rp} 是符号链接，禁止通过链接写入（包括悬空链接）`);
    }
  }
  return real;
}

/**
 * write_file 专用目标解析：在 guard() 的边界/黑名单检查之上，再处理
 * 「父目录解析」和「最后一段符号链接」两个写入特有的逃逸点。
 *
 * v0.1.4 审核实测：根内 innocent-link.txt -> 根外不存在的文件，
 * safe_write 下 write_file 成功并把 PWNED 写到根外。根因是 realpathSecure()
 * 对不存在目标回退到最近存在的父目录，而 writeFileSync() 会跟随最后一段链接。
 */
function resolveWriteTarget(cfg, p, createParents) {
  const rp = abs(p);
  const declaredParent = path.dirname(rp);
  if (!fs.existsSync(declaredParent)) {
    if (createParents === false) throw new FsError(`父目录不存在: ${declaredParent}`);
    // 创建目录前先确认「最近存在的祖先」在授权根内，避免沿符号链接在根外建目录
    const ancestor = realpathSecure(declaredParent);
    if (!inRoots(ancestor, cfg.roots)) {
      throw new FsError(`拒绝创建目录：${declaredParent} 不在授权目录内（授权根：${cfg.roots.join(", ")}）`);
    }
    fs.mkdirSync(declaredParent, { recursive: true });
  }
  let parentReal;
  try { parentReal = fs.realpathSync(declaredParent); }
  catch (e) { throw new FsError(`无法解析父目录: ${e.message}`); }
  if (!inRoots(parentReal, cfg.roots)) {
    throw new FsError(`拒绝写入：父目录 ${declaredParent} 解析后不在授权目录内`);
  }
  const finalPath = path.join(parentReal, path.basename(rp));
  if (!inRoots(finalPath, cfg.roots)) {
    throw new FsError(`拒绝写入：${finalPath} 不在授权目录内`);
  }
  let st = null;
  try { st = fs.lstatSync(finalPath); }
  catch (e) { if (e.code !== "ENOENT") throw new FsError(`无法检查写入目标: ${e.message}`); }
  if (st && st.isSymbolicLink()) {
    throw new FsError(`拒绝写入：${finalPath} 是符号链接，禁止通过链接写入（包括悬空链接）`);
  }
  if (st && !st.isFile()) throw new FsError(`${finalPath} 已存在且不是文件`);
  return { path: finalPath, existed: !!st };
}

/**
 * 用 O_NOFOLLOW 打开文件写入，避免 lstat 与 open 之间被替换成符号链接。
 * Windows 的 Node 未提供 O_NOFOLLOW，此时以 lstat 检查为准，并在 open 后二次确认。
 */
function writeAllNoFollow(target, content, append) {
  const buf = Buffer.from(content, "utf8");
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | noFollow |
    (append ? fs.constants.O_APPEND : fs.constants.O_TRUNC);
  let fd;
  try { fd = fs.openSync(target, flags, 0o600); }
  catch (e) { throw new FsError(`写入失败: ${e.message}`); }
  try {
    let after = null;
    try { after = fs.lstatSync(target); } catch { /* open 成功但随后被删，writeSync 会报错 */ }
    if (after && after.isSymbolicLink()) {
      throw new FsError(`拒绝写入：${target} 在写入前被替换成符号链接`);
    }
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
  } finally { fs.closeSync(fd); }
}

/**
 * search 专用检查：每个候选文件/目录在读取前必须过这里。
 *
 * 为什么不能直接用 guard()：
 *   1. guard 抛异常，而搜索遇到越界/敏感项应当静默跳过，不该让整个请求失败；
 *   2. 更关键的是 lstat —— v0.1.2 的 search 用 statSync + readFileSync，
 *      statSync 会跟随符号链接，于是授权目录内一个指向根外的链接会把目标内容读出来
 *      （官方审查实测复现：.env 的 API_KEY、server.pem 的 PRIVATE KEY、
 *      外链目标内容全部被返回）。lstat 只看链接自身，不解析目标，直接跳过。
 *
 * 返回确认过的 realpath；任何一项不满足返回 null（调用方跳过该条目）。
 */
function searchSafe(cfg, fullPath, wantDir) {
  if (hasAds(fullPath)) return null;
  let st;
  try { st = fs.lstatSync(fullPath); } catch { return null; }
  if (st.isSymbolicLink()) return null;                       // 不跟随符号链接
  if (wantDir ? !st.isDirectory() : !st.isFile()) return null;
  let real;
  try { real = fs.realpathSync(fullPath); } catch { return null; }
  if (!inRoots(real, cfg.roots)) return null;                 // 目录边界
  // 与 guard() 共用同一判定，防止两条路径规则不一致
  if (isDeniedName(path.basename(real)) || isDeniedName(path.basename(fullPath))) return null;
  if (!wantDir && st.size > cfg.maxRead) return null;
  return real;
}

/* ------------------------------ 工具定义 ------------------------------ */

const TOOLS = {
  list_dir: {
    access: "read",
    description: "列出授权目录下一级的内容。返回名称、类型、大小、修改时间。",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "目录绝对路径，必须在授权根目录内" } },
      required: ["path"],
    },
    async run(cfg, a) {
      const real = guard(cfg, a.path, "none");
      const st = fs.statSync(real);
      if (!st.isDirectory()) throw new FsError(`${real} 不是目录`);
      const entries = fs.readdirSync(real, { withFileTypes: true }).slice(0, MAX_LIST).map(d => {
        let size = null, mtime = null;
        try { const s = fs.statSync(path.join(real, d.name)); size = s.size; mtime = s.mtime.toISOString(); } catch {}
        return { name: d.name, type: d.isDirectory() ? "dir" : d.isSymbolicLink() ? "symlink" : "file", size, mtime };
      });
      return { path: real, count: entries.length, truncated: entries.length >= MAX_LIST, entries };
    },
  },

  stat: {
    access: "read",
    description: "获取文件或目录的元信息（大小、修改时间、创建时间、类型）。",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    async run(cfg, a) {
      const real = guard(cfg, a.path, "none");
      const s = fs.statSync(real);
      return {
        path: real, type: s.isDirectory() ? "dir" : "file",
        size: s.size, mtime: s.mtime.toISOString(), ctime: s.ctime.toISOString(),
      };
    },
  },

  read_file: {
    access: "read",
    description: "读取授权目录内的文本文件。默认最多返回 2000 行，超出需用 offset/limit 分段。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "number", description: "起始行，从 1 开始，默认 1" },
        limit: { type: "number", description: "读取行数，默认 2000" },
      },
      required: ["path"],
    },
    async run(cfg, a) {
      const real = guard(cfg, a.path, "none");
      const s = fs.statSync(real);
      if (!s.isFile()) throw new FsError(`${real} 不是文件`);
      if (s.size > cfg.maxRead) {
        throw new FsError(`文件 ${s.size} 字节超过单次读取上限 ${cfg.maxRead}，请用 offset/limit 分段或用 search 定位`);
      }
      const text = fs.readFileSync(real, "utf8");
      if (text.includes("\u0000")) throw new FsError("该文件看起来是二进制文件，拒绝以文本返回");
      const lines = text.split(/\r?\n/);
      // 末尾换行会产生一个空元素，不计入行数
      if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
      const start = Math.max(1, Number(a.offset) || 1);
      const limit = Number(a.limit) || DEFAULT_READ_LINES;
      const end = Math.min(lines.length, start - 1 + limit);
      return {
        path: real, total_lines: lines.length, returned: `${start}-${end}`,
        truncated: end < lines.length,
        content: lines.slice(start - 1, end).join("\n"),
      };
    },
  },

  search: {
    access: "read",
    description: "在授权目录内递归搜索：按文件名或文件内容匹配。跳过 node_modules/.git 等目录。",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "要搜索的子串或正则（/re/flags 形式）" },
        path: { type: "string", description: "搜索起点，默认为第一个授权根目录" },
        content: { type: "boolean", description: "true=搜文件内容，false(默认)=搜文件名" },
      },
      required: ["pattern"],
    },
    async run(cfg, a) {
      const start = guard(cfg, a.path || cfg.roots[0], "none");
      let re;
      const m = /^\/(.*)\/([a-z]*)$/.exec(a.pattern);
      try { re = m ? new RegExp(m[1], m[2]) : new RegExp(a.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")); }
      catch (e) { throw new FsError(`正则无效: ${e.message}`); }
      const hits = [];
      const stack = [start];
      while (stack.length && hits.length < MAX_SEARCH_HITS) {
        const cur = stack.pop();
        let entries;
        try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
        for (const d of entries) {
          if (hits.length >= MAX_SEARCH_HITS) break;
          const full = path.join(cur, d.name);
          if (d.isDirectory()) {
            if (SKIP_DIRS.has(d.name)) continue;
            // 目录本身也可能是符号链接/越过授权根：用 lstat 确认后再入栈
            const dirReal = searchSafe(cfg, full, true);
            if (dirReal) stack.push(dirReal);
            continue;
          }

          // 文件读取前必须过：lstat 跳符号链接 + realpath 边界 + 敏感文件黑名单
          const fileReal = searchSafe(cfg, full, false);
          if (!fileReal) continue;

          if (!a.content) {
            // 文件名模式同样要过黑名单：否则能定位到 .env/.pem 的路径，
            // 等于泄露「敏感文件存在」这一信息
            if (re.test(d.name)) hits.push({ type: "name", path: fileReal });
            continue;
          }

          try {
            // 注意：读到的是 searchSafe 校验过的 realpath，不是未校验的 full
            const text = fs.readFileSync(fileReal, "utf8");
            if (text.includes("\u0000")) continue;
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length && hits.length < MAX_SEARCH_HITS; i++) {
              if (re.test(lines[i])) hits.push({ type: "content", path: fileReal, line: i + 1, text: lines[i].slice(0, 300) });
            }
          } catch { /* 读失败跳过，不中断搜索 */ }
        }
      }
      return { pattern: a.pattern, searched_from: start, truncated: hits.length >= MAX_SEARCH_HITS, count: hits.length, hits };
    },
  },

  write_file: {
    access: "write",
    description: "写入授权目录内的文件（覆盖或追加）。需要连接模式为 safe_write 及以上。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        mode: { type: "string", enum: ["overwrite", "append"], description: "默认 overwrite" },
        create_parents: { type: "boolean", description: "父目录不存在时是否创建，默认 true" },
      },
      required: ["path", "content"],
    },
    async run(cfg, a) {
      guard(cfg, a.path, "write");
      if (typeof a.content !== "string") throw new FsError("content 必须是字符串");
      const bytes = Buffer.byteLength(a.content, "utf8");
      if (bytes > cfg.maxWrite) throw new FsError(`内容 ${bytes} 字节超过单次写入上限 ${cfg.maxWrite}`);
      const { path: target, existed } = resolveWriteTarget(cfg, a.path, a.create_parents);
      const append = a.mode === "append";
      writeAllNoFollow(target, a.content, append);
      return { path: target, bytes, mode: a.mode || "overwrite", overwritten: existed && !append, appended: append };
    },
  },

  edit_file: {
    access: "write",
    description: "对授权目录内文件做精确字符串替换（比整文件覆盖安全）。old_string 必须唯一，除非 replace_all=true。需要 safe_write 及以上模式。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean", description: "默认 false" },
      },
      required: ["path", "old_string", "new_string"],
    },
    async run(cfg, a) {
      const real = guard(cfg, a.path, "write");
      if (!a.old_string) throw new FsError("old_string 不能为空");
      const text = fs.readFileSync(real, "utf8");
      const count = text.split(a.old_string).length - 1;
      if (count === 0) throw new FsError("未找到 old_string，未做任何修改");
      if (count > 1 && !a.replace_all) {
        throw new FsError(`old_string 出现 ${count} 次，不唯一。请提供更多上下文或设 replace_all=true`);
      }
      const next = a.replace_all ? text.split(a.old_string).join(a.new_string) : text.replace(a.old_string, a.new_string);
      if (Buffer.byteLength(next, "utf8") > cfg.maxWrite) throw new FsError(`修改后超过单次写入上限 ${cfg.maxWrite}`);
      writeAllNoFollow(real, next, false);
      return {
        path: real, replacements: a.replace_all ? count : 1,
        bytes_before: Buffer.byteLength(text, "utf8"), bytes_after: Buffer.byteLength(next, "utf8"),
      };
    },
  },

  delete: {
    access: "full",
    description: "删除授权目录内的文件或目录。需要连接模式为 full_access。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        recursive: { type: "boolean", description: "删除目录及其全部内容，默认 false" },
      },
      required: ["path"],
    },
    async run(cfg, a) {
      const real = guard(cfg, a.path, "delete");
      // 授权根是用户授予的边界本身，不能成为删除目标：
      // full_access 下 recursive 删根会清空整个授权目录，且此后配置里的根已不存在。
      if (cfg.roots.some(r => norm(r) === norm(real))) {
        throw new FsError(`拒绝删除：${real} 是授权根目录本身，不允许删除`);
      }
      if (!fs.existsSync(real)) throw new FsError(`不存在: ${real}`);
      const st = fs.statSync(real);
      if (st.isDirectory()) {
        if (!a.recursive) { fs.rmdirSync(real); return { path: real, deleted: "empty-dir" }; }
        fs.rmSync(real, { recursive: true, force: true });
        return { path: real, deleted: "dir-recursive" };
      }
      fs.rmSync(real, { force: true });
      return { path: real, deleted: "file" };
    },
  },

  permission_status: {
    access: "read",
    description: "查询当前连接的授权状态：授权根目录、模式、可用的读写删能力。调用任何文件工具前可先看这个。",
    inputSchema: { type: "object", properties: {} },
    async run(cfg) {
      const granted = cfg.roots.length > 0;
      return {
        granted,
        roots: cfg.roots,
        mode: cfg.mode,
        capabilities: { read: true, write: cfg.mode !== "read_only", delete: cfg.mode === "full_access" },
        limits: { max_read_bytes: cfg.maxRead, max_write_bytes: cfg.maxWrite, max_search_hits: MAX_SEARCH_HITS },
        note: granted ? "已授权，操作仅限上述根目录之内" : "未授予任何目录，所有文件操作都会被拒绝",
      };
    },
  },
};

/* ------------------------------ JSON-RPC 传输 ------------------------------ */

/** stdout 写队列：保证多条协议消息不交叉写坏 */
let writeChain = Promise.resolve();
function send(obj) {
  writeChain = writeChain.then(() => new Promise(resolve => {
    process.stdout.write(JSON.stringify(obj) + "\n", () => resolve());
  }));
  return writeChain;
}

function reply(id, result) { return { jsonrpc: "2.0", id, result }; }
function fail(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

function textResult(text, isError) {
  return { content: [{ type: "text", text: typeof text === "string" ? text : JSON.stringify(text, null, 2) }], isError: !!isError };
}

/* ------------------------------ 方法实现 ------------------------------ */

function onInitialize(params) {
  const host = params && params.host ? params.host : {};
  const offered = Array.isArray(host.protocolVersions) ? host.protocolVersions : [1];
  if (!offered.includes(SIDECAR_PROTOCOL_VERSION)) {
    throw { code: -32602, message: `Sidecar 协议版本不匹配：宿主提供 ${JSON.stringify(offered)}，本端仅支持 ${SIDECAR_PROTOCOL_VERSION}` };
  }
  return {
    protocolVersion: SIDECAR_PROTOCOL_VERSION,
    capabilities: PLUGIN_CAPABILITIES,
    plugin: { id: PLUGIN_ID, version: PLUGIN_VERSION },
  };
}

function onConnectionTest(params) {
  const cfg = resolveConfig(params);
  if (cfg.roots.length === 0) {
    // 解析不到授权目录时留下脱敏现场：DBX 传输层键名一旦变化，
    // "配置明明填了却说不存在"这类故障没有现场就得再猜一轮
    log(`connection/test 未解析到授权目录，脱敏载荷：${JSON.stringify(redact(params)).slice(0, 2000)}`);
    return { success: false, message: "未配置 root_path：请填写至少一个授权根目录" };
  }
  const bad = [];
  for (const r of cfg.roots) {
    try {
      const st = fs.statSync(r);
      if (!st.isDirectory()) bad.push(`${r} 不是目录`);
    } catch { bad.push(`${r} 不存在或不可访问`); }
  }
  if (bad.length) return { success: false, message: `授权目录校验失败：${bad.join("；")}` };
  return { success: true, message: `授权目录可用（${cfg.roots.length} 个），模式 ${cfg.mode}` };
}

function onConnectionConnect(params) {
  const cfg = resolveConfig(params);
  const id = cfg.connectionId || `anon-${process.pid}`;
  sessions.set(id, {
    connectionId: id, name: cfg.name, roots: cfg.roots,
    mode: cfg.mode, maxRead: cfg.maxRead, maxWrite: cfg.maxWrite,
  });
  log(`connected ${id} roots=${JSON.stringify(cfg.roots)} mode=${cfg.mode}`);
  return { success: true, message: `已授权 ${cfg.roots.length} 个目录（模式 ${cfg.mode}）` };
}

function onConnectionDisconnect(params) {
  const cfg = resolveConfig(params);
  const id = cfg.connectionId;
  if (id && sessions.has(id)) {
    sessions.delete(id);
    log(`disconnected ${id}`);
  }
  return { success: true, message: "已断开（幂等）" };
}

function onMcpTools(params) {
  const tools = Object.entries(TOOLS).map(([name, t]) => {
    const entry = {
      name,
      description: t.description,
      inputSchema: t.inputSchema,
    };
    // 只读工具加标注，宿主才会免确认直接执行
    if (t.access === "read") entry.annotations = { readOnlyHint: true, destructiveHint: false };
    return entry;
  });
  return { tools };
}

async function onMcpCall(params) {
  const name = params && params.tool;
  const args = (params && params.arguments) || {};
  const t = TOOLS[name];
  if (!t) return textResult(`未知工具: ${name}。可用工具：${Object.keys(TOOLS).join(", ")}`, true);

  const cfg = sessionFor(params);
  const started = Date.now();
  try {
    const result = await t.run(cfg, args);
    audit(name, args.path ?? args.pattern ?? null, true, { ms: Date.now() - started }, cfg.mode);
    return textResult(result, false);
  } catch (e) {
    const msg = e instanceof FsError ? e.message : `${e.name || "Error"}: ${e.message}`;
    audit(name, args.path ?? null, false, msg, cfg.mode);
    return textResult(msg, true);
  }
}

/* ------------------------------ 分发 ------------------------------ */

async function dispatch(msg) {
  const { id, method, params } = msg;

  // 通知（无 id）不应答
  if (id === undefined || id === null) {
    if (method === "exit") process.exit(0);
    return null;
  }

  try {
    switch (method) {
      case "plugin/initialize": return reply(id, onInitialize(params));
      case "ping": return reply(id, {});
      case "connection/test": return reply(id, onConnectionTest(params));
      case "connection/connect": return reply(id, onConnectionConnect(params));
      case "connection/disconnect": return reply(id, onConnectionDisconnect(params));
      case "mcp/tools": return reply(id, onMcpTools(params));
      case "mcp/call": return reply(id, await onMcpCall(params));
      default:
        return fail(id, -32601, `不支持的方法: ${method}`);
    }
  } catch (e) {
    if (e && typeof e === "object" && typeof e.code === "number" && typeof e.message === "string") {
      return fail(id, e.code, e.message);
    }
    log(`handler error on ${method}: ${e && e.stack ? e.stack : e}`);
    return fail(id, -32603, `内部错误: ${e && e.message ? e.message : String(e)}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); }
  catch { log("收到无法解析的行，已忽略"); return; }

  const batch = Array.isArray(msg) ? msg : [msg];
  for (const one of batch) {
    if (!one || typeof one !== "object" || typeof one.method !== "string") {
      if (one && one.id !== undefined) send(fail(one.id, -32600, "无效的请求对象"));
      continue;
    }
    dispatch(one).then(res => { if (res) send(res); }).catch(e => {
      log(`dispatch crash: ${e && e.stack ? e.stack : e}`);
      if (one.id !== undefined) send(fail(one.id, -32603, "内部错误"));
    });
  }
});

// stdin 关闭（宿主退出）时干净退出，避免成为孤儿进程
rl.on("close", () => { log("stdin closed, exiting"); process.exit(0); });

process.on("uncaughtException", (e) => { log(`uncaughtException: ${e && e.stack ? e.stack : e}`); });
process.on("unhandledRejection", (e) => { log(`unhandledRejection: ${e && e.stack ? e.stack : e}`); });

log(`sidecar ready pid=${process.pid} plugin=${PLUGIN_ID}@${PLUGIN_VERSION} protocol=${SIDECAR_PROTOCOL_VERSION}`);
