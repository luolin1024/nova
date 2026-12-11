// 容量基准合成库生成器（REBUILD-PLAN §3 阶段 0；verify/bench 专用，零源码依赖）
// 真实分布：长尾长度（对数正态 200B..20KB）、中文正文、frontmatter、代码块/行内代码干扰（库的
// 解析口径：代码块内 [[..]] 与 #标签 不入库）、wiki 双链长尾（均值 ~10 条/篇，5% 悬空共享名池）。
//
// 用法：node gen.mjs --out <库根目录> --docs 100000 [--workers 8] [--seed 42]
// 进度行：`gen <done>/<total>`；结束行：`gen done files=<n> bytes=<b> links≈<n> secs=<s>`
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const TOP_DIRS = 40
const SUB_DIRS = 5
const DANGLING_POOL = 1000
const HUB_FRAC = 0.001 // 1M 档 hub 池 = 1000 篇；100k 档 = 100 篇

// ---- 词料（含检索常见词：系统/数据/网络/设计/学习/项目/时间/方法） ----
const VOCAB = ['知识', '管理', '系统', '数据', '网络', '学习', '设计', '项目', '时间', '方法',
  '记忆', '结构', '逻辑', '模式', '框架', '流程', '工具', '文档', '记录', '思考', '问题', '答案',
  '案例', '模型', '分析', '报告', '计划', '目标', '任务', '执行', '检查', '回顾', '反馈', '迭代',
  '优化', '性能', '安全', '权限', '存储', '索引', '搜索', '图谱', '链接', '标签', '笔记', '摘录',
  '引用', '批注', '版本', '历史', '同步', '备份', '恢复', '迁移', '部署', '运维', '监控', '告警',
  '日志', '指标', '基准', '测试', '验证', '审查', '评审', '协作', '沟通', '会议', '决策', '裁定',
  '规则', '纪律', '标准', '规范', '模板', '示例', '教程', '指南', '手册', '参考', '附录', '摘要',
  '结论', '建议', '推论', '假设', '实验', '观察', '证据', '系统', '数据']
const TAGS = ['方法论', '周记', '待办', '读书', '代码', '架构', '复盘', '随想', '整理', '摘抄',
  '研究', '计划', '会议', '决策', '实验', '清单', '草稿', '定稿', '索引', '图谱']
const TPL = [
  (a, b, c) => `在${a}的实践中，${b}往往决定${c}的上限。`,
  (a, b, c) => `把${a}拆成可验证的小步骤，是${b}转向${c}的第一步。`,
  (a, b, c) => `如果没有${a}，${b}与${c}就会退化为口头约定。`,
  (a, b, c) => `复盘时先看${a}的偏差，再看${b}与${c}的联动。`,
  (a, b, c) => `${a}的边界条件一旦变化，${b}和${c}都要重新校准。`,
  (a, b, c) => `多数关于${a}的争论，本质是${b}与${c}的优先级之争。`,
  (a, b, c) => `记录${a}的目的是让${b}对${c}可追溯。`,
  (a, b, c) => `一套稳定的${a}流程，胜过十次临时的${b}突击。`,
  (a, b, c) => `${a}要可证伪：拿${b}的实测对照${c}的红线。`,
  (a, b, c) => `当${a}与${b}冲突时，先冻结${c}再谈取舍。`,
  (a, b, c) => `把${a}写下来，${b}才可能沉淀为${c}。`,
  (a, b, c) => `${a}的渐进披露依赖${b}与${c}的分档。`,
]
const CODE_LANGS = ['rust', 'python', 'ts', 'sql']

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
// 近似高斯：3 个均匀和
const gauss = r => (r() + r() + r()) / 3 - 0.5

function docPath(id) {
  const top = id % TOP_DIRS
  const sub = Math.floor(id / TOP_DIRS) % SUB_DIRS
  return { dir: path.posix.join(`领域-${String(top).padStart(2, '0')}`, `子域-${sub}`) }
}
function titleOf(id, r) {
  return `${VOCAB[Math.floor(r() * VOCAB.length)]}${VOCAB[Math.floor(r() * VOCAB.length)]}-${id}`
}
// 长尾链接数：均值 ~10.6 条/篇（50% 3–6、35% 8–14、15% 20–40）
function linkCount(r) {
  const x = r()
  if (x < 0.5) return 3 + Math.floor(r() * 4)
  if (x < 0.85) return 8 + Math.floor(r() * 7)
  return 20 + Math.floor(r() * 21)
}

function renderDoc(id, total, seedBase) {
  const r = mulberry32(seedBase + id * 2654435761)
  const title = titleOf(id, r)
  // 长尾长度：中位 ~1.5KB，钳 200B..20KB
  const targetBytes = Math.min(20000, Math.max(200, Math.round(1500 * Math.exp(gauss(r) * 2.0))))
  const { dir } = docPath(id)

  const parts = []
  if (r() < 0.7) {
    parts.push('---',
      `title: ${title}`,
      `tags: [${TAGS[Math.floor(r() * TAGS.length)]}, ${TAGS[Math.floor(r() * TAGS.length)]}]`,
      `status: ${r() < 0.8 ? 'published' : 'draft'}`,
      `created: 2026-${String(1 + Math.floor(r() * 12)).padStart(2, '0')}-${String(1 + Math.floor(r() * 28)).padStart(2, '0')}`,
      '---', '')
  }
  parts.push(`# ${title}`, '')

  // 双链目标：2% 悬空（共享名池 500）、50% hub（幂律头部）、48% 均匀；id 只采一次，
  // 标题必须复现目标文件的真实标题（titleOf(id) 以同一 seed 公式派生）
  const hubN = Math.max(100, Math.round(total * HUB_FRAC))
  const titleById = id => titleOf(id, mulberry32(seedBase + id * 2654435761))
  const pickTarget = () => {
    const x = r()
    if (x < 0.02) return `悬空-${Math.floor(r() * DANGLING_POOL)}`
    let tid = Math.floor(r() * (x < 0.55 ? hubN : total))
    if (tid === id && total > 1) tid = (tid + 1) % total // 自链不成边，换目标
    return titleById(tid)
  }
  const links = Array.from({ length: linkCount(r) }, pickTarget)

  let li = 0
  const nextLink = () => (li < links.length ? `[[${links[li++]}]]` : `[[${links[links.length - 1]}]]`)
  let budget = targetBytes
  while (budget > 0) {
    const para = []
    const sentences = 2 + Math.floor(r() * 7)
    for (let s = 0; s < sentences; s++) {
      const t = TPL[Math.floor(r() * TPL.length)]
      para.push(t(VOCAB[Math.floor(r() * VOCAB.length)], VOCAB[Math.floor(r() * VOCAB.length)], VOCAB[Math.floor(r() * VOCAB.length)]))
    }
    // 相关段落塞双链
    if (r() < 0.8 && li < links.length) {
      const group = links.slice(li, li + 1 + Math.floor(r() * 4))
      li += group.length
      para.push(`相关：${group.map(t => `[[${t}]]`).join('、')}。`)
    }
    // 代码块干扰：库的解析口径应忽略其中 [[..]] 与 #标签
    if (r() < 0.25) {
      const lang = CODE_LANGS[Math.floor(r() * CODE_LANGS.length)]
      para.push('', '```' + lang, `// bench noise ${id}`, `let x = ${Math.floor(r() * 100)}; // [[代码内-${Math.floor(r() * 1000)}]]`,
        `# 代码标签-${Math.floor(r() * 100)}`, '```', `行内代码 \`[[行内-${Math.floor(r() * 1000)}]]\` 不应成边。`)
    }
    const chunk = para.join('\n') + '\n\n'
    parts.push(chunk)
    budget -= chunk.length
  }
  // 预算耗尽也要把剩余双链写完：边数目标（10.6 条/篇）优先于长度分布
  if (li < links.length) parts.push(`相关：${links.slice(li).map(t => `[[${t}]]`).join('、')}。`, '')
  return { rel: path.posix.join(dir, `${title}.md`), body: parts.join('\n') }
}

if (isMainThread) {
  const arg = (k, d) => {
    const i = process.argv.indexOf(`--${k}`)
    return i > 0 ? process.argv[i + 1] : d
  }
  const out = arg('out', 'C:/nova-bench-1209/vault')
  const docs = Number(arg('docs', 100000))
  const workers = Math.min(Number(arg('workers', 8)), 16)
  const seed = Number(arg('seed', 42))
  const t0 = performance.now()
  fs.mkdirSync(out, { recursive: true })
  for (let t = 0; t < TOP_DIRS; t++) for (let s = 0; s < SUB_DIRS; s++) {
    fs.mkdirSync(path.join(out, `领域-${String(t).padStart(2, '0')}`, `子域-${s}`), { recursive: true })
  }
  let done = 0, bytes = 0, lastTick = done
  const per = Math.ceil(docs / workers)
  const workersRun = []
  for (let w = 0; w < workers; w++) {
    const lo = w * per, hi = Math.min(docs, (w + 1) * per)
    if (lo >= hi) break
    workersRun.push(new Promise(resolve => {
      const wk = new Worker(new URL(import.meta.url), { workerData: { out, lo, hi, total: docs, seed } })
      wk.on('message', m => {
        done += m.n; bytes += m.bytes // worker 两侧都发增量（ticks 与收尾差值）
        if (done - lastTick >= 10000) { lastTick = done; console.log(`gen ${done}/${docs}`) }
      })
      wk.on('exit', resolve)
    }))
  }
  await Promise.all(workersRun)
  const secs = (performance.now() - t0) / 1000
  const links = Math.round(docs * 10.6)
  console.log(`gen done files=${done} bytes=${bytes} links≈${links} secs=${secs.toFixed(1)} rate=${Math.round(done / secs)}/s`)
} else {
  const { out, lo, hi, total, seed } = workerData
  fs.mkdirSync(out, { recursive: true })
  let n = 0, bytes = 0, tickN = 0, tickBytes = 0
  for (let id = lo; id < hi; id++) {
    const { rel, body } = renderDoc(id, total, seed)
    fs.writeFileSync(path.join(out, rel), body)
    n++; bytes += body.length
    if (n % 5000 === 0) { parentPort.postMessage({ n: 5000, bytes: bytes - tickBytes }); tickN = n; tickBytes = bytes }
  }
  parentPort.postMessage({ n: n - tickN, bytes: bytes - tickBytes })
}
