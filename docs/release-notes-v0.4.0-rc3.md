# v0.4.0-rc3（tag push 路径 + 预检演练用，验证后删除）

本文件用于验证「推 tag」这条主路径在新版 `release.yml` 下的完整行为：

- 预检步骤的 `HECATE_TAG` 取 `github.ref_name`（就是被推的 tag）
- 预检步骤的 `HECATE_REF` 取被 tag 的 commit（`github.sha`）
- `tag_name` / `body_path` 同样跟着这个 tag 走

演练 commit 不改动 `.github/workflows/` 下的任何文件。
