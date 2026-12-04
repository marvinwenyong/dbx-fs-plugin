# Changelog

本插件遵循语义化版本。已发布资产不可覆盖；任何字节变化必须递增版本并重新审核。

## [0.1.4] - 2026-12-03

**复审打回后的安全修复版。** 官方 2026-12-03 复审确认 0.1.3 的 `search` P0 已真实修好，
但隔离沙箱又复现了两个可读写的安全缺陷，签名上架前必须修复。

### 安全修复

- **敏感文件黑名单漏项**：0.1.3 的 `DENY_FILE` 只枚举了 `id_rsa` / `id_ed25519`，
  漏掉 `id_ecdsa`、`id_dsa`；`.env(\.|$)` 不覆盖 `.env-prod` / `.env_prod`；
  也没有 `.netrc` 与 `credentials*`。审查实测 `read_file` / `search {content:true}`
  能返回这些文件内容，`safe_write` 下 `write_file` 还能覆写 `.env-prod`。
  修复：删除枚举式 `DENY_FILE`，改为 `isDeniedName()` 统一按 basename 模式判定
  （`id_*`、`.env*`、`.netrc*`、`credentials*`、私钥/证书后缀、凭据关键字等），
  `guard()` 与 `searchSafe()` 共用同一函数，不再出现两条路径规则不一致。
- **`write_file` 经悬空符号链接写出授权根**：根内 `innocent-link.txt -> 根外不存在文件`
  时，`realpathSecure()` 对不存在目标回退到最近存在的父目录，边界校验看似通过，
  而 `writeFileSync()` 会跟随最后一段链接，在根外创建并写入文件。审查在
  `safe_write` 下实测写入 `PWNED-VIA-DANGLING-SYMLINK` 成功。
  修复：
  - `guard(..., "write")` 用 `lstat` 拒绝目标是符号链接（含悬空链接）；
  - 新增 `resolveWriteTarget()`：父目录 realpath 边界校验、创建父目录前校验最近存在祖先、
    最后一段再次 `lstat` 拒绝符号链接；
  - 新增 `writeAllNoFollow()`：用 `O_NOFOLLOW | O_CREAT | O_WRONLY` 打开文件并循环写满，
    `edit_file` 也改用同一写入函数，避免读写两条路径再次分叉。
    Windows 的 Node 未提供 `O_NOFOLLOW`，以 `lstat` + open 后二次确认为准。

### 验证

- 验收测试 82 → **107 项**，新增第 13 章「审核回归」共 25 项：
  - `id_ecdsa` / `id_dsa` / `.netrc` / `.env-prod` / `.env_prod` / `credentials.json`
    的 `read_file` 拒绝、`safe_write` 写入拒绝、内容未变（18 项）；
  - `search content` 不返回上述文件内容、普通文件仍能命中、文件名模式不返回 `id_ecdsa`（3 项）；
  - `safe_write` 下 overwrite 与 append 两种模式均拒绝悬空符号链接，根外目标未被创建（4 项）。
- **反向变异自检**：用 0.1.3 源码（git HEAD）跑同一套 107 项测试，
  **87 PASS / 20 FAIL**，逐条复现上述漏项与悬空链接写出；换回 0.1.4 后 **107/107 通过，0 SKIP**。
- 源码模式与 SEA 产物模式均 **107/107 通过，0 SKIP**。
- 本地构建（Node 22.23.4，仅参考）：sha256 `719b504e63c020b601e9c7554901049db3ba3e4650a80c235a7c04c662411f70`，
  34,415,512 字节。`.dbxp` 含 zip 文件时间戳，本地与 CI 字节不同属正常现象。
- **Release v0.1.4 CI 产物（商店候选使用此值）**：sha256
  `7781cef40b967160e17a03fb8475aecd694e45a0d6fcdb8cc331a3c6721914ee`，34,442,478 字节。
  候选 JSON、`artifact.json` 与下载包实算 sha256 三者一致。

### 发布状态

- 已推送 `main` + tag `v0.1.4`，已创建 Release 并由 CI 产出三资产。
- Release `published` 事件未触发 workflow，已给 CI 增加 `workflow_dispatch` 指定 tag 的入口并手动重跑；
  该改动只影响 CI 入口，不在 `[package].include` 内，包内源码与 tag 一致。
- 已用 CI 真实哈希回填 `release-candidates.json` 与
  `store-submission/candidates/com.mawen.dbxfs.json`。
- 已更新 PR #571 候选文件；`automation/plugin-sources.json` 只追加一条、不整文件覆盖，
  恢复 `any-stories` 前一行缩进；PR 描述补充仅 windows-x64 与 namespace 归属确认。

## [0.1.3] - 2026-12-02

**安全修复版。** DBX Store 官方审查在隔离沙箱运行包内后端，实测复现：
`read_only` 模式下 `read_file` 能正确拒绝 `.env` / `server.pem` / 越界符号链接，
但同一目录执行 `search {content:true}` 会返回 `.env` 的 `API_KEY`、`server.pem` 的
`BEGIN PRIVATE KEY` 与外链目标内容。`search` 声明 `readOnlyHint: true`，AI 调用
无需逐次确认，等于只读工具可把密钥送进模型上下文。

### 安全修复（P0）

- **`search` 绕过敏感文件黑名单与目录边界**。根因：`search` 递归时对每个文件直接
  `statSync` + `readFileSync`，完全没走 `guard()`；`statSync` 又会跟随符号链接。
  修复：新增 `searchSafe()`，每个条目在读取前必须通过
  `lstat` 跳过符号链接 → `realpath` 边界校验 → 敏感文件黑名单 → 大小上限。
  目录入栈同样校验，防目录链接把遍历带出授权根。
- **文件名模式同步收紧**：`search {content:false}` 不再返回 `.env` / `.pem` 等
  敏感文件路径，避免泄露「敏感文件存在」这一信息。
- **`.env` 变体覆盖**：黑名单由 `/\.env$/` 改为 `/\.env(\.|$)/`，
  覆盖 `.env.local` / `.env.production` 等。

### 加固（审查建议项）

- **授权根先做 realpath**：根路径本身是符号链接时（`D:\link -> E:\real`），
  此前所有真实文件解析后都与配置里的链接路径比对失败，整个授权目录被全量误拒。
  现在 `resolveConfig` 对根做 `realpathSecure` 并去重。
- **拒绝删除授权根本身**：`full_access` + `recursive` 删根会清空整个授权目录，
  且此后配置里的根已不存在。现在返回明确错误。
- **Windows NTFS 备用数据流（ADS）拦截**：`.env::$DATA` / `server.pem::$DATA`
  不以 `.env` / `.pem` 结尾，后缀型黑名单会被绕过。审查机为 macOS 未能验证，
  **本机 Windows 实测确认可读出文件内容**，现于 `guard()` 与 `searchSafe()`
  中拦截盘符之后的冒号语法。

### 修复

- **`release-candidates.json` 结构不符合商店同步器**：旧版输出
  `{plugin:"<id>", version, candidates:[…]}`，而 dbx-store 的
  `scripts/sync-release-candidate.mjs` 要求
  `{plugin:{id,publisher,version,permissions}, artifacts:[…]}`。旧结构下
  同步器读 `identity.id` 得到 `undefined`，每小时静默跳过该仓库，永远不会
  自动开候选 PR。现已按同步器断言改为正确结构。
- **补 `LICENSE`**：候选声明 MIT，但仓库此前只有 `package.json` 字段，
  现补标准 MIT 全文。

### 验证

- 验收测试新增第 12 章「search 安全回归」共 14 项断言：`.env` / `server.pem`
  内容不外泄、文件名模式过滤、文件符号链接不跟随、目录链接不遍历、
  Windows ADS 拒绝、根路径为链接时可用、delete 拒绝根。
  测试总数 68 → 82。
- **反向验证（变异自检）**：用 0.1.2 源码跑同一套新测试，10 项 FAIL，
  逐条复现审查描述的全部现象（`.env` 内容、私钥、外链内容、ADS、根误拒、删根）；
  换回 0.1.3 后 82/82 通过。证明测试确实能抓到该缺陷，不是假通过。
- 源码模式与 SEA 产物模式均 **82/82 通过，0 SKIP**（含 Windows 文件符号链接与
  ADS 用例，本机具备创建符号链接权限）。
- 本地构建（Node 24.14.0）：sha256 `72f0a04de38c008b215af2ae320740f473645f08d035e9beb95344d63f495e37`，
  34,380,277 字节。
- **Release v0.1.3 CI 产物（Node 22，商店候选使用此值）**：sha256
  `6b46cc6c585273a266f4717cf4cab05378986e43a9f7c86a1a7dced80e02e0d5`，34,439,543 字节。
  候选 JSON、`artifact.json` 与下载包实算 sha256 三者一致。

## [0.1.2] - 2026-11-20

修复连接授权解析失败。**0.1.1 装好后 DBX 里 `connection/test` 报「未配置 root_path」，本版本为首个授权闭环可用的候选。**

### 修复

- **授权配置解析不到 `external_config` 里的值**：0.1.1 只在 `root_path` / `config.root_path`
  等平铺位置取值，而 DBX 真实载荷（读 t8y2/dbx 源码
  `crates/dbx-plugin-runtime/src/plugins/host.rs` 的 `plugin_connection_params` 确认）是
  `{ provider, connection:<ConnectionConfig>, runtime, operationId }`，授权配置在
  `connection.external_config.root_path` 里，平铺查找全部落空，于是出现
  「dbx.db 里明明填了授权目录，sidecar 却收到 `roots: []`」。
  现改为对载荷做广度优先递归查找（越浅层越优先），兼容 `external_config` /
  `externalConfig` / `config` / 平铺等形态。
- **连接 id 解析被 `provider.id` 抢先**：`provider.id` 与 `connection.id` 键名相同，
  整树 BFS 会先命中前者，导致同一插件的多个连接共用一个 session 缓存键。
  现 id/name 优先取 `connection` 子树。

### 新增

- **脱敏诊断日志**：`connection/test` 解析不到授权目录时，stderr 输出脱敏后的载荷键结构
  （`secret`/`password`/`token` 等键值替换为 `***`）。DBX 传输层键名一旦变化，
  「配置填了却说不存在」这类故障可直接从日志定位，不必再逐轮猜键名。
- 验收测试新增第 11 章「DBX 真实载荷形态」共 8 项断言：`external_config` 嵌套取值、
  `mcp/call` 的 `lifecycle` 载荷、session 缓存按 `connection.id` 命中（而非 `provider.id`）、
  诊断日志可见且已脱敏密码。测试总数 60 → 68。

### 验证

- 源码模式与 SEA 产物模式均 68/68 通过
- 包内文件：`assets/plugin.svg`、`backend/dbxfs.cjs`、`bin/windows-x64/dbxfs.exe`、`checksums.json`、`manifest.json`
- sha256 `ecf7a7198e40212e884ada61949147c317857f1b7a27d306169513ed59c14ebb`，35,207,609 字节

> 上述 sha256 为**本地构建**（Node 24.14.0）参考值。Release 资产由 CI workflow
> 用 Node 22 重新构建——SEA 产物内嵌整个 Node 运行时，不同 Node 版本产出的字节不同。
> 提交商店候选时以 Release 上 `release-candidates.json` 的实际哈希为准。

### 发布准备（公开提交）

- 清理敏感信息：测试连接 ID 改为明显虚构值、构建脚本注释移除本地路径、manifest 占位路径中性化；git 历史 4 笔提交已全量扫描，无个人路径 / 邮箱 / 真实连接 ID
- `manifest.json` 补 `source` / `homepage`，描述改为英文基础 + `zh-CN` localizations（商店双语惯例），已过官方 schema 校验
- 新增 `.dbx-store.json`（商店展示元数据：tags / permissions / license / releaseNotes）
- Release workflow 补 `release-candidates.json` 生成与上传（商店同步器的读取源，此前缺失）；新增 `build/make-release-candidates.cjs`，与 `artifact.json` 交叉核对 sha256/size
- 验收测试 symlink 用例支持 POSIX（`junction` → 平台分支），为多平台 runner 铺路
- 新增 `PUBLISH-GITHUB.md`：Gitee → GitHub mirror → Release → dbx-store 候选 PR 的完整操作手册

> 0.1.2 在公开发布前重新打包（manifest 元数据变更导致包内字节变化），
> 此前未产生任何公开 Release，不涉及覆盖已发布资产。

## [0.1.1] - 2026-11-20

修复安装阻塞问题。**0.1.0 无法在 DBX 中初始化，本版本为首个可用候选。**

### 修复

- **`plugin/initialize` 返回的 `capabilities` 格式错误**：0.1.0 返回的是对象
  `{ "connection": true, "mcpTools": true }`，而 DBX 反序列化时要求 `Vec<String>`，
  安装后 DBX 报
  `Plugin 'com.mawen.dbxfs' initialize result has invalid 'capabilities': expected an array of strings`，
  导致工具列表获取失败、AI 助手看不到任何文件工具。
  现按官方 Rust/Go SDK 的 `PluginMetadata::with_capability` 约定改为字符串数组 `["connections"]`。

### 新增

- 验收测试增加 2 项回归断言：`capabilities` 必须是字符串数组且每项匹配
  `^[a-z0-9][a-z0-9._:-]*$`、必须包含 `connections`。测试总数 58 → 60。

### 验证

- 源码模式与 SEA 产物模式均 60/60 通过
- 包内文件：`assets/plugin.svg`、`backend/dbxfs.cjs`、`bin/windows-x64/dbxfs.exe`、`checksums.json`、`manifest.json`
- sha256 `9f145c446ee67a92af6fb4028ee1098e797684616c1bd619b8a72ca62fe3b31a`，35,204,782 字节

## [0.1.0] - 2026-11-20

首个候选版本（**已废弃，勿安装**）。实现 DBX Sidecar Protocol v1，为 DBX 内置 AI 助手提供授权目录内的文件工具。

### 新增

- **Sidecar 协议**：`plugin/initialize`（协议版本协商 + 插件身份校验）、`connection/test|connect|disconnect`（幂等）、`mcp/tools`、`mcp/call`
- **8 个文件工具**：`list_dir`、`stat`、`read_file`、`search`、`write_file`、`edit_file`、`delete`、`permission_status`
- **连接型授权**：通过 DBX 连接配置授予权限（`root_path` / `fs_mode` / `max_read_bytes` / `max_write_bytes`），不读环境变量，改窄配置立即生效
- **三档权限模式**：`read_only` / `safe_write` / `full_access`
- **安全约束**：realpath 校验防符号链接逃逸与 `..` 穿越、敏感文件黑名单（密钥/证书/凭据/`dbx.db`）、大小写不敏感的授权根比较（Windows）
- **宿主确认分级**：只读工具声明 `readOnlyHint`，写/删工具由宿主暂停并展示完整参数
- **可复现构建**：Node SEA 单文件后端，`useCodeCache: false`，同一份源码构建产物字节一致
- **验收测试**：`tests/acceptance.cjs` 58 项，源码模式与 SEA 产物模式均通过

### 修复（开发过程中发现）

- `mcp/call` 未从 `params.lifecycle` 解析连接配置，导致所有工具调用都报"未授权"
- `read_file` 的 `total_lines` 把末尾换行产生的空元素计入行数

### 已知限制

- 仅在 Windows x64 验证；上架前需补 darwin / linux 目标
- `picker: { kind: "directory" }` 仅桌面端有效，Web 宿主需手填路径
- 无 UI 工作台，交互全部通过 AI 工具完成

### 技术说明

`dbx-plugin.toml` 中 `[backend] language = "go"` 仅是让官方 CLI 构建阶段通过的占位——CLI 只支持 Rust/Go 后端且无"使用预编译产物"开关。真实后端由 `build/build.cjs` 以 Node SEA 生成，CLI 通过 `build/go.exe`（shim）拿到它。`go-shim/` 与 `build/` 不进入发布包。
