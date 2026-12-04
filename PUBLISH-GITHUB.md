# 发布到 GitHub 并提交 DBX 官方商店（操作手册）

本文件记录把 `com.mawen.dbxfs` 上架 DBX 官方商店的完整流程与当前进度。

## 0. 当前状态

**0.1.2 已完成并提交商店 PR**

- 敏感信息清理：测试连接 ID 改为明显虚构值（git 历史已用 filter-branch 清洗）、
  构建脚本注释去掉本地路径、manifest 占位路径中性化、README 本地路径改中性表述；
  git 全部提交经 `git grep` 逐模式扫描，无个人路径 / 邮箱 / 真实连接 ID / 库表业务信息
- `manifest.json`：补 `source` / `homepage`，英文基础描述 + `zh-CN` localizations（已过官方 schema 校验）
- `.dbx-store.json`：已建（商店展示元数据）
- `.github/workflows/plugin-release.yml`：构建 → 验收 → **生成 `release-candidates.json`** → 上传 Release；
  CI 打包步骤已修（go shim 前置 PATH）
- 源码内所有 URL 已指向 GitHub 主仓 `marvinwenyong/dbx-fs-plugin`
- Release `v0.1.2` 已发布，CI 产物 3 资产齐全；商店 PR
  [`t8y2/dbx-store#571`](https://github.com/t8y2/dbx-store/pull/571) 已提交
  （`publishers/mawen.json` + `candidates/com.mawen.dbxfs.json` + `plugin-sources` 条目）

**官方审查结论（2026-12-02）：运行时完整性通过，但发现安全缺陷，签名前必须修复**

- `search`（content 模式）绕过敏感文件黑名单与目录边界：能搜出 `.env` 的 `API_KEY`、
  `server.pem` 的 `PRIVATE KEY`、以及授权目录外符号链接目标的内容
- 候选声明的 MIT 但仓库无 `LICENSE` 文件
- `release-candidates.json` 结构不符合同步器断言，`autoUpdate` 每小时同步会静默跳过
- 建议加固：授权根 realpath、delete 根保护、Windows ADS 路径（审查机未验证）

**0.1.3 已完成的修复（本地验证通过）**

- `search` 加 `searchSafe()`：`lstat` 跳符号链接 + `realpath` 边界 + 敏感文件黑名单，
  目录入栈同样校验；文件名模式同步收紧
- 授权根 `realpath` 并去重；`delete` 拒绝授权根本身；Windows ADS 路径拦截
- 补 MIT `LICENSE`；`make-release-candidates.cjs` 改为
  `{plugin:{id,publisher,version,permissions}, artifacts:[…]}`
- 验收测试 68 → **82 项**（新增第 12 章「search 安全回归」14 项）；
  用 0.1.2 旧源码反向验证，10 项 FAIL，证明测试能抓到该缺陷
- 源码模式与 SEA 产物模式均 **82/82 通过，0 SKIP**

**2026-12-03 复审补充：0.1.3 被打回，0.1.4 已本地修复并自测通过**

- 复审确认 0.1.3 的 `search` P0 已真实修好，但又发现两个可复现缺陷：
  1. 敏感文件黑名单漏项（`id_ecdsa` / `id_dsa` / `.netrc` / `.env-prod` / `credentials*` 等可被读、搜、覆写）；
  2. `write_file` 可经悬空符号链接写出授权根。
- 0.1.4 修复：`isDeniedName()` 统一 basename 模式判定；`write_file` 用 `lstat` + 父目录 realpath + `O_NOFOLLOW` 拒绝符号链接（overwrite/append 全覆盖）。
- 验收测试 82 → **107 项**；用 0.1.3 源码反向跑新测试 **20 项 FAIL**，换回 0.1.4 后 **107/107 通过**。

**已完成（2026-12-03 当晚，用户临时改为「现在全流程执行」）**

1. ✅ 0.1.4 修复已推送 `main`，tag `v0.1.4` 已推送；随后 `a73e849` 给 CI 增加手动触发入口（不改包内源码）
2. ✅ Release `v0.1.4` 已创建；`published` 事件未触发 workflow，改用 `workflow_dispatch -f tag=v0.1.4` 手动重跑，CI 三资产齐全
3. ✅ 已读 Release 真实哈希并回填 `release-candidates.json` 与 `store-submission/candidates/com.mawen.dbxfs.json`
4. ✅ 已更新 PR #571 候选文件并回复复审；`automation/plugin-sources.json` 只追加一条、不整文件覆盖，恢复 `any-stories` 前一行缩进；PR 描述补仅 windows-x64、namespace 三处一致
5. CI 候选 sha256 `7781cef40b967160e17a03fb8475aecd694e45a0d6fcdb8cc331a3c6721914ee` / 34,442,478 字节，已三重核对

## 1. 推送到 GitHub

```bash
cd /f/Applications/DBX/dbx-fs-plugin
git push https://github.com/marvinwenyong/dbx-fs-plugin.git main:main
git push https://github.com/marvinwenyong/dbx-fs-plugin.git v0.1.4
```

> Gitee 镜像（可选）：在 Gitee 建公开仓 `workbuddy-projects/dbx-plugin-fs` 后
> `git remote add gitee git@gitee.com:workbuddy-projects/dbx-plugin-fs.git && git push gitee main`。
> 商店同步只认 GitHub，Gitee 仅作备份。

## 2. 打 Release（tag v0.1.4）

tag 推送后在 GitHub 网页 **Releases → Draft a new release**：

- Choose a tag: `v0.1.4`
- Title: `v0.1.4`
- Description 粘贴（或精简）`CHANGELOG.md` 的 0.1.4 段（务必包含两项新安全修复与 107 项测试证据）
- **Publish release**

发布后 workflow `Release DBX plugin` 自动跑：构建 → 82 项验收（源码 + 产物双模式）→ 生成候选清单 → 上传。
**必须确认 Release 页面出现 3 个资产**（缺一商店无法同步）：

| 资产 | 说明 |
|---|---|
| `com.mawen.dbxfs-0.1.4-windows-x64.dbxp` | 未签名候选包 |
| `com.mawen.dbxfs-0.1.4-windows-x64.artifact.json` | target/url/sha256/size |
| `release-candidates.json` | 商店同步器读取的候选清单（新结构：plugin 对象 + artifacts 数组） |

若 workflow 失败，先看 Actions 日志；最常见是验收测试或打包步骤，本地可复现：
`node tests/acceptance.cjs --exe`。

## 3. 提交 dbx-store 候选 PR（首次上架）

> 流程以官方文档《开发和提交 DBX 插件 → 提交官方商店的完整流程》与 dbx-store
> `scripts/validate.mjs` 校验规则为准（已逐条核对）。

**首次上架需要提交 3 个文件**，已备好可直接复制的现成文件在
`store-submission/` 目录（`publishers/mawen.json`、`candidates/com.mawen.dbxfs.json`、
`plugin-sources-entry.json`）。做法：fork [`t8y2/dbx-store`](https://github.com/t8y2/dbx-store)
后在网页上逐个 "Add file → Create new file" 创建（文件名和路径见各小节标题），
然后开 PR 到 `t8y2/dbx-store:main`。

**0.1.4 的 sha256 / size 已用 Release `v0.1.4` 的 CI 产物回填**：
`7781cef40b967160e17a03fb8475aecd694e45a0d6fcdb8cc331a3c6721914ee` / 34,442,478 字节。
已做三重核对（候选 JSON = Release `.artifact.json` = 下载包实算 sha256）。
0.1.3 的 CI 值 `6b46cc6c...` / `34439543` 字节仅作历史记录。

> 0.1.2 的提交已用 dbx-store 官方 `scripts/validate.mjs` 实跑验证：112 个插件元数据全部通过，
> 候选正确进入 `awaiting DBX Store signing` 状态。0.1.3 提交前同样要跑一遍。

### 3.1 `publishers/mawen.json`（发布者记录，首次必需）

validate.mjs 硬性要求：候选文件的 publisher 必须是已注册的发布者 id。

```json
{
  "id": "mawen",
  "name": "mawen",
  "status": "unverified"
}
```

### 3.2 `candidates/com.mawen.dbxfs.json`（版本候选）

**文件名必须与插件 id 一致。** 0.1.4 的 `sha256` 与 `size` 已填 Release CI 实际值
（与本地字节不同，**不能用本地值**）。
完整文件见 `store-submission/candidates/com.mawen.dbxfs.json`：

```json
{
  "schemaVersion": 1,
  "id": "com.mawen.dbxfs",
  "publisher": "mawen",
  "version": "0.1.4",
  "name": "DBX File System",
  "description": "Gives the DBX built-in AI assistant file capabilities inside an authorized directory: list directories, read files, search content, precise edits, delete. Three permission tiers, sensitive-file denylist, symlink escape protection, and an audit log.",
  "icon": "https://raw.githubusercontent.com/marvinwenyong/dbx-fs-plugin/v0.1.4/assets/plugin.svg",
  "tags": ["files", "developer-tools", "ai", "mcp", "productivity"],
  "permissions": [],
  "source": "https://github.com/marvinwenyong/dbx-fs-plugin/tree/v0.1.4",
  "homepage": "https://github.com/marvinwenyong/dbx-fs-plugin",
  "license": "MIT",
  "releaseNotes": "安全修复版（0.1.4）。修复敏感文件黑名单漏项（id_ecdsa/id_dsa/.netrc/.env-prod/.env_prod/credentials*）与 write_file 经悬空符号链接写出授权根；黑名单统一为 isDeniedName() 模式判定，写入用 lstat + 父目录 realpath + O_NOFOLLOW。验收测试 107 项，旧版反向验证 20 项 FAIL。",
  "localizations": {
    "zh-CN": {
      "name": "DBX 文件系统",
      "description": "给 DBX 内置 AI 助手授予授权目录内的文件能力：列目录、读文件、内容搜索、精确编辑、删除。三档权限模式、敏感文件黑名单、符号链接逃逸防护与审计日志。"
    }
  },
  "targets": [
    {
      "target": "windows-x64",
      "url": "https://github.com/marvinwenyong/dbx-fs-plugin/releases/download/v0.1.4/com.mawen.dbxfs-0.1.4-windows-x64.dbxp",
      "sha256": "7781cef40b967160e17a03fb8475aecd694e45a0d6fcdb8cc331a3c6721914ee",
      "size": 34442478
    }
  ]
}
```

### 3.3 `automation/plugin-sources.json`（注册自动同步，一次投入长期自动）

在 `plugins` 数组里加一条（保持 JSON 合法，注意逗号）：

```json
{
  "repository": "marvinwenyong/dbx-fs-plugin",
  "metadataPath": ".dbx-store.json",
  "autoUpdate": true
}
```

注册后，**以后每次发新 Release，商店同步器自动创建/更新候选 PR**，无需再手动提交候选文件。

### 3.4 PR 描述里写清（审核材料）

> 中英都可以——dbx-store 的校验脚本只检查 JSON 文件，PR 描述不校验语言，且仓库里
> 已有中文 PR 合并的先例。下面给中英对照版，中文列事实、英文给摘要，两个语种都照顾到。

```
Plugin: com.mawen.dbxfs v0.1.3 (DBX File System) — security fix release
Type: Native Sidecar plugin (single-file Node SEA backend, stdio-jsonl)

插件：com.mawen.dbxfs v0.1.3（DBX File System）— 安全修复版
类型：Native Sidecar 插件（Node SEA 单文件后端，stdio-jsonl）
能力：connection-provider（授权目录连接）+ mcp（8 个文件工具）
权限：无 host.* 权限（manifest permissions 为空）；文件访问范围完全由用户在
      连接配置里填写的授权根目录限定，越界拒绝
数据访问：仅访问用户显式授权的目录；realpath 校验防符号链接逃逸与 .. 穿越；
          敏感文件（.key/.pem/.pfx/.dbx.db/.env 及变体）拒读写；
          search 同样受这些约束（lstat 跳过符号链接 + realpath 边界 + 黑名单）；
          审计写 DBX_PLUGIN_DATA_DIR/audit.jsonl
网络访问：无（sidecar 不发起任何网络请求）
原生行为：后端为当前用户权限运行的可执行文件（非 OS 沙箱）；写/删工具需宿主
          人工确认，只读工具免确认；delete 拒绝授权根本身
验证：82 项验收测试（tests/acceptance.cjs）源码与打包产物双模式通过；
      新增 14 项 search 安全回归；用 0.1.2 旧源码反向验证可复现原缺陷；
      可复现构建（useCodeCache:false）
许可证：MIT（仓库已补 LICENSE 文件）

Summary (EN): Security fix. v0.1.2's `search` bypassed the sensitive-file denylist
and directory boundary (statSync followed symlinks, no guard call), exposing .env keys,
private keys and out-of-root link targets. v0.1.3 adds `searchSafe()`: lstat to skip
symlinks, realpath boundary check and denylist on every entry. Also: realpath on
authorized roots, refuse deleting the root itself, reject Windows NTFS alternate data
stream paths. MIT LICENSE added. Verification: 82 acceptance tests pass in both source
and packaged modes; the old build reproduces the defect, the new one closes it.
No host permissions, no network access. Reproducible build (useCodeCache:false).
```

### 3.6 复审回复模板（在 PR #571 里回复维护者）

```
感谢审查，三个问题都已修复，新版本 v0.1.3 已提交。

1) search 绕过黑名单与目录边界（P0）
根因：search 递归时对每个文件直接 statSync + readFileSync，未调用 guard()；
statSync 会跟随符号链接，因此根外目标内容也被读出。
修复：新增 searchSafe()，每个条目读取前执行
  lstat 跳过符号链接 → realpath 边界校验 → 敏感文件黑名单 → 大小上限；
目录入栈同样校验；文件名模式也不再返回敏感文件路径。
补充：.env 黑名单由 /\.env$/ 改为 /\.env(\.|$)/，覆盖 .env.local 等变体。
回归测试：新增 14 项（.env / server.pem / 文件符号链接 / 目录链接 / 文件名模式 /
Windows ADS / 根路径 realpath / delete 根保护）。
反向验证：用 v0.1.2 源码跑同一套测试有 10 项 FAIL，逐条复现你描述的现象；
v0.1.3 下 82/82 通过（源码与 SEA 产物双模式，0 SKIP）。

2) 补 MIT LICENSE：已加仓库根 LICENSE（标准 MIT 全文）。

3) release-candidates.json 结构
已改为 { plugin: { id, publisher, version, permissions }, artifacts: [...] }，
与 dbx-store scripts/sync-release-candidate.mjs 的断言一致；
新 Release v0.1.3 的资产将用新结构生成。

顺带加固（你建议的三项）：
- 授权根路径 realpath（根为符号链接时不再全量误拒）
- delete 拒绝授权根本身
- Windows ADS：本机实测 .env::$DATA 在 0.1.2 确实能读出内容，
  0.1.3 已在 guard() 与 searchSafe() 阻断盘符后的冒号语法

Release: v0.1.3（3 个资产，CI Node 22 构建）
候选哈希已按 Release 实际 artifact.json 填写。
```

### 3.6b 0.1.4 复审回复模板（覆盖上面 3.6 的 0.1.3 旧回复）

```
感谢复审。上一轮 P0（search 绕过黑名单与目录边界）确认已修好；本轮两个新缺陷已在 v0.1.4 修复。

1) 敏感文件黑名单漏项
实测可复现：id_ecdsa / id_dsa / .netrc / .env-prod / .env_prod 可被 read_file 与
search {content:true} 返回，safe_write 下 write_file 还能覆写 .env-prod。
根因：DENY_FILE 枚举个别名字，.env(\.|$) 也不覆盖 - / _ 变体。
修复：改为 isDeniedName() 按 basename 模式判定（id_* / .env* / .netrc* /
credentials* / 私钥证书后缀 / 凭据关键字），guard() 与 searchSafe() 共用同一函数。
回归：18 项读写拒绝对 + 3 项搜索断言。

2) write_file 经悬空符号链接写出授权根
实测可复现：根内 innocent-link.txt -> 根外不存在文件，safe_write 下写入成功并在根外创建 PWNED 文件。
根因：realpathSecure() 对不存在目标回退到最近存在的父目录，writeFileSync() 跟随最后一段链接。
修复：guard(write) 用 lstat 拒绝符号链接；resolveWriteTarget() 校验父目录 realpath 边界、
最后一段再 lstat；writeAllNoFollow() 用 O_NOFOLLOW|O_CREAT|O_WRONLY 打开，
edit_file 也走同一写入函数。overwrite/append 两种模式均补回归测试。

验证：82 → 107 项验收测试；用 v0.1.3 源码反向跑新测试 20 项 FAIL，
换回 v0.1.4 后 107/107 通过（源码模式；SEA 产物模式发布前复测）。
平台范围：当前仅 windows-x64，已在 PR 与 README 明确标注。
命名空间：插件 id com.mawen.dbxfs、publisher mawen、manifest 三处一致；
若 mawen 是发布者 ID，保持 unverified，不自行填 signingKeyId/verified。
合并冲突：automation/plugin-sources.json 只追加一条，不整文件覆盖 main 新增的 10 条 source，
并恢复 any-stories 前一行缩进。

Release: v0.1.4；候选哈希以 Release 上 release-candidates.json 的 CI 实际值为准。
```

### 3.5 提交后会发生什么

1. CI 校验候选文件；**保持红色 `open candidate(s) awaiting DBX Store signing` 是设计如此**（签名前故意阻断合并）
2. 维护者审核源码、manifest、权限、候选 SHA-256 与大小、原生行为
3. 审核通过后维护者运行受保护的 **Sign plugin PR candidates** workflow：下载候选包 → 校验字节 → DBX Store 仓库密钥 Ed25519 签名 → 回写 `plugins/com.mawen.dbxfs.json` 与 `catalog/index.json` 到同一个 PR
4. CI 变绿后维护者合并，插件进入官方目录

### 不能做（官方明令）

- 自行填写 `signingKeyId` 或 `verified: true`
- 在 PR 里放 `.dbxp` 二进制、插件完整源码副本、私钥或 Token
- 候选 URL 引用 `t8y2/dbx-store` 的 Release
- 手工编辑生成物 `plugins/*.json` / `catalog/index.json`

## 4. 审核通过后

1. 维护者运行签名 workflow → 合并 PR → 插件进入官方目录
2. 用户在 DBX 插件中心搜索 `DBX File System` 或 `com.mawen.dbxfs` 直接安装
3. 安装后仍需按 README §6.1 建连接 + 开「内置 AI 工具」开关（官方安装不改变这个前提）

## 5. 后续版本更新

1. 改代码 → 验收 → bump `manifest.json` 与 `backend/dbxfs.cjs` 的版本 → 更新 CHANGELOG
2. `git tag v0.1.4 && git push github v0.1.4` → 发 Release
3. workflow 自动构建上传；已注册 `autoUpdate: true` 的仓库由同步器自动建候选 PR
4. 等审核签名合并。**每次更新必须新版本号，已发布资产不可覆盖。**
