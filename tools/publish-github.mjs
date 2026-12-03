/**
 * 把本仓库发布到 GitHub：y1s2y3/dsh-floating-ball。
 *
 * 为什么不用 git push：本机（DSH 沙箱）里 git 的 schannel TLS 是坏的
 * （SEC_E_NO_CREDENTIALS），github.com:443 也不稳定；api.github.com 可以访问，
 * 所以走 GitHub API 的 Git Data API 推送整棵树、tag 和 release。
 *
 * 前置：
 *   gh auth login           # 需要 repo + workflow 权限
 *   git ls-files > .publish-files.txt
 *
 * 用法：
 *   node tools/publish-github.mjs            # 读仓库根目录的 .publish-files.txt
 *   node tools/publish-github.mjs <文件清单>  # 指定清单
 *
 * 幂等：重复运行会覆盖 main 分支、更新同 tag 的 release，不会重复建 tag。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const OWNER = 'y1s2y3'
const NAME = 'dsh-floating-ball'
const BRANCH = 'main'
const VERSION = 'v1.0.5'
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

const token = process.env.GH_TOKEN || (() => {
  try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim() } catch { return '' }
})()
if (!token) throw new Error('missing GH_TOKEN（先 gh auth login，或 export GH_TOKEN）')

const listFile = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, '.publish-files.txt')
if (!fs.existsSync(listFile)) throw new Error(`missing file list: ${listFile}（git ls-files > .publish-files.txt）`)

const api = async (method, endpoint, body) => {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'dsh-floating-ball-publish',
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  })
  const text = await res.text()
  let parsed = null
  try { parsed = text ? JSON.parse(text) : null } catch { parsed = text }
  return { status: res.status, body: parsed }
}
const must = async (method, endpoint, body) => {
  const result = await api(method, endpoint, body)
  if (result.status >= 300) {
    throw new Error(`${method} ${endpoint} -> ${result.status}: ${typeof result.body === 'string' ? result.body.slice(0, 300) : JSON.stringify(result.body).slice(0, 300)}`)
  }
  return result.body
}

const files = fs.readFileSync(listFile, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
console.log('files to publish:', files.length)

const repo = await must('GET', `/repos/${OWNER}/${NAME}`)
const branch = repo.default_branch || BRANCH
console.log('repo:', repo.full_name, '| default branch:', branch)

// 1) 空仓库先用 Contents API 落一个初始 commit（Git Data API 对空仓库的 blob 会报 409）
const refResult = await api('GET', `/repos/${OWNER}/${NAME}/git/ref/heads/${branch}`)
let refSha
if (refResult.status === 200) {
  refSha = refResult.body.object.sha
} else {
  console.log('repo has no ref yet; seeding an initial commit through the Contents API')
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  const seeded = await must('PUT', `/repos/${OWNER}/${NAME}/contents/README.md`, {
    message: 'chore: initial commit',
    content: Buffer.from(readme, 'utf8').toString('base64'),
    branch
  })
  refSha = seeded.commit.sha
}
console.log('base commit:', refSha)

// 2) blobs
const treeItems = []
for (const file of files) {
  const buffer = fs.readFileSync(path.join(ROOT, file))
  const blob = await must('POST', `/repos/${OWNER}/${NAME}/git/blobs`, {
    content: buffer.toString('base64'),
    encoding: 'base64'
  })
  treeItems.push({ path: file, mode: '100644', type: 'blob', sha: blob.sha })
}
console.log('blobs uploaded:', treeItems.length)

// 3) tree + commit
const tree = await must('POST', `/repos/${OWNER}/${NAME}/git/trees`, { tree: treeItems })
const commit = await must('POST', `/repos/${OWNER}/${NAME}/git/commits`, {
  message: `release: ${VERSION} — 开合过渡动效、运行中条目稳定排序、发送改纸飞机

- 开合面板改成窗口级淡入淡出：窗口先变全透明、在不可见状态下换尺寸，再整体淡入
  （开 150ms；关 110ms + 130ms），消掉透明分层窗口 resize 的单帧闪；状态轮询在动画
  期间不再抢写 Window.Opacity（否则会把淡入掐断）
- “运行中”条目每轮只分配一次显示槽位（idle 释放），输出过程中不再按“最后活动时间”
  来回跳；新一轮开始时排到最上面
- 发送按钮由“↑”文字改成矢量纸飞机图标（Path 绘制，不依赖字体），宿主文案保留为无障碍名称
- 版本 1.0.5` ,
  tree: tree.sha,
  parents: [refSha]
})
console.log('commit:', commit.sha)

// 4) 移动分支
await must('PATCH', `/repos/${OWNER}/${NAME}/git/refs/heads/${branch}`, { sha: commit.sha, force: true })
console.log('branch', branch, '->', commit.sha)

// 5) annotated tag（已存在则复用）
const tagRef = await api('GET', `/repos/${OWNER}/${NAME}/git/ref/tags/${VERSION}`)
if (tagRef.status === 200) {
  console.log('tag already exists:', VERSION, tagRef.body.object.sha)
} else {
  const tagObject = await must('POST', `/repos/${OWNER}/${NAME}/git/tags`, {
    tag: VERSION,
    message: `dsh-floating-ball ${VERSION}：开合过渡动效 + 运行中条目稳定排序 + 纸飞机发送图标`,
    object: commit.sha,
    type: 'commit'
  })
  await must('POST', `/repos/${OWNER}/${NAME}/git/refs`, { ref: `refs/tags/${VERSION}`, sha: tagObject.sha })
  console.log('tag created:', VERSION, tagObject.sha)
}

// 6) release（存在则更新说明）
const releaseBody = [
  '**非官方 · 社区自制**（与 DeepSeek / DeepSeek Harness 官方无关）。',
  '',
  'Windows 置顶悬浮球：所有会话的整体状态一眼可见 —— 几个在跑、谁在等你、有没有出错；**只要有会话在输出，',
  '球就是蓝色并缓慢呼吸，安静下来就是跑完了**。展开面板后每条会话自带输入框与卡片，可以直接在球上回话、',
  '批准、答问题、开新会话。',
  '',
  '### 本版新增（v1.0.4 → v1.0.5）',
  '- **开合面板的过渡动效**：窗口先变全透明，在不可见状态下换尺寸，再整体淡入（开 150ms；关 110ms + 130ms）。',
  '  这同时消掉了透明分层窗口 resize 时那一下“闪”——之前靠在窗口内部切显示/隐藏来盖，压不住那一帧。',
  '- **“运行中”条目不再来回跳**：宿主原本按“最后活动时间”排序，流式输出时每几百毫秒就换位；',
  '  现在每一轮只在开始时分一个显示槽位（轮结束才释放），“运行中”分组按槽位排——新一轮排到最上面，',
  '  输出过程中保持不动。',
  '- **发送按钮改成纸飞机图标**：矢量绘制、不依赖字体，悬停/禁用跟着按钮变淡；原来的“↑”文案保留为无障碍名称。',
  '',
  '### v1.0.4 修复（历史）',
  '- **修「球被其他应用挡住」**：Windows 的“置顶”是置顶带（band）而不是一个属性 —— 窗口可以保住',
  '  `WS_EX_TOPMOST` 位却掉出带里，这时它就是个普通窗口，会被最大化窗口盖住，而且不会自己回来。',
  '  v2 重写时丢了上游引擎的补救逻辑，本次加回：每次改窗口扩展样式后立刻 `SetWindowPos(HWND_TOPMOST)`，',
  '  外加 0.7 秒 z 序看门狗（只在“可见且非置顶的窗口”压在球上方时才拉回，不跟别的置顶窗互抢；',
  '  开面板/关面板/拖动前后也会先重设一次），',
  '  修复时往 `ball-v2.log` 写一行 `topmost band lost ... re-asserted`。',
  '- **开合/拖动前先重设置顶，看门狗 0.7 秒**：丢带后的修复不再延迟一秒才跳回来（延迟修复本身会被看成“闪一下”）。',
  '- **部署链路**：宿主每次拉起球都重新物化脚本（此前只在插件挂载时物化一次并缓存路径，',
  '  “改脚本 → 重启球”实际跑的还是旧脚本）；`deploy.mjs` 支持 v2 脚本，并按 sha1 核对运行目录里的内容。',
  '- **边界**：别的置顶窗口（任务管理器置顶、部分播放器小窗等）仍可在球上方；全屏独占（游戏 / PPT 放映）',
  '  与 UAC 安全桌面会盖住任何置顶窗，这是系统行为，看门狗不参与。',
  '',
  '### 历史版本（v1.0.0 → v1.0.3）',
  '- 包名定为 `dsh-floating-ball`（与仓库同名），`dsh plugin add github:y1s2y3/dsh-floating-ball` 一条命令可用',
  '- 新宿主 + 新面板转生产（engine v2 默认，`engine: upstream` 仅作回滚）；面板待审批胶囊、按内容自适应高度、发送 / 审批 / 多题作答 / 新会话',
  '- 球：悬停鲸鱼游动、点击手光标、待审批橙色、开关面板交叉淡入、拖动流畅度对齐原版',
  '- 修复：首次点击被吞、点击输入框导致球进程重启、球上发送 target 为空被静默丢弃、启动位置偏移 / 半屏出界',
  '- 合规：上游 MIT 归属与衍生版权齐全、README 隐私说明、日志不再记录消息正文',
  '',
  '### 安装',
  '在 DSH Desktop 内置终端里：',
  '```',
  'dsh plugin --profile desktop add github:y1s2y3/dsh-floating-ball',
  '```',
  '装完重启 DSH Desktop。Windows 专用（PowerShell + WPF），无额外进程依赖。',
  '',
  '### 说明',
  '- 图标为原创鲸鱼轮廓，不是 DeepSeek 商标图形；「非官方」标注见 README。',
  '- 旧版回滚：Profile 的 `session-ball` 配置加一行 `engine: upstream`，重启即可。'
].join('\n')
const existingRelease = await api('GET', `/repos/${OWNER}/${NAME}/releases/tags/${VERSION}`)
let release
if (existingRelease.status === 200) {
  release = await must('PATCH', `/repos/${OWNER}/${NAME}/releases/${existingRelease.body.id}`, {
    name: `${VERSION} · 过渡动效 / 运行中稳定排序 / 纸飞机发送图标`,
    body: releaseBody
  })
  console.log('release updated:', release.html_url)
} else {
  release = await must('POST', `/repos/${OWNER}/${NAME}/releases`, {
    tag_name: VERSION,
    name: `${VERSION} · 过渡动效 / 运行中稳定排序 / 纸飞机发送图标`,
    body: releaseBody,
    draft: false,
    prerelease: false
  })
  console.log('release created:', release.html_url)
}

// 7) 仓库描述 + topics
await must('PATCH', `/repos/${OWNER}/${NAME}`, {
  description: '非官方 DSH 悬浮球（Windows 置顶）：任务跑完没有，一眼就知道。dsh-session-ball-plugin · 非官方社区自制',
  has_issues: true,
  has_wiki: false,
  has_projects: false
})
await must('PUT', `/repos/${OWNER}/${NAME}/topics`, {
  names: ['dsh', 'dsh-plugin', 'deepseek-harness', 'floating-ball', 'windows', 'wpf', 'overlay', 'desktop']
})
console.log('repo description + topics updated')

// 8) 校验
const remoteTree = await must('GET', `/repos/${OWNER}/${NAME}/git/trees/${branch}?recursive=1`)
const remoteFiles = remoteTree.tree.filter((item) => item.type === 'blob').map((item) => item.path).sort()
const localFiles = [...files].sort()
const missing = localFiles.filter((file) => !remoteFiles.includes(file))
const extra = remoteFiles.filter((file) => !localFiles.includes(file))
console.log('remote files:', remoteFiles.length, '| local:', localFiles.length)
console.log('missing on remote:', missing.length ? missing : 'none')
console.log('extra on remote:', extra.length ? extra : 'none')
const remoteRef = await must('GET', `/repos/${OWNER}/${NAME}/git/ref/heads/${branch}`)
console.log('remote head:', remoteRef.object.sha, '| matches pushed commit:', remoteRef.object.sha === commit.sha)
