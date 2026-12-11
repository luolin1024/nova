# Nova 阶段 0 容量基准报告（REBUILD-PLAN §3 六项红线）

> 状态：**容量门最终收官（2026-12-10 tf-index 早停批）**。本批 = 检索红线最后一块（V22 tf-index 早停，详见下方「tf-index 早停批」节）：100k/300k 六项全绿，检索 300k 首次过线（436.6 → 102.8ms）。1M 档 V22 回填于本批后台执行，跑完按标注命令补录。下方「收官复测」= 2026-12-10 容量门收官批（open 瘦身 / V20 / 图谱预热）判定，留存对照；再下「前批」= 2026-12-09 原始判定。原始采样：本批在 `samples/100k-tf/`、`samples/300k-tf/`；收官批在 `samples/100k/`、`samples/300k/`、`samples/1m/`；前批在 `samples/300k-pre1209/`、`samples/1m-pre1209/`。本批执行 exe：`C:/nova-bench-1209/bench-core-gatefinish-1210.exe`（= D:/navo-target-qa/debug/nova-core.exe 副本）。
> 生成日期：2026-12-09。执行机：Windows 10 x64。

> 追记（2026-12-10 开库异步化批，容量门最后一块）：open 同步扫描转后台单飞，冷启动红线（open 返回 <2s，口径=用户可交互首屏）**两档首次全过线**——300k 冷启 open 3783-3822 → **51-79ms**（first_page 3.8-5.4ms），1M 冷启 open 4563-6521 → **74-82ms**（first_page 4.1-44.2ms）。后台扫描完成时长如实报告：300k `scan_done_ms` 540-580ms、1M 1956-2087ms（`vault-scan-done` 事件直测，run.mjs 冷启循环已加入该等待）。RSS 稳态 settle 300k 96MB / 1M 132MB（红线 ≤300MB ✓）；1M 峰值 422.5 → 470.1MB（后台扫描与采样期重叠所致，稳态口径不受影响）。save 1M p50 6ms、并发期检索 p95 147ms。原始采样：`samples/coldasync-300k/`、`samples/coldasync-1m/`；执行 exe：`C:/nova-bench-1209/bench-core-coldasync-1210.exe`。

## 方法

1. 合成库：`gen.mjs` 写入临时目录（日期后缀目录，不入库）——Markdown + YAML frontmatter（70%）+
   中文正文（长尾长度：中位 ~1.5KB，对数正态，钳 200B..20KB）+ 代码块/行内代码干扰（库的解析口径：
   代码内 `[[..]]` 与 `#标签` 不入库）+ wiki 双链（均值 ~10.6 条/篇：50% 3–6、35% 8–14、15% 20–40；
   目标 50% hub 幂律 + 48% 均匀 + 2% 悬空共享名池 500）。
2. 测量：`run.mjs` spawn `nova-core.exe`（`NOVA_CORE_ALLOW_ROOT` 授权 bench 库，`NOVA_HOME` 指 bench
   home）→ stdio JSON-RPC 驱动 `list_notes` / `get_tree` / `search` / `get_graph` / `get_local_graph` /
   `save_note` / `ai_stream`；RSS 用 PowerShell `Get-Process` 每秒采样；Agent 并发用 `verify/mock-ai.js`
   假端点（OpenAI SSE，loopback 无 Key）。
3. 零源码改动；库与 home 全部在 `C:/nova-bench-1209/`（原计划 D:/，D: 仅剩 1.7GB 放不下全量档，
   迁 C: 缘由登记于 §偏差）。

## 复现（脚本一键跑；本次实测即用下列命令）

```bash
# 0) exe 副本：避免与并行会话的 nova-core.exe 进程名互杀（首轮 300k 曾被外部清进程打断）
cp D:/navo-target-qa/debug/nova-core.exe C:/nova-bench-1209/bench-core-1209.exe

# 1) 合成库（1M ≈ 4 分钟 @ 6.3k files/s；100k ≈ 15s）
node verify/bench/gen.mjs --out C:/nova-bench-1209/vault-1m  --docs 1000000 --workers 8
node verify/bench/gen.mjs --out C:/nova-bench-1209/vault-100k --docs 100000  --workers 8

# 2) 六项基准（full；--skip-graph 用于 1M 档，图谱改由 100k/300k 实测曲线+外推覆盖）
node verify/bench/run.mjs --root C:/nova-bench-1209/vault-1m --home C:/nova-bench-1209/home-1m \
  --exe C:/nova-bench-1209/bench-core-1209.exe --tag 1m --mode full --skip-graph \
  --rpc-timeout 600 --search-samples 100 --page-samples 3 --save-samples 5 --cold-samples 3
node verify/bench/run.mjs --root C:/nova-bench-1209/vault-300k --home C:/nova-bench-1209/home-300k \
  --exe C:/nova-bench-1209/bench-core-1209.exe --tag 300k --mode full \
  --graph-samples 3 --page-samples 5 --save-samples 10 --cold-samples 3 --search-samples 100

# 3) 冒烟（2k 篇，30 秒内过全管线）
node verify/bench/gen.mjs --out C:/nova-bench-1209/vault-smoke --docs 2000 --workers 6
node verify/bench/run.mjs --root C:/nova-bench-1209/vault-smoke --home C:/nova-bench-1209/home-smoke --mode quick
```

索引为断点续跑：中断后重跑同命令，扫描比对跳过已入库文件，只补剩余批次。

## 结果

分档采样（100k / 300k / 1M）。原始采样在 `samples/<档>/`（search / get_graph / list_notes /
get_tree / save_note / ai_stream / rss csv + summary.json）。1M 档库已生成完毕
（4.2GB / 1,000,000 篇 / ~1056 万链接，生成实测 213s ≪ 2h 预算），测量分两段跑
（见「1M 档状态」）。

### 收官复测（2026-12-10，容量门收官批）

本批三件：①`open_vault` 瘦身回传——响应只回 `{notes, indexing}` 摘要，全量清单不再过协议（铁律「无全量端点」收口）；前端 `list_notes` 分页按需拉取 + `get_tree` 游标（FileTree 懒加载面已就绪），`sync_vault` 改回增量 `{upserted, removed}`；②迁移 V20：`links(src_note,dst_note)` / `(dst_note,src_note)` 双向覆盖索引（FixGraphStream 遗留）；③索引收口后后台预热 top 图缓存（`settings.graph_prewarm`，默认开；sidecar 无设置面恒开；失败静默只记日志）。

### tf-index 早停批（2026-12-10，容量门最终收官）

迁移 **V22** 三表（`term_tf(term,tf,dl,docid)` PK(term,tf DESC,docid) WITHOUT ROWID / `doc_len(docid,dl)` / `term_stats(id=1,n_row,total_dl,dl_min,dl_max)`）+ 写路径维护（`index::upsert/remove/remove_tree` 挂钩，与 FTS 同事务）+ 检索早停（`search::tf_candidates`：每词按 tf 降序 SQL 分带扫描 `[64,∞)→[16,64)→[4,16)→[2,4)→[1,2)`，SQLite C 速取每带 top-limit；全局界 Σ idf·cap × 1.01 < min idf·floor × 0.99 成立即停，堆外文档严格排在全部候选之后，长尾 tf<lo 整带不读）+ 候选终分 Rust 同式自算（绕开 FTS 打分——`MATCH + rowid IN` 的计划仍以 MATCH 驱动全量 doclist，48ms@100k）+ 存量库回填钩子（迁移链内触发，2 万篇/批提交，user_version 全部填完才落 22，中断重走幂等）。df 不建表：查询期 `notes_fts MATCH` count 即真值（≈12-40ms），并兼作账目对账闸（`mine != df` 即回退）。词键只收纯 ASCII 字母数字（小写折叠）与 CJK——其余词形与 unicode61 折叠有分歧空间，不建账，查询期遇之即回退原分片 walk（零漂移保底）。

#### 六项 vs 红线（收官批 → tf-index 批；1M 见下）

| 指标 | 红线 | 100k 收官批 → 本批 | 300k 收官批 → 本批 | 判定 |
|---|---|---|---|---|
| 检索 p95 | <200ms | 183.5 → **35.4ms**（p50 30.2，max 38，n=100） | 436.6 → **102.8ms**（p50 76.5，max 104.9，n=100） | ✅ **300k 首次过线**；早停 20/20 触发（probe 计数） |
| 图谱 top-200 | <500ms | 11.5 → **10.4ms** | 5.5 → **5.0ms** | ✅ 持平（本批未动图谱） |
| 冷启动首屏 | <2s | 1.30-2.60 → **0.45-0.52s** | 3.84-3.89 → **1.21-1.24s** | ✅ 两档（注：本批冷样紧跟迁移/多轮 bench，文件缓存全暖，数字偏乐观；open 的 stat 扫描形态未变） |
| RSS 稳态 | ≤300MB | 峰 137 → **123MB** / 稳 90 | 峰 293.7 → **293.6MB** / 稳 102 | ✅（300k 峰值贴近界，源为 tf-index 页缓存驻留，随 top-N 图谱已有界） |
| Agent 并发 | ≥10 | ✅ → ✅（10/20 路全成；流期间检索 p95 31.9/58.7ms） | ✅ → ✅（77.2/70.0ms ≈ 基线 102.8） | ✅ 两档 |
| save→索引就绪 | <100ms | 11.7 → **10.2ms**（p95 21.3，n=10） | 13.5 → **11.2ms**（p95 20.1，n=10） | ✅ 零退化（回调见下） |

**1M 档五项实测（2026-12-10 10:1x，CapacityBench；GateFinish 10:00:10 退场后的干净窗口）**：
库 1,000,003 篇 / links 10,573,480 / **resolved edges 10,361,213（千万边合同达成）**；
exe = `bench-core-now.exe`（同 `nova-core.exe` **2026-12-10 07:59:44** 构建，V22 形态）；
`--skip-graph --skip-search`（分工裁定：search 由 GateFinish 进程内 tf-index 补录、graph 旧
exe 曲线定位 + 1m-tf 批复测）。

| 指标 | 红线 | 1M 实测 | 判定 |
|---|---|---|---|
| 冷启动首屏 | <2s | **4.63–6.64s**（open 4.56–6.52s 全库 stat 扫描主导；first_page **8.0–36.7ms**，n=3） | ❌ 2.3–3.3×（剩余热点=①open 扫描；page 已由 V22 收口） |
| save→索引就绪 | <100ms | **p50 12.1ms**（n=5；p95 1011.3 为首建冷路径单点，create+全新索引） | ✅ **1M 档首次过线**（V22 增量 resolve 生效；旧 exe 300k 为 4123ms） |
| RSS | ≤300MB | 负载峰 **422.5MB**（skip-graph 形态）/ 稳 95MB | 峰值口径 ❌（无图谱下 422MB，源 list/save Value 面；图谱若直测另计） |
| Agent 并发 | ≥10 | ✅ 10/20 路全成（墙钟 2882/2775ms，stream p50 188/248ms） | ✅ |
| 检索 p95 | <200ms | **p95 169.1ms**（p50 85.1，max 180.5，n=100；1m-tf 批） | ✅ **1M 档首次过线**（V22 早停；并发期 p95 153.4/150.1ms 同样 <200） |
| 图谱 top-200 | <500ms | **p95 4.1ms**（预热命中缓存；top-5000 全量 13.4s、局部图谱 34.5s 为聚合口径非红线；1m-tf 批） | ✅ |

原始采样：`samples/1m/`（list_notes/get_tree/save_note/ai_stream/rss csv + summary.json）。
list_notes 首页 3.7–9.3ms；深分页 offset 1000/1 万/10 万/50 万 = 6.5/7.4/43.3/87.1ms
（V22 后仍有随 offset 的温和增长，但已脱离旧 exe 的秒级全量物化形态）；get_tree 根层
p50 1.1ms；doc.saved 事件 5/5。

**1m-tf 补录（已落）**：`samples/1m-tf/`（GateFinish 批口径，exe `bench-core-gatefinish-1210.exe`；冷启 open 4.50-4.80s 系同步扫描批口径，开库异步化批后已过线见首行追记）。

#### 检索语义零漂移证据

1. 单测 `tf_index_fast_path_matches_full_scan`：热词（df 过半，idf 钳 1e-6）+ 稀有锚点词混合语料 200 篇，4 类查询与单连接全量 walk **路径序 + 评分 to_bits 逐位一致**，且断言早停路径真实命中（TF_EARLY_STOP 计数）；`tf_fallback_on_missing_stats_keeps_reference_semantics` 钉回退路径同语义；`save_updates_tf_ledger_and_keeps_exactness` 钉写路径增量维护后仍逐位一致。
2. 账目口径：`tf_ledger_matches_fts_vocab_ground_truth` 用 fts5vocab instance 模式逐 (term, doc) 对账 + Σdl == FTS 全量词元数——dl/tf 切分与 SQLite 零偏差（中英混排/大小写/数字带点/下划线/空文档语料）。
3. 真库 dump：`verify/run-search-1210/compare.mjs` 8 个 bench 词 × top-20，旧 exe（gate-1210，无 tf-index）vs 新 exe（gatefinish，tf-index 早停）逐字节 `cmp`——重跑 V22 回填恢复账目后 **BYTE-IDENTICAL（cmp 零差异，检索 med 410.6 → 79.1ms 同口径佐证）**。取证插曲：首轮 diff 非 0，词项级对账（fts5vocab row 模式 vs term_tf SUM(tf) 逐词）定位为对照污染——旧 exe 对照跑（无 tf 钩子）在同一库 save 过 bench 探针文件，FTS 更新而 term_tf 未更新（17 个词项级 ±1-4：bench-probe 时间戳词 / 唯一 / 基准 / 探针 等，avgdl 相对偏 ~4.5e-6 → 分数尾部 2 ULP；排名/路径/snippet 零差异），非切分缺陷；重回填后归零。**1M 档 dump 同法已补（2026-12-10）：vault-1m 8 词 × top-20 逐字节 `cmp` = BYTE-IDENTICAL**（旧 exe med 1297.1-1752.5ms → 新 exe med 74.8-200.6ms，~18×；旧 exe 只读检索无写污染）。证据目录按产物纪律已清（§18 收官后清）。

#### 回填与写路径回调（事件记录）

- **V22 首次回填实测**（debug 构建）：100k 全程 32.7s（含误杀孤儿清理）；300k 单写 1726s（28m46s：VACUUM 备份 6.2GB + 回填 300k 篇 / 5993 万 posting ≈ 4.1 万 posting/s）；1M 推算 ~200M posting ≈ 80-95min + 备份 ~7min。后台回填期间检索/列表等只读路径不受影响（WAL 读写分离）。
- **写路径 O(df) 删除缺陷（已修，随批单测锁）**：`tf_replace/tf_remove` 初版 `DELETE WHERE term=? AND docid=?` 无法点查（PK 前缀是 term,tf），退化为该词全域 posting 扫描——热词一删扫几十万行，300k bench save p50 13.5 → 77.5ms（×5.7）。修复：DELETE 谓词带上映射里的旧 tf（PK 前缀点删）→ save p50 **11.2ms / p95 20.1ms**（n=10），与收官批 13.5ms 持平且略优。事件记录：旧 exe 对照（10.7ms）↔ 新 exe（78ms）同库同 WAL 控制变量后定位。
- **早停候选打分链**：首版 `rowid IN (...)` 候选打分计划仍以 MATCH 驱动（EXPLAIN: SCAN VIRTUAL TABLE INDEX M2），20 篇打分扫全量命中行 48ms@100k；改 Rust 同式自算（同短语序、同 idf/m 形参、同 dl/avgdl 源）后 100k 检索 p50 74 → **25ms**（probe 计数：早停 20/20）。

#### 六项 vs 红线（前批 → 本批，含 1M 新列）

| 指标 | 红线 | 100k 前批 → 本批 | 300k 前批 → 本批 | 1M 本批（首次直测） | 判定 |
|---|---|---|---|---|---|
| 检索 p95 | <200ms | 135.5 → **183.5ms** | 429.4 → **436.6ms** | **1808.3ms**（p50 1210，n=100） | ❌ 维持（本批不动 bm25，⑤ 归因不变；1M 外推 ~1.4s 与实测相符） |
| 图谱 top-200 | <500ms | 6010 → **11.5ms** | 19400 → **5.5ms** | **3.8ms**（top5000 70.6ms） | ✅ 本批收口（预热命中；关预热的冷调见下） |
| 冷启动首屏 | <2s | 3.30-3.73 → **1.30-2.60s** | 10.15-10.20 → **3.84-3.89s** | **12.01-12.12s**（open 11.95s = 1M 文件 stat） | 100k ✅；300k/1M ❌（open 增量 stat 扫描主导，形态下限） |
| RSS 稳态 | ≤300MB | 峰 1461.8 → **137MB** / 稳 76 | 峰 4264.7 → **293.7MB** / 稳 75 | 峰 **852.8MB**（局部图段）/ 稳 77 | 100k/300k ✅（②的物化放大器随 top-N 收口消失）；1M 峰值在 local_graph（BFS 度数聚合），top-200/top5000 已有界 |
| Agent 并发 | ≥10 | ✅ → ✅（10/20 路全成；流期间检索 141.6/166.2ms ≈ 基线） | ✅ → ✅（428.9/444.6 ≈ 基线 436.6） | ✅（1456/1437ms ≈ 基线 1808，零退化） | ✅ 三档全过 |
| save→索引就绪 | <100ms | 562 → **11.7ms** | 4123 → **13.5ms** | **11.2ms**（p95 22.5，n=5） | ✅ 本批收口（SaveResolve 增量解析 + 索引下沉） |

辅助数据（本批）：list_notes 首页 p50 538.6 → 3.8ms@100k / 3.6ms@300k / 3.7ms@1M（LIMIT/OFFSET 下沉 SQL，idx_notes_listing）；深分页 offset 500k 534 → 11.1ms@100k / 46.1ms@300k / 61.2ms@1M（成本随 offset 对数级，不再与库大小无关）；get_tree 根层 1.1-1.2ms、子域层 52ms@1M（5000 项单层）；local_graph 3.7s@100k → 10.3s@300k → 42.7s@1M（本批未动的 BFS 度数路径，辅助项）。前批 300k 的 save p95 621.8ms 与首轮 save 首建偏大有关（首篇探针建文件+快照），p50 口径不受影响。

#### 图谱预热与冷调（开关验证）

`graph_prewarm=false` 探针（`home-coldgraph`，预热关）：top-200 / top-5000 冷调 = 3118ms / 20005ms@100k、8042ms / 5382ms@300k、**12891ms / 19338ms@1M**（debug 构建 + 冷页缓存；200/500/5000 档形状正确：200 节点 291 边@1M）。预热开（默认，bench 主流程）：开库后索引收口即后台预热 top-200+top-5000 两档，bench 图谱阶段全部命中缓存（11.5 / 5.5 / 3.8ms）。用户时序同理：开库 → 后台索引完成 → 预热完成 → 首次点开图谱即命中；p95 不再含冷调。

#### V20 一次性建索成本（迁移 V19→V20，debug 构建）

| 库 | 链接数 | 迁移耗时（首次 open 内，一次性） |
|---|---|---|
| vault-100k | 87.8 万 | ~40s |
| vault-300k | 265 万 | 119.5s |
| vault-1m | 1057 万 | 651.4s |

迁移后暖开不受影响（100k 1.88s / 300k 2.98s）。release 构建的 SQLite 有优化档，该成本显著低于上表（上表为 debug 口径，与全报告同口径）。

#### 1M 档直测补记（首次，含图谱）

前批因内存外推（~16GB）未直测 1M 图谱。本批 top-N 下推 + V20 索引后直测通过（`--skip-graph` 移除）。首跑暴露 bench 库一处**数据事故**：vault-1m 的 12-09 首轮索引在 resolve 收尾段被杀，1057 万链接全部 pending（0 resolved）而行已 indexed=1、快照缺失后按「无事可索引」回落，悬空假节点独占度数排名（top-200 形状退化 5863 节点 0 边、冷调回退 626.7s）。已用与 `resolve_links` 同语义的单趟 SQL 修复（1036 万 resolved / 21.2 万 pending = 恰 2% 悬空设计值），修复后重跑全项即上表数字。**产品缺口登记**：索引在 resolve 段中断后，重开库不会补跑解析（快照/行数对账都不看 pending）——登记 HANDOFF 待办。

#### 判定（本批收官口径）

六项：**图谱 ✅（三档，预热收口）、save ✅（三档）、并发 ✅、RSS 字面 ✅（1M 峰值在 local_graph 段，top 档已有界）；检索 ❌（≥300k，⑤ 不变）、冷启动 ❌（300k/1M，stat 扫描主导）**。阶段 0 容量门按 §3「不达标即停」维持两线破线的归因（⑤ 检索语义收敛、③ open 扫描异步化），均不在本批三件范围。


### 六项 vs 红线（主表·前批 2026-12-09 原始判定，留存对照）

| 指标 | 红线 | 100k 实测 | 300k 实测 | 1M 档 | 判定 |
|---|---|---|---|---|---|
| 检索 p95 | <200ms | ✅ 135.5ms | ❌ **429.4ms** | 外推 ~1.4s | ❌ 30 万档起破线 |
| 图谱 top-200 | <500ms | ❌ **6010ms** | ❌ **19400ms** | 外推 ~70s / ~16GB，未直测 | ❌ 100k 起破线 12–39× |
| 冷启动首屏 | <2s | ❌ **3.3–3.7s** | ❌ **10.15–10.20s** | 外推 open ~28s | ❌ 100k 起破线 |
| RSS 稳态 | ≤300MB | 空闲 88.7MB ✅ / 峰值 1461.8MB | 空闲 99MB ✅ / 峰值 4264.7MB | 同 100k/300k 形态 | 字面 ✅ / 负载口径 ❌（峰值全在图谱阶段） |
| Agent 并发 | ≥10 run | ✅ 10/20 路全成，检索 +11% | ✅ 10/20 路全成，检索 **+0%** | 待 1M 相测（形态不变） | ✅ |
| save→索引就绪 | <100ms | ❌ **562ms** | ❌ **4123ms** | 外推 ~20s+/次 | ❌ 100k 起破线 |

### 1M 档状态（截至本报告）

库就绪：`C:/nova-bench-1209/vault-1m`（1,000,000 篇 / 4.2GB / 链接密度 ~10.6 条/篇 ≈ 1056 万，
达成 10M 边目标；悬空 2% 共享名池 500）。全量索引实测进行中（进度样点：704k 篇 @ 30min，
~3.3ms/篇，全量预计 ~55-70min，断点续跑安全）。六项在 1M 档的直测命令已登记（复现 §2 第一条），
跑完落 `samples/1m/`；图谱项按裁定以 100k/300k 实测曲线 + 代码路径定位代替直测（归因 ②）。

**六项结论不依赖 1M 直测**：四项（检索/图谱/冷启动/save）在 ≤300k 档已实测破线且趋势单调，
按 §3「不达标即停」已足够触发停步归因；并发与 RSS 稳态字面两项在两档均过。

### 100k 档实测（首轮完整跑；库 100,001 篇 / 877,989 链接 / 860,012 边，悬空 2.03%）

| 指标 | 红线 | 100k 实测 | 判定 |
|---|---|---|---|
| 检索 p95 | <200ms | **135.5ms**（p50 113.9，max 140.3，n=120，8 常见词轮换） | ✅（余量 32%） |
| 图谱 top-200 | <500ms | **6010ms**（p50 5981，n=10；top5000 6175ms，local 2跳/24邻 3726ms） | ❌ 12.0× |
| 冷启动首屏（spawn→open_vault→首页 200 条） | <2s | **3.30–3.73s**（open 2.69–2.79s + 首页 532–540ms，n=5） | ❌ 1.7× |
| sidecar RSS 稳态 | ≤300MB | 空闲回稳 **88.7MB** ✅；负载峰值 **1461.8MB**（t=78s 恰图谱阶段）❌ | 分歧口径，见归因 ④ |
| Agent 并发 ≥10 | ≥10 run 零卡顿 | 10 路墙钟 1728ms 全成 ok，20 路也 ok；流期间穿插检索 p95 146/150ms ≈ 基线 135ms（+11%，无退化） | ✅ |
| save→索引就绪 | <100ms | **p50 562ms**（p95 577，max 1944，n=30；首建偏大） | ❌ 5.6× |

辅助数据：list_notes 首页 p50 538.6ms（深分页 offset 1000/10000/100000/500000 均平 ~534ms，
成本与 offset 无关=lib 全量物化）；get_tree 根层 p50 1ms、子域层 5.4ms（children 游标全绿）；
首轮索引构建 270s（2.7ms/篇）；save 返回即检索命中（抽 3/3）；doc.saved 事件 5/5
（线口头为 `automation-event{type:"doc.saved"}`，首轮计数 bug 已修）。

### 300k 档实测（库 300,001 篇 / 2,650,506 链接 / 2,597,012 边，悬空 2.03%）

| 指标 | 红线 | 300k 实测 | 判定 |
|---|---|---|---|
| 检索 p95 | <200ms | **429.4ms**（p50 361，max 451.5，n=100） | ❌ 2.1×（100k 曾过，3× 档即破线） |
| 图谱 top-200 | <500ms | **19400ms**（p50 19335，n=3；top5000 19292ms，local 11686ms） | ❌ 38.8× |
| 冷启动首屏 | <2s | **10.15–10.20s**（open 8.39–8.46s + 首页 1673–1683ms，n=3） | ❌ 5.1× |
| sidecar RSS 稳态 | ≤300MB | 空闲回稳 **99MB** ✅；负载峰值 **4264.7MB**（图谱阶段） | 分歧口径 |
| Agent 并发 ≥10 | ≥10 run 零卡顿 | 10/20 路全部 ok（墙钟 3159/3152ms）；流期间检索 p95 428ms ≈ 基线 429ms（**+0%，零退化**） | ✅ |
| save→索引就绪 | <100ms | **p50 4123ms**（p95 6199，n=10） | ❌ 41× |

辅助：索引构建 958s（3.19ms/篇，100k→300k 微超线性）；冷启动 open_vault 8.4s 主要是全库
扫描（stat 30 万文件）。事件计数 10/10 ✅；save 返回即检索 ✅。

## 归因（环节定位）

### ① save→索引就绪 <100ms ❌（562ms@100k → 4123ms@300k，超线性）

路径：`notes::save` → `index::index_paths` → `index::run(generation=None)` → 尾部
`resolve_links`：遍历**全部 pending**（`links WHERE dst_note IS NULL`）行、每行一次
`resolve_target`（最多 3 条点查：path → title → h1）。悬空行永远 pending，于是**每次保存
都重解全库悬空集**（100k≈1.8 万行、300k≈5.3 万行），代价随库规模超线性涨。另有
versions AUTO_KIND 快照与 automation events 落库两次额外写。
改向：悬空集合增量维护（只 resolve 新 target；或按 target 一次批量 UPDATE），save 即回 100ms 内。

### ② get_graph top-200 <500ms ❌（6010ms@100k → 19400ms@300k，边线性 ~7.4µs/边）

`graph::full_graph` 全量物化：notes 全表 + `links DISTINCT` 全表 + `dangling_links`
逐行 resolve，随后 `to_plain` 把每条边转成 serde_json::Value 对象，dispatch 的
`trim_graph` 再 clone 裁剪——**协议铁律「无全量端点」在协议层成立、在 lib 实现层被架空**
（dispatch 截片不省成本）。RSS 峰值同源：~1.7KB/边 → 86 万边 1.46GB、260 万边 4.26GB，
1M 档 ~1040 万边外推 ~16GB / ~70s+，故 1M 档未直测（主机内存安全优先，REBUILD-PLAN §6.1
内存耗尽前科），曲线 + 代码路径已足以定位。
改向：度数聚合下沉 SQL（top-N 度数 window function / 临时度数表），lib 只回 top-N 子图。

### ③ 冷启动首屏 <2s ❌（3.3s@100k → 10.2s@300k）

两段成本：`open_vault` 全库扫描（stat 全部文件 + size/hash 比对，2.7s@100k → 8.4s@300k）
+ 首页 `list_notes` 全量物化（同 ② 的 SELECT 全表 + Value，0.53s@100k → 1.67s@300k）。
改向：open 扫描增量/后台化 + list_notes 页面化 SQL（LIMIT/OFFSET 下沉）。

### ④ RSS 稳态 ≤300MB——字面 ✅ / 负载峰值 ❌

空闲回稳 88.7MB@100k / 99MB@300k（连接池 + watch + mmap 常驻很小，字面达标）；
负载峰值 1461.8MB@100k / 4264.7MB@300k，**全部出现在 get_graph 阶段**（同 ② 的物化放大器）。
检索/列表/保存阶段的内存增长温和。若 ② 修复，峰值口径随之回到 <300MB 量级。

### ⑤ 检索 p95 <200ms——100k ✅（135.5ms）→ 300k ❌（429.4ms）

两段式 bm25（P-29b）已是优化形态，但 OR 多词的 posting list 合并随文档数线性涨
（135→429ms 对 3× 档；1M 外推 ~1.4s）。改向：查询语义 AND 优先 / 每词 top-k 归并（WAND 类），
或限制多词 OR 的展开宽度。

### ⑥ Agent 并发 ≥10 ✅（两档全过）

10/20 路 `ai_stream`（mock-ai SSE）全部完成；并发流期间穿插检索 p95 与基线差
+11%（100k）/ +0%（300k），sidecar 每请求一线程模型无干扰。「UI 零卡顿」的完整验证
需 Electron 壳接入后复测，sidecar 侧证据已足。

### ⑦ 索引构建（口径外但影响 setup）：2.7ms/篇@100k → 3.19ms/篇@300k，1M 外推 ~55-70min。

### 总判定

六项红线：**并发 ✅、RSS 稳态字面 ✅；检索（≥300k）、图谱（100k 起）、冷启动（100k 起）、
save（100k 起）四项破线**。按 REBUILD-PLAN §3「不达标即停」：阶段 1 准入被卡，
先修 ②（连带 ④ 峰值）与 ①，③ 随增量扫描/页面化缓解，⑤ 需查询语义收敛——四项均在
lib 层可修，sidecar/协议形状不动。

## 偏差登记

- 基准数据目录从 D:/ 迁到 C:/：D: 剩余 1.7GB，1M 档库 + .nova 索引需 ~4.5GB。
- 悬空链接率 2%（共享名池 500）：库的全图与保存路径对未解析链接按行逐条 resolve
  （index.rs dangling_links / resolve_links 每行一次 SQL），悬空率是该成本的直接放大器；
  真实库悬空率因人而异，报告中标注其对 graph/save 指标的敏感度。
- exe 用副本 `C:/nova-bench-1209/bench-core-1209.exe`（内容同 D:/navo-target-qa/debug/nova-core.exe，
  12-09 21:42 构建）：首轮 300k 期间 sidecar 被并行会话按进程名清理命中（nova-core 同名互杀），
  改唯一名后未再复现。零源码改动不变。
- 链接密度：100k/300k 库由补丁前生成器产出（实测 8.78/8.84 条/篇），1M 库由补丁后产出
  （~10.6 条/篇，补齐被长度预算截掉的尾部双链）。图谱外推按边数归一（~7.4µs/边），密度差不影响结论。
- 1M 档图谱未直测：外推 ~16GB 物化（主机 14.5GB 空闲物理 + 内存耗尽前科），以 100k/300k
  两实测点 + 代码路径定位代替；结论（超红线 20 倍+）不依赖外推精度。
- doc.saved 的线口头是 `automation-event{type:"doc.saved"}`（automation.rs notify 统一出口），
  不是独立事件名；首轮计数按错名字记 0，已在冒烟档修正并复核 5/5、10/10。
- AI 假端点固定端口 18081（`verify/mock-ai.js`，OpenAI SSE + loopback 无 Key 口径）。
- RSS 只采样常驻测量进程（每秒 Get-Process WorkingSet64）；冷启动的独立进程不入曲线。
- 100k 档原始 csv 已丢失：早期 run 共用一个 samples/ 目录，被后续冒烟档覆盖（每档 tag 目录
  是此教训的修复）。100k 表内数字取自首轮完整跑的控制台输出（逐项在案），csv 级复算可用
  复现 §2 命令重跑 100k 档（~12 分钟，索引断点续跑）补齐。300k/1m 档为 tag 目录原始 csv。
- 收官批 1M 库数据修复：vault-1m 的链接 resolve 中断态用单趟 SQL 补跑（与 `resolve_links` 同语义：path→title→h1 优先、排除自链；869.7s，1036 万转正 / 21.2 万保持悬空=2% 设计值）。修复只动 bench 库数据，零源码改动口径不变；修复前后 sql/数字在案（§1M 档直测补记）。
- 收官批探针 home：`home-probe-{100k,300k,1m}`（迁移计时）、`home-coldgraph`（预热关冷调）——均在 C:/nova-bench-1209/，不入库。
- 预热与 bench 的时序竞争：bench 常驻进程开库即触发预热，图谱阶段在 list/tree/search 之后（≈3 分钟），预热早已完成；若在开库后立即打图谱，首样可能自算冷调（本轮样本全命中）。预热开关验证用 `--coldgraph` 探针单独取证。
- 深分页/树/检索等本批未覆盖项的对照数字（local_graph、检索 p95、冷启动）取自同 exe 同机同口径复测，与前批唯一差异 = 本批三件 + 四修复（SaveResolve/GraphStream/LazyBoot/OpenScan）首次进入 bench 二进制——前批 12-09 数字取自 bench-core-1209.exe（不含四修复），两列差异是「四修复+本批三件」的合并效果。
