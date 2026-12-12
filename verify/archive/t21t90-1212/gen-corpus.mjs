// T-21/T-90 实测语料生成器（确定性：seed 固定，重跑结果一致）
// 产物：
//   corpus-50/  corpus-200/  corpus-1000/   T-21 三档分级库（1 页 ≈ 700 字）
//   eval-corpus/                            T-90 评测库（100 篇，30 篇可查询）
//   eval-queries.json                       T-90 查询集（30 条口语化查询 × 期望命中文档）
//   raw/gen-summary.json                    体量对账
import fs from 'node:fs'
import path from 'node:path'

const SEED = 20261212
const PAGE = 700 // 1 页 ≈ 700 汉字

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rng = mulberry32(SEED)
const pick = arr => arr[Math.floor(rng() * arr.length)]
const int = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1))

const BASE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

// ---------- 语料素材池 ----------
const DOMAINS = ['订单同步', '库存盘点', '物流对账', '客户拜访', '版本发布', '灰度放量', '告警值班', '数据迁移', '权限审计', '供应商结算', '仓内拣货', '退货逆向', '财务月结', '绩效复盘', '新人培训', '接口压测', '慢查询治理', '消息队列积压', '缓存击穿', '定时任务补偿']
const VERBS = ['复盘', '排查记录', '方案评审', '周报', '纪要', '操作手册', '验收结论', '问题清单', '值班交接', '整改跟进']
const CODENAME_A = ['玄鸟', '白泽', '朱雀', '青鸾', '麒麟', '貔貅', '饕餮', '睚眦', '椒图', '狻猊', '赑屃', '螭吻', '蒲牢', '囚牛', '嘲风', '帝江']
const CODENAME_B = ['计划', '方案', '专项', '行动', '工程', '试点']
const PEOPLE = ['陈立', '周雨桐', '赵文博', '林晓岚', '王砚秋', '郑海生', '许清和', '韩明远', '方知远', '沈亦舟']
const DATES = ['2026-09-02', '2026-09-18', '2026-10-11', '2026-10-27', '2026-11-05', '2026-11-20', '2026-12-01', '2026-12-08']

const SECTION_OPEN = ['背景与目标', '事情经过', '关键过程', '问题定位', '处理方案', '数据核对', '影响面评估', '遗留事项', '后续计划', '经验总结']
const SENTENCES = [
  '上午收到一线反馈，任务队列出现积压，消费速率从每秒 120 条掉到 40 条，先把流量切到备用通道再定位。',
  '例会上确认了分工：接口由平台组负责，数据核对由运营组跟进，每天下班前同步一次进展。',
  '压测报告显示，高峰期 P99 延迟从 180ms 涨到 620ms，瓶颈在数据库连接池上限，扩容后回落到 210ms。',
  '供应商对账差异一共 37 笔，其中 31 笔是运费口径不一致，其余 6 笔是重复推送，已逐笔人工核销。',
  '灰度第一批选了 5% 的门店，观察 24 小时无告警后放到 20%，第三批全量前补了一次全链路演练。',
  '新人培训覆盖了入库、上架、拣选、复核四个环节，考核通过率 86%，两名未通过的安排了下周补考。',
  '告警值班表调整为两人一组轮值，夜班告警必须在 15 分钟内响应，超时自动升级到主管。',
  '数据迁移分三个批次执行，每批次结束后跑一次对账脚本，差异行数超过阈值就回滚重跑。',
  '月结时发现应收账款与系统流水差了 2,340 元，定位到是一笔手工调账没有走审批流，补了流程说明。',
  '版本发布窗口定在周四晚 22 点，回滚预案是保留上一版本镜像，出现 5xx 率超 1% 立即回退。',
]
const CLOSER = ['结论', '小结', '落地情况', '验收口径']
// 生成一篇文档：dir/title/正文，正文字数接近 targetChars（每篇固定 4 节，节内段落凑够 target/4）
function makeDoc(dir, title, targetChars, extra = '') {
  const secs = []
  for (let s = 0; s < 4; s++) {
    const head = SECTION_OPEN[(s + int(0, 9)) % SECTION_OPEN.length]
    const paras = []
    let pu = 0
    while (pu < targetChars / 4) {
      const para = Array.from({ length: int(3, 6) }, () => pick(SENTENCES)).join('')
      paras.push(para)
      pu += para.length
    }
    secs.push(`## ${head}（${int(1, 9)}）\n\n${paras.join('\n\n')}`)
  }
  const text = `# ${title}\n\n${extra}${secs.join('\n\n')}\n\n## ${pick(CLOSER)}\n\n本篇由 ${pick(PEOPLE)} 于 ${pick(DATES)} 归档，相关线索已同步到台账。\n`
  return { dir, title, text }
}

function writeDoc(root, doc) {
  const dir = path.join(root, doc.dir)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${doc.title}.md`), doc.text, 'utf8')
}

function resetDir(p) {
  fs.rmSync(p, { recursive: true, force: true })
  fs.mkdirSync(p, { recursive: true })
}

// ---------- T-21 三档库 ----------
// anchor 文档：大文档，深度 5% / 50% / 95% 各埋一根「针」（唯一事实），供透传与质量检查
function anchorDoc(dir, title, targetChars, tag) {
  const needle = d => ({
    A: `【${tag}-A】关键约定：灰度放量分 3 批执行，每批观察窗口 24 小时。`,
    B: `【${tag}-B】全量放行的前置条件：连续 3 天客服工单低于 20 单，且 P99 延迟低于 300ms。`,
    C: `【${tag}-C】最终复盘会定在 2027-01-15，由平台组牵头。`,
  })[d]
  const seg = (chars, d) => makeDoc(dir, title, chars, needle(d) + '\n\n')
  // 三段拼起来，针在每段开头（即全文 5% / 50% / 95% 附近）
  const a = seg(Math.round(targetChars * 0.45), 'A')
  const b = seg(Math.round(targetChars * 0.45), 'B')
  const c = seg(Math.round(targetChars * 0.05), 'C')
  const text = `${a.text}\n\n${b.text.replace(/^# .*\n\n/, '')}\n\n${c.text.replace(/^# .*\n\n/, '')}`
  return { dir, title, text }
}

function buildTier(name, totalPages, anchorPages) {
  const root = path.join(BASE, name)
  resetDir(root)
  const total = totalPages * PAGE
  const anchorChars = anchorPages * PAGE
  const tag = { 'corpus-50': '苍鹭-50', 'corpus-200': '苍鹭-200', 'corpus-1000': '苍鹭-1000' }[name]
  writeDoc(root, anchorDoc('专项', `苍鹭专项-灰度放量手册（${totalPages}页档）`, anchorChars, tag))
  let remain = total - anchorChars
  let i = 0
  while (remain > 900) {
    const d = makeDoc(pick(DOMAINS), `${pick(VERBS)}-${pick(CODENAME_A)}${String(int(1, 99)).padStart(2, '0')}-${i + 1}`, Math.min(remain, int(600, 2400)))
    writeDoc(root, d)
    remain -= d.text.length
    i++
  }
  return { root, docs: i + 1 }
}

// 检索针：每档再埋一篇含唯一实体的短文档（不进 anchor，走检索链路命中）
const RETRIEVAL_NEEDLE = {
  'corpus-50': '萤火七号',
  'corpus-200': '灯塔十三',
  'corpus-1000': '北辰廿一',
}
const RETRIEVAL_FACT = {
  'corpus-50': '萤火七号试点门店的补货周期从 7 天压缩到 3 天，缺货率下降 4.2 个百分点。',
  'corpus-200': '灯塔十三专线的对账时点从 T+1 提前到 T+0 当日 20 点，差异处理时效缩短 18 小时。',
  'corpus-1000': '北辰廿一仓库的波次拣货上线后，人均拣货效率提升 27%，错拣率降到万分之三。',
}

function buildTierWithNeedle(name, totalPages, anchorPages) {
  const r = buildTier(name, totalPages, anchorPages)
  const entity = RETRIEVAL_NEEDLE[name]
  writeDoc(r.root, makeDoc('专项', `${entity}试点复盘`, 900, `本期唯一事实：${RETRIEVAL_FACT[name]}\n\n`))
  return r
}

// ---------- T-90 评测库：30 篇可查询文档（实体唯一）+ 70 篇填充 ----------
// 每条：dir/title/entity/fact（唯一事实）/q（口语化查询，刻意不重复文档用词）
const QUERYABLE = [
  ['运维事件', '半夜库存告警排查', '夜枭', '那天凌晨两点库存服务连环告警，根因是定时任务把全量快照和增量同步挤在了同一窗口，错开后告警再没复现。', '那天半夜库存老是报警，后来查出是什么问题了？'],
  ['运维事件', '大促网关超时复盘', '海燕', '大促开始 10 分钟后网关大量超时，定位是限流配置只给了单机阈值，改成集群维度后恢复。', '大促那天接口一堆超时，最后是怎么解决的？'],
  ['客户拜访', '华东客户需求整理', '云雀', '华东拜访收集到导出报表类需求 8 条，客户最关心字段自定义与定时推送。', '客户那边最想要的报表功能到底是啥？'],
  ['物流对账', '运费差异核销记录', '信天翁', '对账差异 37 笔中 31 笔为运费口径不一致，与三家承运商确认后统一按包裹实际重量计费。', '运费对不上那批单子最后怎么算的？'],
  ['版本发布', '十二月版本回滚演练', '雨燕', '回滚演练用上一版本镜像原地替换，5xx 率超 1% 触发自动回退，全程 4 分钟完成。', '要是新版本出问题，回滚要多久？'],
  ['数据迁移', '老库搬迁批次方案', '驼鹿', '迁移分三批：先静态配置，再半年内活跃数据，最后历史归档；每批结束跑对账脚本。', '老数据库搬到新库是怎么分批的？'],
  ['权限审计', '离职账号清理台账', '獾', '审计扫出 9 个闲置账号，3 个离职遗留账号已回收，其余 6 个补了审批记录。', '那些没人用的账号后来怎么处理的？'],
  ['仓内拣货', '波次拣货效率数据', '蜂鸟', '波次拣货上线后人均效率提升 27%，错拣率万分之三，复核岗人力省了 1.5 个。', '新的拣货方式到底快了多少？'],
  ['财务月结', '应收账款差异追查', '貘', '月结差 2,340 元，是一笔手工调账没走审批，钱对上了，流程补了说明文档。', '上个月账差的那两千多块钱查明了吗？'],
  ['消息队列', '积压扩容实录', '沙丁鱼', '积压 26 万条时临时扩 4 个消费者，45 分钟清完，之后上了自动扩缩容。', '消息堆了几十万条那次怎么清掉的？'],
  ['缓存治理', '整点活动击穿分析', '犰狳', '热点 key 过期叠加 8000 QPS 造成击穿，改逻辑过期加互斥重建后未再复现。', '整点活动把缓存打穿那次是怎么回事？'],
  ['接口压测', 'P99 延迟优化记录', '羚羊', 'P99 从 180ms 涨到 620ms，瓶颈是连接池上限 50，调到 200 后稳定在 210ms。', '接口变慢的那个问题后来优化了多少？'],
  ['慢查询治理', '全表扫描清理清单', '穿山甲', '清掉 14 条全表扫描 SQL，最慢一条 47 秒加索引后 0.3 秒，周任务固化了巡检。', '那些特别慢的查询后来治得怎么样？'],
  ['新人培训', '仓内四环节考核', '梅花鹿', '入库/上架/拣选/复核四环节考核通过率 86%，两人补考后全部通过。', '新来的同事培训考核结果如何？'],
  ['供应商结算', '承运商计费口径', '角马', '三家承运商统一按包裹实际重量计费，月度差异从 4% 降到 0.5% 以内。', '跟物流公司结费用的口径定下来了吗？'],
  ['灰度放量', '门店灰度批次安排', '白鹭', '灰度三批：5%、20%、全量，每批观察 24 小时，全量前补了全链路演练。', '门店那套东西是分几批推的？'],
  ['告警值班', '夜班响应升级机制', '猫头鹰', '夜班告警 15 分钟内必须响应，超时自动升级到主管，双人一组轮值。', '半夜的告警多长时间内必须有人管？'],
  ['退货逆向', '质检时效改进', '河狸', '质检平均耗时 2.6 天，上墙图卡标准后缩到 1.4 天，客诉响应也快了半天。', '退货质检拖太久的问题解决了吗？'],
  ['订单同步', '重试上限调整', '蝙蝠', '同步失败重试上限从 3 次提到 7 次，间隔指数退避，丢单投诉清零。', '订单同步失败重试次数改成了几次？'],
  ['库存盘点', '季度大盘点分工', '驯鹿', '盘点分三组：白班常规区、夜班冷链区、机动组兜底，差异率要求 ≤0.1%。', '这次大盘点是怎么分组分工的？'],
  ['绩效复盘', '三季度团队复盘', '狐狸', '三季度复盘结论：交付准时率 92%，需求拆分粒度偏大是主因，下季改双周切片。', '上个季度的复盘主要说了啥？'],
  ['接口压测', '峰值容量推演', '麋鹿', '按 3 倍峰值推演需要 8 台应用机，当前 5 台，缺口 3 台已报采购。', '扛住大促到底需要多少台机器？'],
  ['数据迁移', '历史归档冷存储', '鼹鼠', '两年以上数据转冷存储，查询走归档库，热库体积减了 62%。', '老数据都放到哪里去了？'],
  ['权限审计', '接口鉴权抽查', '貂', '抽查 40 个内部接口，3 个漏了权限注解，当周修复并加了 lint 检查。', '内部接口的权限检查发现了什么漏洞？'],
  ['物流对账', '在途损耗计提规则', '刺猬', '在途损耗按 0.3% 计提，超出部分凭承运商证明单独核销。', '运输途中货损是怎么算的？'],
  ['版本发布', '预发环境一致性检查', '松鼠', '预发与生产配置漂移 11 项，收敛到 0，发布前加了自动 diff 卡口。', '预发和线上配置不一致的事后来怎样了？'],
  ['客户拜访', '华南渠道反馈', '杜鹃', '华南反馈安装包体积过大，压缩后从 400MB 降到 180MB，安装成功率升到 99%。', '华南那边嫌安装包太大的事有下文吗？'],
  ['仓内拣货', '拣货路径优化', '鸵鸟', '拣货路径按热区重排后单均行走 220 米降到 140 米。', '仓库里拣货走的冤枉路少了多少？'],
  ['财务月结', '成本分摊口径', '水獭', '仓储成本按件分摊改为按时段占用分摊，淡旺季波动更真实。', '仓库成本是怎么分摊到各业务的？'],
  ['运维事件', '证书过期乌龙', '企鹅', '内网证书过期导致假性故障 2 小时，上了到期前 30 天双提醒。', '证书过期搞出来的那次乌龙还记得吗？'],
]

const FILLER_DOMAINS_EXTRA = ['会议纪要', '周报合辑', '培训材料', '制度流程', '采购台账', '资产盘点', '差旅报销', '门禁管理', '食堂反馈', '班车调整']

function buildEvalCorpus() {
  const root = path.join(BASE, 'eval-corpus')
  resetDir(root)
  const expected = []
  for (const [dir, title, entity, fact, q] of QUERYABLE) {
    const t = `${title}（${entity}）`
    writeDoc(root, makeDoc(dir, t, int(650, 950), `唯一事实锚点（${entity}）：${fact}\n\n`))
    expected.push({ doc: `${dir}/${t}.md`, entity, query: q })
  }
  let i = 0
  for (; i < 70; i++) {
    const dom = i < 40 ? pick(DOMAINS) : pick(FILLER_DOMAINS_EXTRA)
    writeDoc(root, makeDoc(dom, `${pick(VERBS)}-${pick(CODENAME_A)}${String(int(1, 99)).padStart(2, '0')}-${i + 1}`, int(600, 1100)))
  }
  fs.writeFileSync(path.join(BASE, 'eval-queries.json'), JSON.stringify({ seed: SEED, note: '期望命中文档为唯一相关文档（二值相关）；实体在各文档间全局唯一', queries: expected }, null, 2), 'utf8')
  return { root, docs: expected.length + 70 }
}

// ---------- 执行 ----------
const summary = { seed: SEED, page_chars: PAGE, tiers: {} }

const t50 = buildTierWithNeedle('corpus-50', 50, 20)
const t200 = buildTierWithNeedle('corpus-200', 200, 100)
const t1000 = buildTierWithNeedle('corpus-1000', 1000, 300)

// 引用透传压测用的超大 cite 串：anchor 文档置顶 + 库内其余文档补足到 N 字符（模拟用户引用一批文档）
fs.mkdirSync(path.join(BASE, 'raw'), { recursive: true })
for (const [name, chars] of [['corpus-50', 4000], ['corpus-200', 70000], ['corpus-1000', 210000]]) {
  const root = path.join(BASE, name)
  const files = fs.readdirSync(root, { recursive: true }).filter(f => f.endsWith('.md')).sort()
  files.sort((a, b) => (b.includes('苍鹭专项') ? 1 : 0) - (a.includes('苍鹭专项') ? 1 : 0))
  let text = ''
  for (const f of files) text += fs.readFileSync(path.join(root, f), 'utf8') + '\n\n'
  fs.writeFileSync(path.join(BASE, `raw/cite-${chars}.txt`), text.slice(0, chars), 'utf8')
}
{
  const root = path.join(BASE, 'corpus-1000')
  const files = fs.readdirSync(root, { recursive: true }).filter(f => f.endsWith('.md')).sort()
  files.sort((a, b) => (b.includes('苍鹭专项') ? 1 : 0) - (a.includes('苍鹭专项') ? 1 : 0))
  let text = ''
  for (const f of files) text += fs.readFileSync(path.join(root, f), 'utf8') + '\n\n'
  fs.writeFileSync(path.join(BASE, 'raw/cite-500000.txt'), text.slice(0, 500000), 'utf8')
}

const ev = buildEvalCorpus()

for (const [name, info] of [['corpus-50', t50], ['corpus-200', t200], ['corpus-1000', t1000], ['eval-corpus', ev]]) {
  let chars = 0
  const files = fs.readdirSync(info.root, { recursive: true }).filter(f => f.endsWith('.md'))
  for (const f of files) chars += fs.readFileSync(path.join(info.root, f), 'utf8').length
  summary.tiers[name] = { docs: files.length, chars, pages_approx: Math.round(chars / PAGE) }
}
fs.writeFileSync(path.join(BASE, 'raw/gen-summary.json'), JSON.stringify(summary, null, 2), 'utf8')
console.log(JSON.stringify(summary, null, 2))
