# rc-preflight-test（预检步骤演练用，验证后删除）

本文件用于在真实 release run 里验证 `Release preflight` 步骤：

- tag 输入有效
- tag 在远端存在
- release notes 文件存在
- 目标 commit 与默认分支的 `.github/workflows/` 一致（否则 GitHub 会 403）

演练 tag 不匹配 `v*`，所以推 tag 不会触发 tag-push 分支，只走 dispatch 一条路径。
