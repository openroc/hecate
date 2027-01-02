# 发布流程

本文记录 `hecate-app` 的发布链路：两条触发路径、发布前置检查、`403` 的成因与规避方式，
以及每次发布前后要做的事。英文版见 [release-process.md](release-process.md)。

## 两条触发路径

工作流文件：`.github/workflows/release.yml`，发布 action：`softprops/action-gh-release@v3.1.1`。

| 路径 | 触发方式 | `tag_name` 来源 | 何时用 |
| --- | --- | --- | --- |
| tag push（主路径） | `git push origin v<版本>` | `github.ref_name`（就是那个 tag） | 正常发版 |
| 手动 dispatch | Actions 页面手动 Run workflow | `inputs.tag`（**必填**） | 同一 tag 需要重跑、或补发附件 |

两个上传步骤都显式传 `tag_name` / `target_commitish` / `body_path`：

```yaml
tag_name: ${{ inputs.tag || github.ref_name }}
target_commitish: ${{ github.sha }}
body_path: docs/release-notes-${{ inputs.tag || github.ref_name }}.md
```

> `tag_name` 的默认值只在 tag push 时成立。从分支 push 或手动 dispatch 触发时默认值是分支名
> （如 `main`），会创建出以分支命名的 Release，所以必须显式指定。

`concurrency` 按 tag 串行：tag push 与手动 dispatch 可能同时指向同一个 tag，
并发时两个 run 会同时去建/改同一个 Release，附件上传会互相覆盖。

## 发布前置检查

`scripts/release-preflight.js` 在构建之前跑（`release.yml` 的 `Release preflight` 步骤），
检查项与 action 实际使用的参数严格一致：

1. **tag 有效**：不为空，且不能等于默认分支名（dispatch 留空会退化成 `main`）
2. **tag 在远端存在**：`refs/tags/<tag>` 必须已推送
3. **release notes 存在**：`docs/release-notes-<tag>.md`（`body_path` 指向它）
4. **workflow 文件一致**：目标 commit 与默认分支的 `.github/workflows/` 目录必须一致（见下）

第 4 项对应 GitHub 的一个隐含限制：create-release 端点在 `target_commitish` 指向的 commit
相对默认分支改动了 `.github/workflows/` 下的文件时，要求调用方持有 `workflows` 写权限；
而工作流里的 `GITHUB_TOKEN` 永远拿不到该权限，于是发布会以
`403 "Resource not accessible by integration"` 收场，报错完全看不出原因。

**这条约束的实际含义**：改动过 `.github/workflows/` 之后，后续发布的 tag 必须打在
「workflow 文件与默认分支当前内容一致」的 commit 上。tag 打在包含该改动的 main tip 上即可；
如果之后 main 又改了 workflow，而 tag 仍指在旧 commit 上，就会撞回 403。

本地可以单独跑预检：

```bash
node scripts/release-preflight.js --event push --tag v0.4.0 --ref origin/main --default-branch main
```

## 发布步骤

1. 改 `package.json` 的 `version`
2. 写 `docs/release-notes-<tag>.md`（文件名必须与 tag 完全一致）
3. 提交并推 `main`，等 CI 门槛（`ci.yml`）全绿
4. 打 tag 并推：`git tag -a v<版本> -m "..." && git push origin v<版本>`
5. 等 `Release` 工作流跑完（windows + macos 两条腿，约 8~12 分钟）
6. 核对 Release：非 draft、正文来自 notes 文件、附件齐全
7. 有演练产物的话按顺序清理（见下）

## 产物清单

一次完整发布有 7 个附件：

| 产物 | 来源 |
| --- | --- |
| `hecate-app-Setup-<版本>.exe` | windows |
| `hecate-app-Setup-<版本>.exe.blockmap` | windows |
| `latest.yml` | windows（electron-builder 自动生成） |
| `hecate-app-<版本>.dmg` | macOS x64 |
| `hecate-app-<版本>.dmg.blockmap` | macOS x64 |
| `hecate-app-<版本>-arm64.dmg` | macOS arm64 |
| `hecate-app-<版本>-arm64.dmg.blockmap` | macOS arm64 |

`macos-latest` 是 Apple Silicon runner，只写 `--mac` 只会出 arm64，所以构建参数固定为
`--mac --x64 --arm64`。

## 权限

发布工作流用自带的 `GITHUB_TOKEN`（`permissions: contents: write`）。
本地用 `gh` 做校验、预建 Release 或手动 dispatch 时，用的是本机 PAT：
需要 `repo`（读写 Release）与 `workflow`（触发工作流）权限；细粒度 PAT 需要
`Contents: Read and write` + `Actions: Read and write`。

## 演练怎么做

演练要验证的是「tag 落在 main 上 + `action-gh-release@v3.1.1` 的 create 路径」，
不要为了「不公开发布」去改 `release.yml` 加 `draft: true`——那会让演练 commit 改动
workflow 文件，直接触发上面那条 403 限制。

推荐做法：

1. 在 main 上加一个 `docs/release-notes-<演练tag>.md`，推 main
2. 打一个**不匹配 `v*`** 的演练 tag（例如 `rc-preflight-test`），推远端
   —— 不匹配 `v*` 就不会触发 tag push 分支，只走 dispatch 一条路径
3. 手动 dispatch `Release`，`inputs.tag` 填演练 tag
4. 核对 Release 创建成功（`target_commitish` = 目标 commit、正文来自 notes、附件齐全）
5. 清理：删 Release → 删远端 tag → 删本地 tag → 删掉演练用的 notes 并提交

演练会在 main 历史里留下「加 notes / 删 notes」两个 commit；想彻底无痕需要改写历史，
一般不值得。
