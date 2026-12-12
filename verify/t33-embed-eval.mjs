// T-33 embedding 模型质量对标（口语化语义桥接）：
// 用生产管线（nova-core sidecar 的 open_vault → ai_index → ai_retrieve，即 FTS+向量 RRF 混合检索）
// 对同一评测库跑多个向量模型配置，产出 hit@k / MRR 原始数据。
//
// 用法：
//   node verify/t33-embed-eval.mjs --model local   # 内置本地 bge-small-zh-v1.5-int8（产品默认端点）
//   node verify/t33-embed-eval.mjs --model fp32    # bge-small-zh-v1.5 FP32（verify/t33-embed-server.py 提供）
//   node verify/t33-embed-eval.mjs --model e5      # multilingual-e5-small int8（同上，产品远端路径不带 e5 前缀）
//   node verify/t33-embed-eval.mjs --aggregate     # 汇总 results/*.json → summary.json + 终端表格
//
// 产物：verify/run-t33-1212/results/<model>.json（逐查询 top-10 命中）；重库/venv/模型在
// %LOCALAPPDATA%/Temp/navo-target-t33-1212（批次收官即清）。
import { spawnSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const TEMP = path.join(process.env.LOCALAPPDATA, 'Temp', 'navo-target-t33-1212')
const VAULT = path.join(TEMP, 'vault')
const HOME = path.join(TEMP, 'home')
const MODELS = path.join(TEMP, 'models')
const RESULTS = path.join(ROOT, 'verify', 'run-t33-1212', 'results')
const EXE = path.join(ROOT, 'app', 'src-tauri', 'target', 'release', 'nova-core.exe')
const SAMPLE = path.join(ROOT, 'desktop', 'resources', 'sample-library')
const PORT = 18187

// ---------- 评测集：42 组「口语化查询 → 期望命中笔记」（同义改写 12 / 口语模糊 12 / 中英混排 12 / 生成语料 6） ----------
// cat: para=同义改写 collo=口语模糊 mix=中英混排 gen=生成语料
const QUERIES = [
  // 同义改写（查询用词与笔记用词不同）
  { cat: 'para', q: '怎么防止学过的东西过两天就忘', expect: '方法/间隔重复.md' },
  { cat: 'para', q: '记卡片要用自己的话重写，不要照抄原文', expect: '方法/卡片盒笔记法.md' },
  { cat: 'para', q: '一篇笔记只说一件事，别写成大杂烩', expect: '方法/原子化笔记.md' },
  { cat: 'para', q: '收藏夹堆了几百条从来没打开过', expect: '随想/收集的幻觉.md' },
  { cat: 'para', q: '写不出来是不是因为还没想清楚', expect: '方法/写作即思考.md' },
  { cat: 'para', q: '检验自己是不是真懂，就讲给外行听', expect: '方法/费曼学习法.md' },
  { cat: 'para', q: '资料该按手头的事分，不该按学科分', expect: '方法/PARA 组织法.md' },
  { cat: 'para', q: '笔记误删了还能一键找回来吗', expect: '双链与图谱/悬空链接与一键重建.md' },
  { cat: 'para', q: '会议记录怎么写才不是流水账', expect: '工作流/会议笔记.md' },
  { cat: 'para', q: 'AI 回答里的编号引用能跳回原文吗', expect: 'AI 与知识库/引用与回跳.md' },
  { cat: 'para', q: '书里的划线怎么分层消化', expect: '方法/渐进式总结.md' },
  { cat: 'para', q: '数据要放在自己机器上，不想经过服务商', expect: 'AI 与知识库/本地优先与隐私.md' },
  // 口语模糊（日常口吻，无方法名词）
  { cat: 'collo', q: '库里笔记越来越多，记不清谁是谁了', expect: '方法/MOC 内容地图.md' },
  { cat: 'collo', q: '想入门一个陌生领域，不知道从哪儿下手', expect: '工作流/学习一个新领域.md' },
  { cat: 'collo', q: '日记里随手记的想法怎么变成正经笔记', expect: '工作流/每周回顾.md' },
  { cat: 'collo', q: '断网了还能问 AI 吗', expect: '开始/常见问题.md' },
  { cat: 'collo', q: '第一次用这个软件，怎么快速上手', expect: '开始/三分钟体验指南.md' },
  { cat: 'collo', q: '笔记之间的链接有什么写法讲究', expect: '双链与图谱/双链入门.md' },
  { cat: 'collo', q: '想看整个库笔记之间的关系图', expect: '双链与图谱/图谱与局部图谱.md' },
  { cat: 'collo', q: '怎么避免标签越打越乱', expect: '标签与组织/标签体系设计.md' },
  { cat: 'collo', q: '「慢慢来反而更快」有道理吗', expect: '随想/慢即是快.md' },
  { cat: 'collo', q: '平时冒出的想法记在哪里合适', expect: '工作流/每日记录.md' },
  { cat: 'collo', q: '给笔记起名字有什么规矩', expect: '标签与组织/命名与结构约定.md' },
  { cat: 'collo', q: '读书时冒出来的想法该记到哪', expect: '工作流/阅读工作流.md' },
  // 中英混排
  { cat: 'mix', q: 'spaced repetition 的原理是什么', expect: '方法/间隔重复.md' },
  { cat: 'mix', q: 'zettelkasten 怎么入门', expect: '方法/卡片盒笔记法.md' },
  { cat: 'mix', q: 'backlink 有什么用', expect: '双链与图谱/反向链接.md' },
  { cat: 'mix', q: 'FTS 搜不到换个说法的内容怎么办', expect: 'AI 与知识库/混合检索原理.md' },
  { cat: 'mix', q: 'Ollama 怎么接到笔记软件里', expect: 'AI 与知识库/配置本地模型.md' },
  { cat: 'mix', q: '这里的 markdown 文件能用 Obsidian 打开吗', expect: '开始/常见问题.md' },
  { cat: 'mix', q: 'wiki link 怎么显示成别名', expect: '双链与图谱/别名与标题锚点.md' },
  { cat: 'mix', q: 'graph view 里全是孤岛说明什么', expect: '双链与图谱/图谱与局部图谱.md' },
  { cat: 'mix', q: 'openai compatible 的第三方 key 怎么填', expect: 'AI 与知识库/配置 BYOK.md' },
  { cat: 'mix', q: 'writing workflow 怎么从卡片走到成稿', expect: '工作流/写作工作流.md' },
  { cat: 'mix', q: '项目做完怎么沉淀经验', expect: '工作流/项目笔记.md' },
  { cat: 'mix', q: '换工具能不能解决笔记坚持不下去的问题', expect: '随想/工具与习惯.md' },
  // 生成语料（命中目标为脚本生成的笔记）
  { cat: 'gen', q: 'V60 冲煮的参数怎么定', expect: '生活/咖啡冲煮手记.md' },
  { cat: 'gen', q: '下次搬家签合同要注意什么', expect: '生活/租房看房要点.md' },
  { cat: 'gen', q: 'SQL 慢查询排查的思路', expect: '技术/SQL 索引失效排查.md' },
  { cat: 'gen', q: '练背和练腿隔一天安排科学吗', expect: '生活/健身周计划.md' },
  { cat: 'gen', q: '猫多久做一次驱虫来着', expect: '生活/猫咪驱虫记录.md' },
  { cat: 'gen', q: '出差前收拾行李怎么不漏东西', expect: '生活/旅行行李清单.md' },
]
const CAT_NAMES = { para: '同义改写', collo: '口语模糊', mix: '中英混排', gen: '生成语料' }

// ---------- 生成语料：6 篇可命中目标 + 干扰库 ----------
const GEN_NOTES = {
  '生活/咖啡冲煮手记.md': `# 咖啡冲煮手记

手冲参数的迭代记录，目标是一杯不酸不苦的日常口粮。

## 当前参数

- 器具：V60 01，滤纸漂过。
- 粉水比 1:15，15g 粉对 225g 水。
- 水温 92 度（深烘降 2 度，浅烘升 2 度）。
- 研磨中细，白砂糖颗粒感；总时长 2 分 10 秒。

## 调整方向

偏酸 → 磨细一度或提水温；偏苦发涩 → 反向调。闷蒸 30 秒不变。闷蒸后注水分三段，每段之间等液面下降。
`,
  '生活/租房看房要点.md': `# 租房看房要点

上两次搬家踩过的坑，整理成看房当场的核对清单。
## 合同条款

- 押金上限与退还条件写进合同，押一付三以外的形式要额外警惕。
- 转租条款：是否允许、违约金多少。
- 水电燃气物业费谁承担，商住楼电价单价先问清。

## 看房现场

白天晚上各去一次：晚上的噪音与采光才是真实居住体验。水压开到最大试一分钟，墙体霉斑看墙角与窗框。
`,
  '技术/SQL 索引失效排查.md': `# SQL 索引失效排查

线上慢查询的定位路径与索引失效的常见场景。

## 定位

1. 慢日志捞出 SQL 与执行计划（EXPLAIN）。
2. 看 rows 估算值与 type 列：ALL 全表扫 = 索引没吃上。

## 常见失效场景

- 隐式类型转换：字符串列传了数字，索引直接失效。
- 函数包列：WHERE DATE(create_time) 走不了索引，改范围条件。
- 前导 %：LIKE '%关键词' 无法走 B-tree。

修复后用真实数据量回验，估算行数与实际一致才算收工。
`,
  '生活/健身周计划.md': `# 健身周计划

一周三练两休的力量计划，按大肌群拆分。

## 安排

- 周一：下肢（深蹲 + 硬拉变式）
- 周三：上肢推（卧推 + 肩推）
- 周五：上肢拉（引体 + 划船）
- 大肌群之间至少隔一天，同一肌群恢复要 48 小时以上。

## 原则

渐进超负荷：每周加重 2.5kg 或加一次。动作质量优先于重量，力竭前留一次余量。
`,
  '生活/猫咪驱虫记录.md': `# 猫咪驱虫记录

体内外驱虫的周期与用药记录，按兽医建议执行。

## 周期

- 体内：每 3 个月一次，按体重给药。
- 体外（跳蚤蜱虫）：每月一次滴剂，拨开后颈毛滴皮肤上。
- 疫苗年检时同步做粪检。

用药后观察两天：食欲精神正常即通过。多猫家庭要同步处理，否则交叉感染清不完。
`,
  '生活/旅行行李清单.md': `# 旅行行李清单

分层打包的清单模板，按「身上背的 / 箱子里的 / 随身小包」三层核对。

## 随身小包（最易漏）

- 充电三件套：手机线、充电头、充电宝（托运不能带充电宝）。
- 证件与钱包贴身，箱子里不放任何证件原件。

## 箱内分层

衣服卷节省空间，鞋子塞袜子定型。洗护用品分装瓶小于 100ml。出发前一晚按清单过一遍，回来后把没用过的东西从清单划掉。
`,
}

const TOPICS = ['通勤', '天气观察', '报销流水', '邮件礼仪', '打印机维修', '午餐备菜', '地铁线路', '雨天装备', '快递追踪', '体检预约', '理发预算', '超市采购', '洗衣安排', '台灯选型', '椅子保养', '键盘清洁', '鼠标更换', '显示器校色', '水杯选购', '楼梯间杂物', '楼道照明', '物业通知', '快递柜超时', '雨伞收纳', '鞋架整理', '玄关改造', '窗帘清洗', '纱窗修补', '燃气检查', '净水滤芯', '空调滤网', '加湿器水位', '绿植浇水', '鱼缸换水', '书架防尘', '衣柜防潮', '鞋带更换', '背包减负', '工牌挂绳', '桌面走线', '文件归档', '发票贴存', '会议室预订', '值班交接', '班车时刻', '食堂菜单', '茶水间物资', '门禁卡续期', '停车月卡', '电动车充电']
const FILLERS = ['本周按惯例推进，无异常。', '比上周慢半拍，下周补上。', '花费在预算内，记录在案。', '换了个做法，效果好一点。', '别人推荐的思路，试了两次。', '暂时搁置，等有空再细看。', '照旧执行，不值得展开。', '出现一次意外情况，已处理。']

function buildCorpus() {
  fs.rmSync(VAULT, { recursive: true, force: true })
  fs.cpSync(SAMPLE, VAULT, { recursive: true })
  for (const [rel, body] of Object.entries(GEN_NOTES)) {
    fs.mkdirSync(path.join(VAULT, path.dirname(rel), '/'), { recursive: true })
    fs.writeFileSync(path.join(VAULT, rel), body)
  }
  // 干扰笔记：日常琐事模板，与评测目标零语义重叠，负责把召回问题做真
  fs.mkdirSync(path.join(VAULT, '随记'), { recursive: true })
  for (let i = 0; i < TOPICS.length; i++) {
    const t = TOPICS[i]
    const body = `# ${t}流水账（第 ${i + 1} 期）

${t}相关的日常记录，随手写的备忘。

## 本期事项

- ${t}：${FILLERS[i % FILLERS.length]}
- ${t}：${FILLERS[(i * 3 + 1) % FILLERS.length]}

## 后续

按固定节奏处理，等下次统一清理，不单独展开。
#流水账
`
    fs.writeFileSync(path.join(VAULT, '随记', `${t}流水账（第 ${i + 1} 期）.md`), body)
  }
}

// ---------- 模型配置 ----------
const MODEL_CONFIGS = {
  local: { label: '内置 local/bge-small-zh-v1.5-int8（产品默认）', embed_model: '', base_url: '', chat_model: 'stub-chat' },
  fp32: { label: 'bge-small-zh-v1.5 FP32（同模型未量化）', embed_model: 'bge-small-zh-v1.5-fp32', base_url: `http://127.0.0.1:${PORT}`, chat_model: 'stub-chat' },
  e5: { label: 'multilingual-e5-small int8（异构备选，Nova 远端路径无前缀）', embed_model: 'multilingual-e5-small', base_url: `http://127.0.0.1:${PORT}`, chat_model: 'stub-chat' },
}

function prepareHome(cfg) {
  fs.mkdirSync(path.join(HOME, 'models'), { recursive: true })
  // 内置模型就位（本地模式才有意义；远端模式放着也无害）
  for (const f of ['bge-small-zh-v1.5-int8.onnx', 'bge-small-zh-v1.5-tokenizer.json']) {
    fs.copyFileSync(path.join(MODELS, f), path.join(HOME, 'models', f))
  }
  fs.writeFileSync(path.join(HOME, 'settings.json'), JSON.stringify({
    ai_profiles: [{ id: 't33', name: 't33', base_url: cfg.base_url, chat_model: cfg.chat_model, embed_model: cfg.embed_model, api_protocol: 'openai', thinking: 'off', ctx_limit: 0 }],
    active_profile_id: 't33',
  }, null, 2))
  fs.writeFileSync(path.join(HOME, 'ai.json'), JSON.stringify({ offline: false }))
}

// ---------- sidecar 驱动（复用 verify/bench/rpc.mjs 的协议客户端） ----------
async function runModel(model) {
  const cfg = MODEL_CONFIGS[model]
  if (cfg.base_url) {
    const probe = await fetch(`${cfg.base_url}/models`, { signal: AbortSignal.timeout(3000) }).catch(() => null)
    if (!probe?.ok) throw new Error(`embed 服务未就绪：先跑 python verify/t33-embed-server.py serve（端口 ${PORT}）`)
  }
  prepareHome(cfg)
  const { startCore } = await import('./bench/rpc.mjs')
  const core = startCore(EXE, { home: HOME, allowRoot: VAULT })
  const call = async (method, params, timeoutMs = 120_000) => {
    const v = await core.request(method, params, timeoutMs)
    if (v.ok !== true) throw new Error(`${method} 失败：${JSON.stringify(v.err ?? v)}`)
    return v.result
  }
  try {
    await call('open_vault', { root: VAULT })
    // 向量化在后台跑：进度事件 done>=total 后，再用 ai_index_authed 复核 queued==0（防事件与落库错位）
    let status = await call('ai_index_authed', { root: VAULT }, 60_000)
    for (;;) {
      if (status.queued === 0) break
      const e = await Promise.race([
        core.waitEvent('ai-index-progress', 600_000),
        core.waitEvent('ai-index-error', 600_000).then(v => Promise.reject(new Error(`向量化失败：${v.message ?? '未知'}`))),
      ])
      if (e.done >= e.total) status = await call('ai_index_authed', { root: VAULT }, 60_000)
    }
    if (!status.configured || status.done === 0) throw new Error(`向量化未生效：${JSON.stringify(status)}`)
    const queries = []
    for (const { cat, q, expect } of QUERIES) {
      const hits = await call('ai_retrieve', { root: VAULT, query: q, k: 10 })
      queries.push({ cat, q, expect, hits: (hits ?? []).map(h => ({ path: String(h.path).replaceAll('\\', '/'), heading: h.heading ?? '', score: h.score })) })
    }
    return { model, label: cfg.label, pipeline: 'sidecar ai_retrieve（FTS+向量 RRF 混合检索）', queries }
  } finally {
    await core.close().catch(() => {})
    try { spawn('taskkill', ['/F', '/T', '/PID', String(core.child.pid)], { stdio: 'ignore' }) } catch { /* already gone */ }
  }
}

// ---------- 指标 ----------
function metrics(run) {
  const rankOf = h => {
    const paths = [...new Set(h.hits.map(x => x.path))] // 切片级去重为笔记级名次
    const i = paths.indexOf(h.expect)
    return i < 0 ? Infinity : i + 1
  }
  const agg = rows => ({
    n: rows.length,
    hit1: rows.filter(r => r.rank === 1).length / rows.length,
    hit3: rows.filter(r => r.rank <= 3).length / rows.length,
    hit5: rows.filter(r => r.rank <= 5).length / rows.length,
    mrr: rows.reduce((s, r) => s + (r.rank === Infinity ? 0 : 1 / r.rank), 0) / rows.length,
  })
  const perCat = {}
  const rows = run.queries.map(h => ({ cat: h.cat, q: h.q, rank: rankOf(h) }))
  for (const cat of ['para', 'collo', 'mix', 'gen']) perCat[cat] = agg(rows.filter(r => r.cat === cat))
  return { overall: agg(rows), perCat }
}

async function main() {
  const args = process.argv.slice(2)
  fs.mkdirSync(RESULTS, { recursive: true })
  if (args.includes('--aggregate')) {
    const files = fs.readdirSync(RESULTS).filter(f => f.endsWith('.json') && f !== 'summary.json' && !f.startsWith('fidelity-'))
    const summary = {}
    for (const f of files) {
      const run = JSON.parse(fs.readFileSync(path.join(RESULTS, f), 'utf8'))
      summary[run.model] = { label: run.label, pipeline: run.pipeline, ...metrics(run) }
    }
    fs.writeFileSync(path.join(RESULTS, 'summary.json'), JSON.stringify(summary, null, 2))
    for (const [m, s] of Object.entries(summary)) {
      console.log(`\n== ${m} — ${s.label}`)
      console.log(`   整体  hit@1=${(s.overall.hit1 * 100).toFixed(1)}%  hit@3=${(s.overall.hit3 * 100).toFixed(1)}%  hit@5=${(s.overall.hit5 * 100).toFixed(1)}%  MRR@10=${s.overall.mrr.toFixed(3)}`)
      for (const [cat, v] of Object.entries(s.perCat)) {
        console.log(`   ${CAT_NAMES[cat]}  hit@3=${(v.hit3 * 100).toFixed(1)}%  MRR=${v.mrr.toFixed(3)} (n=${v.n})`)
      }
    }
    return
  }
  const model = args[args.indexOf('--model') + 1]
  if (!MODEL_CONFIGS[model]) throw new Error(`--model 取值 local|fp32|e5`)
  if (args.includes('--build-corpus')) buildCorpus()
  if (!fs.existsSync(path.join(VAULT, '开始', '三分钟体验指南.md'))) {
    console.error('评测库不存在：先跑一次 node verify/t33-embed-eval.mjs --model local --build-corpus')
    process.exit(2)
  }
  const run = await runModel(model)
  fs.writeFileSync(path.join(RESULTS, `${model}.json`), JSON.stringify({ ...run, metrics: metrics(run) }, null, 2))
  const m = metrics(run)
  console.log(`${model}: hit@1=${(m.overall.hit1 * 100).toFixed(1)}% hit@3=${(m.overall.hit3 * 100).toFixed(1)}% hit@5=${(m.overall.hit5 * 100).toFixed(1)}% MRR@10=${m.overall.mrr.toFixed(3)} → verify/run-t33-1212/results/${model}.json`)
}

main().catch(e => { console.error(e); process.exit(1) })
