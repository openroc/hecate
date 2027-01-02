'use strict'
// 发布前置检查：在跑构建之前拦住那些「跑到最后一步才失败」的发布。
//
// 背景（2027-01-01 演练踩到的坑）：
//   GitHub 的 create-release 端点有一个隐含限制 —— 若 target_commitish 指向的 commit
//   相对默认分支改动了 .github/workflows/ 下的文件，调用方必须持有 workflows 写权限；
//   而工作流里的 GITHUB_TOKEN 永远拿不到这个权限，于是发布会以
//   403 "Resource not accessible by integration" 收场，且报错完全看不出原因。
//
// 这里检查的判据与 release.yml 实际传给 action 的参数严格一致：
//   tag_name        = ${{ inputs.tag || github.ref_name }}
//   target_commitish= ${{ github.sha }}
//   body_path       = docs/release-notes-<tag>.md
// 因此默认分支用 github.event.repository.default_branch 取，不硬编码 main。
//
// 用法（CI 里）：
//   HECATE_EVENT=push HECATE_TAG=v0.4.1 HECATE_REF=<sha> HECATE_DEFAULT_BRANCH=main \
//     node scripts/release-preflight.js
// 本地手工验证：
//   node scripts/release-preflight.js --event push --tag v0.4.0 --ref origin/main

const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const WORKFLOWS_DIR = '.github/workflows'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1]
  return fallback
}

const cfg = {
  event: arg('event', process.env.HECATE_EVENT || '').trim(),
  tag: arg('tag', process.env.HECATE_TAG || '').trim(),
  ref: arg('ref', process.env.HECATE_REF || '').trim(),
  defaultBranch: arg('default-branch', process.env.HECATE_DEFAULT_BRANCH || '').trim(),
}

const results = []
function check(name, fn) {
  let ok
  let message
  try {
    const r = fn()
    ok = r === true || (r && r.ok !== false)
    message = r && r.message ? r.message : ''
  } catch (err) {
    ok = false
    message = (err && err.message) || String(err)
  }
  results.push({ name, ok, message })
  console.log(`[预检] ${ok ? 'PASS' : 'FAIL'} ${name}${message ? ` —— ${message}` : ''}`)
  return ok
}

function git(args, opts) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(opts || {}),
  })
}

function gitStatus(args) {
  try {
    git(args)
    return 0
  } catch (err) {
    // execFileSync 抛错时 status 在 err.status 上
    return typeof err.status === 'number' ? err.status : 1
  }
}

console.log('[预检] 发布前置检查')
console.log(`[预检] event=${cfg.event || '(未指定)'} tag=${cfg.tag || '(空)'} ref=${cfg.ref || '(未指定)'} default_branch=${cfg.defaultBranch || '(未指定)'}`)

// 1) tag 必须存在，且不能是分支名
check('tag 输入有效（不为空、不是默认分支名）', () => {
  if (!cfg.tag) {
    if (cfg.event === 'workflow_dispatch') {
      return {
        ok: false,
        message:
          'workflow_dispatch 必须填写 tag 输入：留空时 tag_name 会退化成触发分支名（如 main），会创建出错误的 Release。',
      }
    }
    return { ok: false, message: 'tag 为空，无法确定要发布的版本。' }
  }
  if (cfg.defaultBranch && cfg.tag === cfg.defaultBranch) {
    return {
      ok: false,
      message: `tag 填成了分支名 "${cfg.tag}"，会发布出一个以分支命名的 Release。`,
    }
  }
  return { ok: true, message: `tag=${cfg.tag}` }
})

// 2) tag 必须在远端存在
check('tag 在远端存在（refs/tags/<tag>）', () => {
  if (!cfg.tag) return { ok: false, message: 'tag 为空，跳过。' }
  const code = gitStatus(['ls-remote', '--refs', '--exit-code', 'origin', `refs/tags/${cfg.tag}`])
  if (code === 0) return { ok: true, message: `refs/tags/${cfg.tag}` }
  if (code === 2) {
    return {
      ok: false,
      message: `远端没有 refs/tags/${cfg.tag}。请先打 tag 并 push，否则发布时会被凭空造出一个 tag。`,
    }
  }
  return { ok: false, message: `查询远端 tag 失败（git ls-remote 退出码 ${code}），无法确认 tag 是否存在。` }
})

// 3) release notes 必须存在（body_path 指向它）
check('release notes 文件存在', () => {
  if (!cfg.tag) return { ok: false, message: 'tag 为空，跳过。' }
  const notes = path.join('docs', `release-notes-${cfg.tag}.md`)
  if (!fs.existsSync(notes)) {
    return {
      ok: false,
      message: `缺少 ${notes}：release.yml 的 body_path 指向它，缺失会让发布正文为空或步骤失败。`,
    }
  }
  return { ok: true, message: notes }
})

// 4) target commit 与默认分支的 .github/workflows/ 必须一致
//    （不一致 = GitHub create-release 会 403）
check(`target commit 与默认分支的 ${WORKFLOWS_DIR}/ 一致（否则会 403）`, () => {
  if (!cfg.ref) return { ok: false, message: '未提供 target commit（ref），无法检查。' }
  if (!cfg.defaultBranch) return { ok: false, message: '未提供默认分支名，无法检查。' }

  const refCommit = gitStatus(['cat-file', '-e', `${cfg.ref}^{commit}`])
  if (refCommit !== 0) {
    return { ok: false, message: `本地找不到 commit ${cfg.ref}（checkout 是否是浅克隆？）` }
  }

  // 基线分支：checkout 可能是 tag（detached），origin/<默认分支> 不一定存在
  if (gitStatus(['rev-parse', '--verify', '--quiet', `origin/${cfg.defaultBranch}`]) !== 0) {
    const fetchCode = gitStatus(['fetch', '--no-tags', '--quiet', 'origin', cfg.defaultBranch])
    if (gitStatus(['rev-parse', '--verify', '--quiet', `origin/${cfg.defaultBranch}`]) !== 0) {
      return {
        ok: false,
        message: `取不到基线 origin/${cfg.defaultBranch}（git fetch 退出码 ${fetchCode}），无法判定 workflow 文件是否一致。`,
      }
    }
  }

  const diffCode = gitStatus(['diff', '--quiet', cfg.ref, `origin/${cfg.defaultBranch}`, '--', WORKFLOWS_DIR])
  if (diffCode === 0) {
    return { ok: true, message: `${cfg.ref} 与 origin/${cfg.defaultBranch} 的 workflow 文件一致` }
  }
  if (diffCode === 1) {
    return {
      ok: false,
      message:
        `${cfg.ref} 相对 origin/${cfg.defaultBranch} 改动了 ${WORKFLOWS_DIR}/ 下的文件。` +
        'GitHub 的 create-release 端点对这种情况要求调用方持有 workflows 写权限，' +
        '而工作流的 GITHUB_TOKEN 永远拿不到该权限，发布会以 403 "Resource not accessible by integration" 失败。' +
        '处理方式：把 tag 打在 workflow 文件与默认分支一致（或已合并进默认分支）的 commit 上。',
    }
  }
  return { ok: false, message: `比较 workflow 文件时 git diff 退出码 ${diffCode}，无法判定。` }
})

const failed = results.filter(r => !r.ok)
if (failed.length) {
  console.log(`[预检] 未通过 ${failed.length}/${results.length} 项，停止发布。`)
  process.exit(1)
}
console.log(`[预检] 全部通过（${results.length}/${results.length}）`)
