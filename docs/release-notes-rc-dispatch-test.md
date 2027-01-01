# rc-dispatch-test（workflow_dispatch 路径演练用，验证后删除）

本文件用于验证 `workflow_dispatch` + `inputs.tag` 的发布路径：

- `tag_name: ${{ inputs.tag || github.ref_name }}` 在 dispatch 时取到的是手动输入的 tag
- `body_path: docs/release-notes-${{ inputs.tag || github.ref_name }}.md` 同样跟着输入的 tag 走
- `target_commitish: ${{ github.sha }}` 指向 dispatch 所在分支的 tip

演练用 tag 不匹配 `v*`，因此推 tag 不会触发 tag-push 分支，只走 dispatch 一条路径。
