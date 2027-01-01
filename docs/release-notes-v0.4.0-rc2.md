# v0.4.0-rc2（发布演练用，验证后删除）

本文件只用于验证 `softprops/action-gh-release@v3.1.1` 的真实发布路径：

- tag 打在 main 的 commit 上（不是分支外的 commit）
- 显式传 `tag_name` / `target_commitish` / `body_path`
- 演练 commit 不改动 `.github/workflows/` 下的任何文件

## 变更内容

与 v0.4.0 相同的代码，仅多出本文件（用于满足 `body_path`）。
