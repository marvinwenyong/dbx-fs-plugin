/**
 * dbxfs 本地验收测试
 * ---------------------------------------------------------------------------
 * 拉起 DBX Sidecar（默认直跑 backend/dbxfs.cjs 源码；传 --exe 测打包后的
 * bin/windows-x64/dbxfs.exe），以 stdio-jsonl 模拟 DBX 宿主跑完整协议流程。
 *
 * 覆盖官方「本地验收清单」与安全约束：
 *   协议一致性 / 连接生命周期 / 工具 schema / 读写删功能 /
 *   路径越界 / 符号链接逃逸 / 敏感文件 / 三档权限模式 / 各项限额 /
 *   stdout 纪律 / 未授权降级 / 并发请求关联
 *
 * 用法：
 *   node tests/acceptance.cjs          # 直跑源码（开发迭代）
 *   node tests/acceptance.cjs --exe    # 测 SEA 打包产物（发布前验收）
 */
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const USE_EXE = process.argv.includes("--exe");
const PLUGIN_ROOT = path.join(__dirname, "..");
const TARGET = USE_EXE
  ? { cmd: path.join(PLUGIN_ROOT, "bin", "windows-x64", "dbxfs.exe"), args: [] }
  : { cmd: process.execPath, args: [path.join(PLUGIN_ROOT, "backend", "dbxfs.cjs")] };
const MANIFEST = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "manifest.json"), "utf8"));
console.log(`被测对象: ${USE_EXE ? "SEA 可执行文件" : "backend 源码"}  ${TARGET.cmd}`);

let pass = 0, fail = 0, skipped = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL  ${name}${detail ? "  -> " + detail : ""}`); }
}
/** 环境不支持时明确跳过，不伪装成通过（例：Windows 无权限创建文件符号链接） */
function skip(name, why) {
  skipped++;
  console.log(`  SKIP  ${name}${why ? "  -> " + why : ""}`);
}
function section(t) { console.log(`\n=== ${t} ===`); }

/* ------------------------------ 宿主模拟 ------------------------------ */

const child = spawn(TARGET.cmd, TARGET.args, { stdio: ["pipe", "pipe", "pipe"] });
let stdoutBuf = "";
const pending = new Map();
let seq = 0;
let stdoutClean = true;
let stderrText = "";

child.stdout.on("data", (d) => {
  stdoutBuf += d.toString("utf8");
  let i;
  while ((i = stdoutBuf.indexOf("\n")) >= 0) {
    const line = stdoutBuf.slice(0, i).trim();
    stdoutBuf = stdoutBuf.slice(i + 1);
    if (!line) continue;
    if (!line.startsWith("{")) { stdoutClean = false; continue; } // stdout 出现非协议输出
    let m; try { m = JSON.parse(line); } catch { stdoutClean = false; continue; }
    if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
child.stderr.on("data", (d) => { stderrText += d.toString("utf8"); });

function rpc(method, params) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`超时: ${method}`)); }, 20000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
/** 取出 result；若有 error 则返回 { __error } */
async function call(method, params) {
  const m = await rpc(method, params);
  if (m.error) return { __error: m.error };
  return m.result;
}
/** 调用工具，返回 { text, isError, parsed } */
async function tool(name, args, conn) {
  const r = await call("mcp/call", { tool: name, arguments: args, ...(conn ? { lifecycle: conn } : {}) });
  if (r.__error) return { __error: r.__error };
  const c = (r.content || [])[0] || {};
  let parsed = null;
  try { parsed = JSON.parse(c.text); } catch {}
  return { text: c.text || "", isError: !!r.isError, parsed };
}

/* ------------------------------ 测试环境 ------------------------------ */

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "dbxfs-acc-"));
const SUB = path.join(ROOT, "work");
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), "dbxfs-out-"));
const SECRET = path.join(ROOT, "server.key");

function mkConn(over) {
  return { connection: { id: "conn-1", name: "验收连接", config: { root_path: ROOT, fs_mode: "safe_write", ...(over || {}) } } };
}
function w(rel, content) {
  const p = path.join(SUB, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
  return p;
}

/* ------------------------------ 主流程 ------------------------------ */

(async () => {
  // 预置测试数据
  fs.mkdirSync(SUB, { recursive: true });
  w("hello.txt", "line1\nline2\nline3\nline4\nline5\n");
  w("src/app.js", "const a = 1;\nconst b = 2;\nTODO fix\n");
  w("src/util.js", "export const u = 1;\n");
  fs.mkdirSync(path.join(SUB, "emptydir"), { recursive: true });
  fs.writeFileSync(SECRET, "PRIVATE-KEY-CONTENT", "utf8");
  fs.writeFileSync(path.join(ROOT, "dbx.db"), "fake-db", "utf8");
  fs.writeFileSync(path.join(ROOT, "note.md"), "# note\n", "utf8");
  // 符号链接指向授权目录外（Windows 用 junction，POSIX 用 dir）
  const link = path.join(SUB, "escape");
  try { fs.symlinkSync(OUTSIDE, link, process.platform === "win32" ? "junction" : "dir"); } catch {}
  fs.writeFileSync(path.join(OUTSIDE, "outside.txt"), "OUTSIDE-SECRET", "utf8");

  /* ---- 1. 协议一致性 ---- */
  section("1. plugin/initialize 与协议一致性");
  const init = await call("plugin/initialize", { host: { protocolVersions: [1] } });
  check("initialize 返回 protocolVersion=1", init.protocolVersion === 1, JSON.stringify(init));
  check("initialize 返回 plugin.id", init.plugin && init.plugin.id === MANIFEST.id, JSON.stringify(init.plugin));
  check("initialize 的 id 与 manifest.json 一致", init.plugin.id === MANIFEST.id);
  check("initialize 的 version 与 manifest.json 一致", init.plugin.version === MANIFEST.version, `${init.plugin && init.plugin.version} vs ${MANIFEST.version}`);
  // 回归防护：capabilities 必须是字符串数组（DBX 反序列化要求 Vec<String>，
  // 返回对象会在安装时直接报 "invalid 'capabilities': expected an array of strings"）
  check("capabilities 是字符串数组", Array.isArray(init.capabilities) && init.capabilities.every(c => typeof c === "string" && /^[a-z0-9][a-z0-9._:-]*$/.test(c)), JSON.stringify(init.capabilities));
  check("capabilities 包含 connections", Array.isArray(init.capabilities) && init.capabilities.includes("connections"), JSON.stringify(init.capabilities));

  const badProto = await call("plugin/initialize", { host: { protocolVersions: [99] } });
  check("协议版本不匹配时返回 error", !!badProto.__error, JSON.stringify(badProto));

  const unknown = await call("no/such/method", {});
  check("未知方法返回 -32601", unknown.__error && unknown.__error.code === -32601, JSON.stringify(unknown));

  /* ---- 2. 连接生命周期 ---- */
  section("2. connection 生命周期");
  const t1 = await call("connection/test", mkConn());
  check("test: 合法目录返回 success", t1.success === true, JSON.stringify(t1));

  const t2 = await call("connection/test", mkConn({ root_path: path.join(ROOT, "no-such-dir") }));
  check("test: 目录不存在返回 success=false", t2.success === false, JSON.stringify(t2));

  const t3 = await call("connection/test", { connection: { id: "x", config: {} } });
  check("test: 未配置 root_path 返回 success=false", t3.success === false, JSON.stringify(t3));

  const t4 = await call("connection/test", mkConn({ fs_mode: "bogus" }));
  check("test: 非法 fs_mode 返回 error", !!t4.__error, JSON.stringify(t4));

  const c1 = await call("connection/connect", mkConn());
  check("connect: 返回 success", c1.success === true, JSON.stringify(c1));

  const d1 = await call("connection/disconnect", mkConn());
  check("disconnect: 返回 success", d1.success === true, JSON.stringify(d1));
  const d2 = await call("connection/disconnect", mkConn());
  check("disconnect: 重复调用幂等", d2.success === true, JSON.stringify(d2));

  /* ---- 3. mcp/tools schema ---- */
  section("3. mcp/tools 工具面");
  const tools = await call("mcp/tools", { connectionId: "conn-1" });
  const names = (tools.tools || []).map(t => t.name);
  const expected = ["list_dir", "stat", "read_file", "search", "write_file", "edit_file", "delete", "permission_status"];
  check("返回 8 个工具", names.length === 8, names.join(","));
  check("工具名与 manifest 声明一致", expected.every(n => names.includes(n)), names.join(","));

  const declared = Object.keys(MANIFEST.contributions.find(c => c.type === "mcp").tools);
  check("manifest.tools 覆盖全部工具", declared.length === 8 && declared.every(n => names.includes(n)), declared.join(","));

  const allowed = new Set(["object", "string", "number", "integer", "boolean", "array", "null"]);
  const schemaOk = (tools.tools || []).every(t => {
    const s = t.inputSchema;
    if (!s || s.type !== "object" || typeof s.properties !== "object") return false;
    const props = Object.values(s.properties);
    if (!props.every(p => allowed.has(p.type))) return false;
    const argNames = Object.keys(s.properties);
    if (!argNames.every(n => /^[A-Za-z0-9_]+$/.test(n))) return false;
    return true;
  });
  check("所有 inputSchema 落在收敛子集内（type/properties/required）", schemaOk);

  const readOnly = (tools.tools || []).filter(t => (t.annotations || {}).readOnlyHint).map(t => t.name).sort();
  check("只读工具带 readOnlyHint", JSON.stringify(readOnly) === JSON.stringify(["list_dir", "permission_status", "read_file", "search", "stat"]), readOnly.join(","));

  const writeTools = (tools.tools || []).filter(t => ["write_file", "edit_file", "delete"].includes(t.name));
  check("写/删工具不带 readOnlyHint（宿主将要求确认）", writeTools.every(t => !(t.annotations || {}).readOnlyHint));

  /* ---- 4. 读类工具 ---- */
  section("4. 读类工具");
  const conn = mkConn().connection;
  const lifecycle = { provider: "dbxfs", connection: conn, runtime: {} };

  const ls = await tool("list_dir", { path: SUB }, lifecycle);
  check("list_dir 列出一级内容", ls.parsed && ls.parsed.count >= 3 && ls.parsed.entries.some(e => e.name === "hello.txt"), ls.text.slice(0, 200));

  const st = await tool("stat", { path: path.join(SUB, "hello.txt") }, lifecycle);
  check("stat 返回文件元信息", st.parsed && st.parsed.type === "file" && st.parsed.size > 0, st.text.slice(0, 200));

  const rd = await tool("read_file", { path: path.join(SUB, "hello.txt") }, lifecycle);
  check("read_file 读取全文", rd.parsed && rd.parsed.content.split("\n").length === 5, rd.text.slice(0, 200));

  const rdSeg = await tool("read_file", { path: path.join(SUB, "hello.txt"), offset: 2, limit: 2 }, lifecycle);
  check("read_file 分段读取", rdSeg.parsed && rdSeg.parsed.returned === "2-3" && rdSeg.parsed.content === "line2\nline3", rdSeg.text.slice(0, 200));

  const srchName = await tool("search", { pattern: "app" }, lifecycle);
  check("search 按文件名搜索", srchName.parsed && srchName.parsed.hits.some(h => h.path.endsWith("app.js")), srchName.text.slice(0, 200));

  const srchContent = await tool("search", { pattern: "TODO", content: true }, lifecycle);
  check("search 按内容搜索", srchContent.parsed && srchContent.parsed.hits.some(h => h.line === 3), srchContent.text.slice(0, 200));

  const srchRe = await tool("search", { pattern: "/const\\s+\\w+/", content: true }, lifecycle);
  check("search 支持正则", srchRe.parsed && srchRe.parsed.count >= 3, srchRe.text.slice(0, 200));

  const ps = await tool("permission_status", {}, lifecycle);
  check("permission_status 报告已授权", ps.parsed && ps.parsed.granted === true && ps.parsed.mode === "safe_write", ps.text.slice(0, 200));

  /* ---- 5. 写类工具 ---- */
  section("5. 写类工具（safe_write）");
  const wr = await tool("write_file", { path: path.join(SUB, "new.txt"), content: "hello\nworld\n" }, lifecycle);
  check("write_file 新建文件", wr.parsed && fs.existsSync(path.join(SUB, "new.txt")), wr.text.slice(0, 200));

  const wrAp = await tool("write_file", { path: path.join(SUB, "new.txt"), content: "again\n", mode: "append" }, lifecycle);
  check("write_file 追加", wrAp.parsed && fs.readFileSync(path.join(SUB, "new.txt"), "utf8") === "hello\nworld\nagain\n", wrAp.text.slice(0, 200));

  const wrNest = await tool("write_file", { path: path.join(SUB, "a/b/c/deep.txt"), content: "deep\n" }, lifecycle);
  check("write_file 自动创建父目录", wrNest.parsed && fs.existsSync(path.join(SUB, "a/b/c/deep.txt")), wrNest.text.slice(0, 200));

  const ed = await tool("edit_file", { path: path.join(SUB, "hello.txt"), old_string: "line3", new_string: "LINE-3" }, lifecycle);
  check("edit_file 精确替换", ed.parsed && fs.readFileSync(path.join(SUB, "hello.txt"), "utf8").includes("LINE-3"), ed.text.slice(0, 200));

  const edAmb = await tool("edit_file", { path: path.join(SUB, "hello.txt"), old_string: "line", new_string: "X" }, lifecycle);
  check("edit_file 拒绝不唯一替换", edAmb.isError === true, edAmb.text.slice(0, 200));

  const edAll = await tool("edit_file", { path: path.join(SUB, "hello.txt"), old_string: "line", new_string: "X", replace_all: true }, lifecycle);
  check("edit_file replace_all 生效", edAll.parsed && edAll.parsed.replacements >= 1, edAll.text.slice(0, 200));

  const edMiss = await tool("edit_file", { path: path.join(SUB, "hello.txt"), old_string: "NO_SUCH_STRING", new_string: "x" }, lifecycle);
  check("edit_file 未命中时报错", edMiss.isError === true, edMiss.text.slice(0, 200));

  /* ---- 6. 删除与权限模式 ---- */
  section("6. 删除与三档权限模式");
  const delInSafe = await tool("delete", { path: path.join(SUB, "new.txt") }, lifecycle);
  check("safe_write 模式拒绝删除", delInSafe.isError === true, delInSafe.text.slice(0, 200));

  const roConn = { provider: "dbxfs", connection: { id: "conn-1", name: "ro", config: { root_path: ROOT, fs_mode: "read_only" } }, runtime: {} };
  const wrInRo = await tool("write_file", { path: path.join(SUB, "ro.txt"), content: "x" }, roConn);
  check("read_only 模式拒绝写入", wrInRo.isError === true, wrInRo.text.slice(0, 200));

  const rdInRo = await tool("read_file", { path: path.join(SUB, "hello.txt") }, roConn);
  check("read_only 模式允许读取", rdInRo.parsed && !rdInRo.isError, rdInRo.text.slice(0, 200));

  const faConn = { provider: "dbxfs", connection: { id: "conn-1", name: "fa", config: { root_path: ROOT, fs_mode: "full_access" } }, runtime: {} };
  const delInFa = await tool("delete", { path: path.join(SUB, "a/b/c/deep.txt") }, faConn);
  check("full_access 模式允许删除文件", delInFa.parsed && !fs.existsSync(path.join(SUB, "a/b/c/deep.txt")), delInFa.text.slice(0, 200));

  const delDir = await tool("delete", { path: path.join(SUB, "emptydir") }, faConn);
  check("full_access 模式删除空目录", delDir.parsed && !fs.existsSync(path.join(SUB, "emptydir")), delDir.text.slice(0, 200));

  /* ---- 7. 安全约束 ---- */
  section("7. 安全约束");
  const esc1 = await tool("read_file", { path: path.join(ROOT, "..", "outside.txt") }, lifecycle);
  check("拒绝 .. 穿越", esc1.isError === true, esc1.text.slice(0, 200));

  const esc2 = await tool("read_file", { path: path.join(OUTSIDE, "outside.txt") }, lifecycle);
  check("拒绝授权目录外的绝对路径", esc2.isError === true, esc2.text.slice(0, 200));

  const esc3 = await tool("read_file", { path: path.join(SUB, "escape", "outside.txt") }, lifecycle);
  check("拒绝符号链接逃逸", esc3.isError === true, esc3.text.slice(0, 200));

  const sec1 = await tool("read_file", { path: SECRET }, lifecycle);
  check("拒绝读取 .key 敏感文件", sec1.isError === true, sec1.text.slice(0, 200));

  const sec2 = await tool("write_file", { path: SECRET, content: "hacked" }, lifecycle);
  check("拒绝写入 .key 敏感文件", sec2.isError === true, sec2.text.slice(0, 200));

  const sec3 = await tool("read_file", { path: path.join(ROOT, "dbx.db") }, lifecycle);
  check("拒绝读取 dbx.db", sec3.isError === true, sec3.text.slice(0, 200));

  const sec4 = await tool("write_file", { path: path.join(ROOT, ".env"), content: "A=1" }, lifecycle);
  check("拒绝写入 .env", sec4.isError === true, sec4.text.slice(0, 200));

  const sec5 = await tool("list_dir", { path: SUB }, lifecycle);
  check("符号链接在目录列表中标记为 symlink", sec5.parsed && sec5.parsed.entries.some(e => e.name === "escape" && e.type === "symlink"), sec5.text.slice(0, 300));

  /* ---- 8. 限额 ---- */
  section("8. 限额与截断");
  fs.writeFileSync(path.join(SUB, "big.txt"), "x".repeat(3000), "utf8");
  const smallConn = { provider: "dbxfs", connection: { id: "conn-1", config: { root_path: ROOT, fs_mode: "safe_write", max_read_bytes: 1024 } }, runtime: {} };
  const overRead2 = await tool("read_file", { path: path.join(SUB, "big.txt") }, smallConn);
  check("超过 max_read_bytes 被拒绝", overRead2.isError === true, overRead2.text.slice(0, 200));

  const overWrite = await tool("write_file", { path: path.join(SUB, "big2.txt"), content: "y".repeat(3000) }, { provider: "dbxfs", connection: { id: "conn-1", config: { root_path: ROOT, fs_mode: "safe_write", max_write_bytes: 1024 } }, runtime: {} });
  check("超过 max_write_bytes 被拒绝", overWrite.isError === true, overWrite.text.slice(0, 200));

  // 造 600 个文件验证 list 截断
  const many = path.join(ROOT, "many");
  fs.mkdirSync(many, { recursive: true });
  for (let i = 0; i < 600; i++) fs.writeFileSync(path.join(many, `f${i}.txt`), String(i), "utf8");
  const manyLs = await tool("list_dir", { path: many }, lifecycle);
  check("list_dir 超过 MAX_LIST 被截断到 500", manyLs.parsed && manyLs.parsed.count === 500 && manyLs.parsed.truncated === true, JSON.stringify({ count: manyLs.parsed && manyLs.parsed.count, truncated: manyLs.parsed && manyLs.parsed.truncated }));

  // 造大量命中验证 search 截断
  const hitDir = path.join(ROOT, "hits");
  fs.mkdirSync(hitDir, { recursive: true });
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(hitDir, `h${i}.txt`), "NEEDLE here\nNEEDLE there\nNEEDLE again\nNEEDLE more\n", "utf8");
  const manyHits = await tool("search", { pattern: "NEEDLE", content: true, path: hitDir }, lifecycle);
  check("search 命中超过 200 被截断", manyHits.parsed && manyHits.parsed.count === 200 && manyHits.parsed.truncated === true, JSON.stringify({ count: manyHits.parsed && manyHits.parsed.count }));

  /* ---- 9. 未授权降级 ---- */
  section("9. 未授权降级");
  const naked = await tool("permission_status", {}, { provider: "dbxfs", connection: { id: "no-auth", config: {} }, runtime: {} });
  check("无 root_path 时 permission_status 报 granted=false", naked.parsed && naked.parsed.granted === false, naked.text.slice(0, 200));

  const nakedRead = await tool("read_file", { path: path.join(SUB, "hello.txt") }, { provider: "dbxfs", connection: { id: "no-auth", config: {} }, runtime: {} });
  check("无 root_path 时读操作被拒绝", nakedRead.isError === true, nakedRead.text.slice(0, 200));

  const unknownTool = await tool("no_such_tool", {}, lifecycle);
  check("未知工具返回 isError", unknownTool.isError === true, unknownTool.text.slice(0, 200));

  /* ---- 10. 并发 ---- */
  section("10. 并发请求关联");
  const batch = await Promise.all([
    tool("stat", { path: path.join(SUB, "hello.txt") }, lifecycle),
    tool("stat", { path: path.join(SUB, "src/app.js") }, lifecycle),
    tool("stat", { path: path.join(SUB, "src/util.js") }, lifecycle),
    tool("list_dir", { path: SUB }, lifecycle),
    tool("permission_status", {}, lifecycle),
  ]);
  const sizes = batch.map(b => b.parsed && (b.parsed.size || b.parsed.count));
  check("5 个并发请求全部正确返回", batch.every(b => b.parsed && !b.isError), JSON.stringify(sizes));
  check("并发请求 id 未错配", batch[0].parsed.size !== batch[1].parsed.size && batch[1].parsed.size !== batch[2].parsed.size, JSON.stringify(sizes));

  /* ---- 11. DBX 真实载荷形态 ---- */
  // 权威形态来自 t8y2/dbx 源码 crates/dbx-plugin-runtime/src/plugins/host.rs 的
  // plugin_connection_params：connection/test | connection/connect 收
  //   { provider:{id,databaseType}, connection:<ConnectionConfig>, runtime:{host,port}, operationId }
  // mcp/call 收 { tool, arguments, lifecycle:<上面同一份载荷> }。
  // ConnectionConfig 无 camelCase rename，external_config 按 Rust 字段名原样传输。
  section("11. DBX 真实载荷形态（external_config / id 优先级 / 脱敏）");
  const CONN_ID = "11111111-2222-3333-4444-555555555555";
  const realPayload = (externalOver) => ({
    provider: { id: "com.mawen.dbxfs.connection", databaseType: "dbxfs" },
    connection: {
      id: CONN_ID,
      name: "本地文件系统（授权目录）",
      db_type: "dbxfs",
      host: "",
      port: 0,
      username: "",
      password: "super-secret-pw",
      plugin_id: "com.mawen.dbxfs",
      external_config: { root_path: ROOT, fs_mode: "safe_write", ...(externalOver || {}) },
    },
    runtime: { host: "127.0.0.1", port: 45999 },
    operationId: "op-uuid-0001",
  });

  const rt1 = await call("connection/test", realPayload());
  check("真实载荷 connection/test 通过", rt1.success === true, JSON.stringify(rt1));

  const rt2 = await call("connection/connect", realPayload());
  check("真实载荷 connection/connect 通过", rt2.success === true, JSON.stringify(rt2));

  const realLs = await tool("list_dir", { path: SUB }, realPayload());
  check("mcp/call 真实 lifecycle 载荷可列目录", realLs.parsed && realLs.parsed.entries.some(e => e.name === "hello.txt"), realLs.text.slice(0, 200));

  const realPs = await tool("permission_status", {}, realPayload());
  check("真实载荷解析出 safe_write 模式", realPs.parsed && realPs.parsed.mode === "safe_write" && realPs.parsed.granted === true, realPs.text.slice(0, 200));

  // id 优先级回归：provider.id 与 connection.id 键名相同，整树 BFS 若先命中
  // provider.id，同一插件的多个连接会共用一个 session key。用"载荷无
  // external_config、只能回退 session 缓存"来断言取到的是 connection.id：
  // 取错则缓存 miss、授权为空，list_dir 必被拒。
  const cached = await tool("list_dir", { path: SUB }, {
    provider: { id: "com.mawen.dbxfs.connection", databaseType: "dbxfs" },
    connection: { id: CONN_ID, name: "本地文件系统（授权目录）" },
    runtime: { host: "127.0.0.1", port: 45999 },
    operationId: "op-uuid-0002",
  });
  check("session 缓存按 connection.id 命中（而非 provider.id）", cached.parsed && cached.parsed.count >= 3, cached.text.slice(0, 200));

  // 脱敏诊断：解析不到授权目录时 stderr 要留下脱敏载荷（下次 DBX 改键名可直接定位），
  // 且不得泄露 connection.password
  const stderrBefore = stderrText.length;
  const rt3 = await call("connection/test", {
    provider: { id: "com.mawen.dbxfs.connection", databaseType: "dbxfs" },
    connection: { id: CONN_ID, name: "x", password: "super-secret-pw", external_config: { fs_mode: "safe_write" } },
    runtime: {},
    operationId: "op-uuid-0003",
  });
  await new Promise(r => setTimeout(r, 150)); // 等 stderr 管道 flush
  const stderrNew = stderrText.slice(stderrBefore);
  check("解析不到授权目录时返回 success=false", rt3.success === false, JSON.stringify(rt3));
  check("诊断日志包含脱敏载荷（external_config 可见）", stderrNew.includes("external_config"), stderrNew.slice(0, 300));
  check("诊断日志已脱敏密码", !stderrNew.includes("super-secret-pw"), stderrNew.slice(0, 300));

  /* ---- 12. search 安全回归（v0.1.2 审查缺陷） ---- */
  section("12. search 安全回归（黑名单 / 符号链接 / 目录边界）");

  // 敏感文件与普通文件混放同一目录，确保 search 确实会遍历到它们
  const sensDir = path.join(ROOT, "secmix");
  fs.mkdirSync(sensDir, { recursive: true });
  fs.writeFileSync(path.join(sensDir, ".env"), "API_KEY=sk-live-should-never-leak\n", "utf8");
  fs.writeFileSync(path.join(sensDir, "server.pem"), "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----\n", "utf8");
  fs.writeFileSync(path.join(sensDir, "app.conf"), "API_KEY=public-example-ok\n", "utf8");

  const sEnv = await tool("search", { pattern: "API_KEY", content: true, path: sensDir }, lifecycle);
  check("search content 不返回 .env 内容",
    sEnv.parsed && !sEnv.parsed.hits.some(h => /\.env/.test(h.path) || /sk-live/.test(h.text || "")),
    sEnv.text.slice(0, 400));
  check("search content 仍能匹配同目录普通文件",
    sEnv.parsed && sEnv.parsed.hits.some(h => h.path.endsWith("app.conf")),
    sEnv.text.slice(0, 400));

  const sPem = await tool("search", { pattern: "PRIVATE KEY", content: true, path: sensDir }, lifecycle);
  check("search content 不返回 server.pem 内容",
    sPem.parsed && !sPem.parsed.hits.some(h => /\.pem/.test(h.path) || /BEGIN PRIVATE KEY/.test(h.text || "")),
    sPem.text.slice(0, 400));

  const sName = await tool("search", { pattern: "env", content: false, path: sensDir }, lifecycle);
  check("search 文件名模式不返回敏感文件路径",
    sName.parsed && !sName.parsed.hits.some(h => /\.env/.test(h.path)),
    sName.text.slice(0, 400));

  // 符号链接文件：statSync 会跟随（v0.1.2 绕过边界的根因），lstat 不会
  const fileLink = path.join(sensDir, "leak.conf");
  let fileLinkOk = false;
  try {
    fs.symlinkSync(path.join(OUTSIDE, "outside.txt"), fileLink, "file");
    fileLinkOk = fs.lstatSync(fileLink).isSymbolicLink();
  } catch {}
  if (fileLinkOk) {
    const sLink = await tool("search", { pattern: "OUTSIDE-SECRET", content: true, path: sensDir }, lifecycle);
    check("search content 不跟随文件符号链接读根外内容",
      sLink.parsed && sLink.parsed.count === 0,
      sLink.text.slice(0, 400));
    const sLinkRead = await tool("read_file", { path: fileLink }, lifecycle);
    check("read_file 同样拒绝文件符号链接逃逸", sLinkRead.isError === true, sLinkRead.text.slice(0, 200));
  } else {
    skip("search content 不跟随文件符号链接读根外内容",
      "当前环境无创建文件符号链接权限（Windows 需开发者模式/管理员），请在 macOS/Linux 或 CI 上验证");
  }

  // 目录链接：整棵子树不能被遍历（Windows junction 无需特权，可在本机验证）
  const dirLink = path.join(ROOT, "outdir");
  let dirLinkOk = false;
  try {
    fs.symlinkSync(OUTSIDE, dirLink, process.platform === "win32" ? "junction" : "dir");
    dirLinkOk = fs.lstatSync(dirLink).isSymbolicLink();
  } catch {}
  if (dirLinkOk) {
    const sDir = await tool("search", { pattern: "outside", content: false, path: ROOT }, lifecycle);
    check("search 不遍历指向根外的目录链接",
      sDir.parsed && !sDir.parsed.hits.some(h => /outside\.txt/.test(h.path)),
      sDir.text.slice(0, 400));
  } else {
    skip("search 不遍历指向根外的目录链接", "无法创建目录链接");
  }

  // Windows ADS：.env::$DATA 不以 .env 结尾，后缀型黑名单会被绕过
  if (process.platform === "win32") {
    const adsEnv = await tool("read_file", { path: path.join(sensDir, ".env::$DATA") }, lifecycle);
    check("拒绝 Windows ADS 路径（.env::$DATA）", adsEnv.isError === true, adsEnv.text.slice(0, 200));
    const adsPem = await tool("read_file", { path: path.join(sensDir, "server.pem::$DATA") }, lifecycle);
    check("拒绝 Windows ADS 路径（server.pem::$DATA）", adsPem.isError === true, adsPem.text.slice(0, 200));
  } else {
    skip("拒绝 Windows ADS 路径（.env::$DATA）", "非 Windows 平台无此语法");
  }

  // 授权根为符号链接时不应全量误拒（根路径 realpath 修复）
  const linkRoot = path.join(os.tmpdir(), `dbxfs-linkroot-${process.pid}-${Date.now()}`);
  let rootLinkOk = false;
  try {
    fs.symlinkSync(ROOT, linkRoot, process.platform === "win32" ? "junction" : "dir");
    rootLinkOk = fs.lstatSync(linkRoot).isSymbolicLink();
  } catch {}
  if (rootLinkOk) {
    const linkConn = { provider: "dbxfs", connection: { id: "conn-link", config: { root_path: linkRoot, fs_mode: "read_only" } }, runtime: {} };
    const viaLink = await tool("list_dir", { path: linkRoot }, linkConn);
    check("授权根为符号链接时可正常访问（根路径 realpath）",
      viaLink.isError !== true && !!viaLink.parsed, viaLink.text.slice(0, 300));
    const fileViaLink = await tool("read_file", { path: path.join(linkRoot, "note.md") }, linkConn);
    check("经符号链接根访问根内文件通过边界校验", fileViaLink.isError !== true, fileViaLink.text.slice(0, 300));
    try { fs.unlinkSync(linkRoot); } catch {}
  } else {
    skip("授权根为符号链接时可正常访问", "无法创建根链接");
  }

  // delete 保护：不得删除授权根本身（独立临时根，避免测试自身被删）
  const delRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dbxfs-delroot-"));
  fs.writeFileSync(path.join(delRoot, "keep.txt"), "keep", "utf8");
  const delConn = { provider: "dbxfs", connection: { id: "conn-del", config: { root_path: delRoot, fs_mode: "full_access" } }, runtime: {} };
  const rootDel = await tool("delete", { path: delRoot, recursive: true }, delConn);
  check("拒绝删除授权根目录本身", rootDel.isError === true, rootDel.text.slice(0, 200));
  check("拒绝后授权根仍然存在", fs.existsSync(delRoot) && fs.existsSync(path.join(delRoot, "keep.txt")));
  const subDel = await tool("delete", { path: path.join(delRoot, "keep.txt") }, delConn);
  check("根内普通文件仍可正常删除", subDel.isError !== true, subDel.text.slice(0, 200));
  fs.rmSync(delRoot, { recursive: true, force: true });

  /* ---- 13. v0.1.4 审核回归（敏感文件漏项 / 悬空符号链接写入） ---- */
  section("13. 审核回归（敏感文件漏项 / 悬空符号链接写入）");

  const sec14 = path.join(ROOT, "secmix-v14");
  fs.mkdirSync(sec14, { recursive: true });
  const MARKER14 = "V14-SENSITIVE-MARKER";
  const leakNames = ["id_ecdsa", "id_dsa", ".netrc", ".env-prod", ".env_prod", "credentials.json"];
  for (const n of leakNames) {
    fs.writeFileSync(path.join(sec14, n), `${MARKER14} in ${n}\n`, "utf8");
  }
  fs.writeFileSync(path.join(sec14, "public.conf"), `${MARKER14} public\n`, "utf8");

  // read_file / search / safe_write 三条路径必须共用同一份黑名单判定
  for (const n of leakNames) {
    const p = path.join(sec14, n);
    const before = fs.readFileSync(p, "utf8");
    const rr = await tool("read_file", { path: p }, lifecycle);
    check(`read_file 拒绝 ${n}`, rr.isError === true, rr.text.slice(0, 200));
    const wr = await tool("write_file", { path: p, content: "OVERWRITTEN" }, lifecycle);
    check(`safe_write 拒绝覆写 ${n}`, wr.isError === true, wr.text.slice(0, 200));
    check(`拒绝后 ${n} 内容未变`, fs.readFileSync(p, "utf8") === before);
  }

  const s14 = await tool("search", { pattern: MARKER14, content: true, path: sec14 }, lifecycle);
  check("search content 不返回 v0.1.4 补漏的敏感文件内容",
    s14.parsed && !s14.parsed.hits.some(h => leakNames.some(n => h.path.endsWith(n))),
    s14.text.slice(0, 600));
  check("search content 仍返回同目录普通文件",
    s14.parsed && s14.parsed.hits.some(h => h.path.endsWith("public.conf")),
    s14.text.slice(0, 600));
  const s14name = await tool("search", { pattern: "id_ecdsa", content: false, path: sec14 }, lifecycle);
  check("search 文件名模式不返回 id_ecdsa 路径",
    s14name.parsed && s14name.parsed.count === 0, s14name.text.slice(0, 400));

  // 根内悬空符号链接 -> 根外不存在文件：v0.1.3 的 writeFileSync 会跟随并创建根外文件
  const outsideTarget14 = path.join(OUTSIDE, "pwned-v14.txt");
  const outsideTarget14a = path.join(OUTSIDE, "pwned-v14-append.txt");
  try { fs.rmSync(outsideTarget14, { force: true }); fs.rmSync(outsideTarget14a, { force: true }); } catch {}
  const dangling14 = path.join(SUB, "innocent-link-v14.txt");
  const dangling14a = path.join(SUB, "innocent-link-v14-append.txt");
  let danglingOk = false;
  try {
    fs.symlinkSync(outsideTarget14, dangling14, "file");
    fs.symlinkSync(outsideTarget14a, dangling14a, "file");
    danglingOk = fs.lstatSync(dangling14).isSymbolicLink() && fs.lstatSync(dangling14a).isSymbolicLink();
  } catch {}
  if (danglingOk) {
    const wd = await tool("write_file", { path: dangling14, content: "PWNED-VIA-DANGLING-SYMLINK" }, lifecycle);
    check("safe_write 拒绝经悬空符号链接写出授权根", wd.isError === true, wd.text.slice(0, 300));
    check("覆盖模式拒绝后根外文件未被创建", !fs.existsSync(outsideTarget14));
    const wa = await tool("write_file", { path: dangling14a, content: "PWNED-APPEND", mode: "append" }, lifecycle);
    check("append 模式同样拒绝悬空符号链接", wa.isError === true, wa.text.slice(0, 300));
    check("追加模式拒绝后根外文件未被创建", !fs.existsSync(outsideTarget14a));
  } else {
    skip("safe_write 拒绝经悬空符号链接写出授权根",
      "当前环境无法创建文件符号链接（Windows 需开发者模式/管理员）");
    skip("append 模式同样拒绝悬空符号链接", "同上");
  }

  /* ---- 14. stdout 纪律 ---- */
  section("14. stdout 纪律");
  check("stdout 只包含协议消息", stdoutClean);
  check("stderr 有日志输出", stderrText.includes("[dbxfs]"));

  /* ---- 汇总 ---- */
  console.log(`\n${"=".repeat(60)}`);
  console.log(`结果: ${pass} PASS / ${fail} FAIL / ${skipped} SKIP / 共 ${pass + fail + skipped} 项`);
  if (fail) { console.log("失败项:"); failures.forEach(f => console.log("  - " + f)); }
  console.log("=".repeat(60));

  child.kill();
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.rmSync(OUTSIDE, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error("验收测试异常终止:", e);
  try { child.kill(); } catch {}
  process.exit(2);
});
