//! 图谱数据：节点是笔记，边是已解析的双链。

use rusqlite::{Connection, OptionalExtension, params_from_iter};
use serde::Serialize;
use ts_rs::TS;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use crate::index;
use crate::state::{self, App};
use crate::util::{root_key, Res};

#[derive(TS, Serialize, Clone)]
pub struct GraphNode {
    pub id: i64,
    pub path: String,
    pub title: String,
    /// 顶层文件夹
    pub group: String,
    /// true = 悬空链接的假节点：目标不存在（已删除或尚未创建），`id` 为负数，`path` 是目标文本
    pub dangling: bool,
    /// 文件 mtime（毫秒）；悬空假节点为 0（T-63 时间轴生长：近期亮→久远暗 + 生长滑杆）
    pub mtime: i64,
    /// 库内标签（tags 表，字典序）；悬空假节点为空（T-63 标签筛选）
    pub tags: Vec<String>,
}

#[derive(TS, Serialize, Clone)]
pub struct GraphEdge {
    pub src: i64,
    pub dst: i64,
}

#[derive(TS, Serialize, Clone)]
pub struct GraphData {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

/// tags 表 → note_id → 标签清单（按标签字典序）；图谱节点在出口处统一贴标签
fn tag_map(conn: &Connection) -> rusqlite::Result<HashMap<i64, Vec<String>>> {
    let mut stmt = conn.prepare("SELECT note_id, tag FROM tags ORDER BY note_id, tag")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
    let mut map: HashMap<i64, Vec<String>> = HashMap::new();
    for row in rows {
        let (id, tag) = row?;
        map.entry(id).or_default().push(tag);
    }
    Ok(map)
}

fn nodes(conn: &Connection) -> rusqlite::Result<Vec<GraphNode>> {
    // 输出顺序固定（按路径），图谱每次渲染一致
    let mut stmt = conn.prepare("SELECT id, path, title, mtime FROM notes ORDER BY path")?;
    let rows = stmt.query_map([], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?))
    })?;
    let tags = tag_map(conn)?;
    let mut nodes = Vec::new();
    for row in rows {
        let (id, path, title, mtime) = row?;
        let group = path.split('/').next().unwrap_or("").to_string();
        nodes.push(GraphNode {
            id,
            path,
            title,
            group,
            dangling: false,
            mtime,
            tags: tags.get(&id).cloned().unwrap_or_default(),
        });
    }
    Ok(nodes)
}

fn edges(conn: &Connection) -> rusqlite::Result<Vec<GraphEdge>> {
    // 目标尚未出现的链接（dst_note 为空）不成边；同一对笔记的多条链接只算一条边
    let mut stmt = conn.prepare("SELECT DISTINCT src_note, dst_note FROM links WHERE dst_note IS NOT NULL ORDER BY src_note, dst_note")?;
    let rows = stmt.query_map([], |r| Ok(GraphEdge { src: r.get(0)?, dst: r.get(1)? }))?;
    rows.collect()
}

pub fn graph(app: &App, root: &str) -> Res<GraphData> {
    app.db().with_read(root, |c| full_graph(c))
}

/// 全库节点、边与悬空假节点（F4）：每个未解析目标一个假节点（负 id），源笔记到它的边保留
fn full_graph(conn: &Connection) -> rusqlite::Result<GraphData> {
    let mut nodes = nodes(conn)?;
    let mut edges = edges(conn)?;
    let mut ids = std::collections::HashMap::<String, i64>::new();
    for (src, target) in index::dangling_links(conn)? {
        let next = -(ids.len() as i64) - 1;
        let id = *ids.entry(target.clone()).or_insert(next);
        nodes.push(GraphNode { id, path: target.clone(), title: target, group: String::new(), dangling: true, mtime: 0, tags: Vec::new() });
        edges.push(GraphEdge { src, dst: id });
    }
    Ok(GraphData { nodes, edges })
}

/// 悬空假边集（与 `index::dangling_links` 同语义：未解析、排除自链、DISTINCT (src,target)）。
/// 自链判定复刻 `resolve_target` 的三分支（完整路径 → 标题 → h1，标题/h1 同值取最小 id），
/// 先按 DISTINCT target 一次解析再折回 pending 行——解析代价与悬空名数量成正比而非行数。
const DAN_SQL: &str = "WITH pend AS (SELECT src_note AS s, target FROM links WHERE dst_note IS NULL), \
    res AS (SELECT x.target AS target, MIN(COALESCE(np.id, nt.id, nh.id)) AS rid FROM \
        (SELECT DISTINCT target FROM pend) x \
        LEFT JOIN notes np ON np.path = x.target || '.md' \
        LEFT JOIN notes nt ON nt.title = x.target \
        LEFT JOIN notes nh ON nh.h1 = x.target GROUP BY x.target) \
    SELECT p.s AS s, p.target AS target FROM pend p JOIN res r ON r.target = p.target \
    WHERE r.rid IS NOT p.s GROUP BY p.s, p.target";

/// IN 列表占位符
fn ph(n: usize) -> String {
    std::iter::repeat("?").take(n).collect::<Vec<_>>().join(",")
}

/// get_graph 的 top-N 聚合（dispatch 铁律「无全量端点」）：度数、排序与截断全部下推到 SQL，
/// 只物化保留节点（≤ max_nodes）与其子图边，serde 只序列化结果集——内存不随总边数线性。
/// 语义与「full_graph + 旧 dispatch trim_graph」逐项一致：
/// 度 = 无向边数（resolved 的 DISTINCT (src,dst) 对 + 悬空假边行）；
/// 排序 = 度降序 → 同度真实笔记（正 id）优先于悬空假节点（负 id）→ id 升序；
/// 节点保持库内原顺序（真实按路径在前，假节点按 target 首现序在后），
/// 边只留两端都在保留集里的（resolved 在前按 (src,dst) 升序，悬空在后按 (target,src) 升序）。
/// 同版本（data_version）同档位的重复调用直接命中缓存——图谱度数只随链接变更而变，
/// 读池连接全部只读（自身永不写库），写连接的任何提交都会推高读侧 data_version，失效判定可靠。
pub fn top_graph(app: &App, root: &str, max_nodes: usize) -> Res<GraphData> {
    let key = root_key(root);
    app.db().with_read(root, |c| -> Result<GraphData, rusqlite::Error> {
        let version: i64 = c.query_row("PRAGMA data_version", [], |r| r.get(0))?;
        if let Ok(map) = TOP_CACHE.lock() {
            if let Some((v, slots)) = map.get(&key) {
                if *v == version {
                    if let Some(hit) = slots.get(&max_nodes) {
                        return Ok(hit.as_ref().clone());
                    }
                }
            }
        }
        // 事务快照内计算：多条语句看到同一版本；data_version 在同一快照内读取，缓存登记才可靠
        let tx = c.unchecked_transaction()?;
        let data = top_graph_sql(c, max_nodes)?;
        tx.commit()?;
        if let Ok(mut map) = TOP_CACHE.lock() {
            let entry = map.entry(key).or_insert_with(|| (version, HashMap::new()));
            if entry.0 != version {
                entry.0 = version;
                entry.1.clear();
            }
            let slots = &mut entry.1;
            if !slots.contains_key(&max_nodes) && slots.len() >= TOP_CACHE_SLOTS {
                slots.clear(); // 档位满：整体让位（保留集有界，重算一次即可）
            }
            slots.insert(max_nodes, std::sync::Arc::new(data.clone()));
        }
        Ok(data)
    })
}

/// top-N 结果缓存：库 → (data_version, max_nodes → 结果)。读池只读、写集中单连接，
/// data_version 的推高即「库已变更」的可靠信号（S8 读写分离的结构保证）。
static TOP_CACHE: LazyLock<Mutex<HashMap<String, (i64, HashMap<usize, std::sync::Arc<GraphData>>)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
const TOP_CACHE_SLOTS: usize = 8;

/// 索引收口后的后台预热（容量门③ / FixGraphStream 遗留）：把协议缺省档位与 sidecar 上限
/// 档位的图缓存算好，开库后的首次图谱直接命中缓存——p95 不再含冷调聚合。
/// 失败静默：只记日志，绝不影响开库主流程（开关见 `settings.graph_prewarm`，默认开）。
pub fn prewarm(app: &App, root: &str) {
    let app = app.clone();
    let root = root.to_string();
    let _ = std::thread::Builder::new().name("nova-graph-prewarm".into()).spawn(move || {
        for n in PREWARM_NODES {
            if let Err(e) = top_graph(&app, &root, n) {
                tracing::warn!("graph prewarm {root} top-{n}: {e}");
                return;
            }
        }
    });
}

/// 协议档位（nova-core dispatch 与桌面壳同口径）：200 = 容量合同 top-200，5000 = sidecar 上限
pub const GRAPH_NODES_DEFAULT: usize = 200;
pub const GRAPH_NODES_MAX: usize = 5000;
/// 预热档位 = 上述两档
const PREWARM_NODES: [usize; 2] = [GRAPH_NODES_DEFAULT, GRAPH_NODES_MAX];

fn top_graph_sql(conn: &Connection, max_nodes: usize) -> rusqlite::Result<GraphData> {
    // ① 选保留集：快路径 = 候选裁剪 + 对候选精算；判定不成立时回退全量精确排名（见下）
    let (reals, fakes) = match top_candidates(conn, max_nodes)? {
        Some(pair) => pair,
        None => full_rank(conn, max_nodes)?,
    };
    emit_subgraph(conn, &reals, &fakes)
}

/// 候选池大小：N 的 20 倍（钳 512..8000）——覆盖度数平衡节点落榜的余量，绑定参数总量仍远低于 SQLite 上限
fn candidate_cap(max_nodes: usize) -> usize {
    max_nodes.saturating_mul(20).clamp(512, 8000)
}

/// 快路径：原始触碰数（COUNT(*)，≥ 真实度数的上界）来自两次覆盖索引序流式扫描——
/// 不取行、不去重，代价与总边数线性但只进 SQLite 的有界 top-K；
/// 对候选再精算真实度数并排序取前 N。返回 None = 快路径不可证安全（走回退）。
fn top_candidates(conn: &Connection, max_nodes: usize) -> rusqlite::Result<Option<(Vec<i64>, Vec<i64>)>> {
    let k = candidate_cap(max_nodes);
    // 边界值：名单满时为第 K 名的触碰数（未满 = 所有候选都在，边界记 0）。
    // 并列名次按 (触碰数, id) 排序，落榜者的触碰数只保证 ≤ 边界值（可能相等），
    // 所以安全判定必须严格小于（见下）。
    let (src_top, src_min) = top_touch(conn, "src_note", k)?;
    let (dst_top, dst_min) = top_touch(conn, "dst_note", k)?;
    let (fake_top, fake_min) = top_fake(conn, k)?;

    // 候选 = 三张名单的并集（去重）
    let mut cand: Vec<i64> = src_top.iter().chain(dst_top.iter()).map(|(id, _)| *id).collect();
    cand.extend(fake_top.iter().map(|(id, _)| *id));
    cand.sort_unstable();
    cand.dedup();

    // 假节点触碰数即精确度数；真实候选精算：两端各一次 COUNT(DISTINCT)（按候选索引定位）
    let placeholders = cand.iter().map(|_| "(?)").collect::<Vec<_>>().join(",");
    let sql = format!(
        "WITH cand(id) AS (VALUES {placeholders}), \
         sdeg AS (SELECT l.src_note AS id, COUNT(DISTINCT l.dst_note) AS c FROM cand JOIN links l ON l.src_note = cand.id \
                  WHERE l.dst_note IS NOT NULL GROUP BY l.src_note), \
         ddeg AS (SELECT l.dst_note AS id, COUNT(DISTINCT l.src_note) AS c FROM cand JOIN links l ON l.dst_note = cand.id \
                  WHERE l.dst_note IS NOT NULL GROUP BY l.dst_note), \
         dansrc AS (SELECT s AS id, COUNT(*) AS c FROM ({DAN_SQL}) GROUP BY s) \
         SELECT c.id, COALESCE(s.c, 0) + COALESCE(d.c, 0) + COALESCE(ds.c, 0) AS deg FROM cand c \
         LEFT JOIN sdeg s ON s.id = c.id LEFT JOIN ddeg d ON d.id = c.id LEFT JOIN dansrc ds ON ds.id = c.id WHERE c.id > 0",
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut ranked: Vec<(i64, i64)> =
        stmt.query_map(params_from_iter(cand.iter().copied()), |r| Ok((r.get::<_, i64>(1)?, r.get::<_, i64>(0)?)))?
            .collect::<rusqlite::Result<_>>()?;

    // full_graph 的假节点按 (src,target) 行重复建点、trim 的 take(N) 按行占坑——排名流同构复刻
    for (id, c) in &fake_top {
        ranked.extend(std::iter::repeat((*c, *id)).take(*c as usize));
    }
    ranked.sort_unstable_by(|a, b| b.0.cmp(&a.0).then((b.1 > 0).cmp(&(a.1 > 0))).then(a.1.cmp(&b.1)));

    // 可证安全：第 N 名的真实度数 t_N 严格压住一切落榜者的真实度数。
    // 落榜真实笔记：触碰数 ≤ s_min 与 ≤ d_min（并列边界可能取等）⇒ 真实 ≤ s_min + d_min；
    // 落榜假节点：触碰数 ≤ f_min。任一 ≥ t_N 即不可证（度 0 兜底流走回退）。
    let Some(&(t_n, _)) = ranked.get(max_nodes.saturating_sub(1)) else {
        return Ok(None);
    };
    if t_n < 1 || src_min + dst_min >= t_n || fake_min >= t_n {
        return Ok(None);
    }
    let mut kept: Vec<i64> = ranked.into_iter().take(max_nodes).map(|(_, id)| id).collect();
    kept.sort_unstable();
    kept.dedup();
    let reals: Vec<i64> = kept.iter().copied().filter(|id| *id > 0).collect();
    let fakes: Vec<i64> = kept.iter().copied().filter(|id| *id < 0).collect();
    Ok(Some((reals, fakes)))
}

/// 单方向原始触碰数 top-K：覆盖索引序流式聚合（GROUP BY 走索引序，无临时表），只留前 K
fn top_touch(conn: &Connection, col: &str, k: usize) -> rusqlite::Result<(Vec<(i64, i64)>, i64)> {
    let null_filter = if col == "dst_note" { "WHERE dst_note IS NOT NULL " } else { "" };
    let sql = format!("SELECT {col} AS id, COUNT(*) AS c FROM links {null_filter}GROUP BY {col} ORDER BY c DESC, id ASC LIMIT ?1");
    top_list(conn, &sql, k)
}

/// 悬空假节点的触碰数 top-K（= 精确度数，假边不经历 (src,dst) 去重）
fn top_fake(conn: &Connection, k: usize) -> rusqlite::Result<(Vec<(i64, i64)>, i64)> {
    let sql = format!(
        "WITH dan AS (SELECT s, target FROM ({DAN_SQL}) GROUP BY s, target), \
         fake AS (SELECT target, -DENSE_RANK() OVER (ORDER BY target) AS id FROM (SELECT target FROM dan GROUP BY target)), \
         dane AS (SELECT f.id AS id, d.s AS s FROM dan d JOIN fake f ON f.target = d.target) \
         SELECT id, COUNT(*) AS c FROM dane GROUP BY id ORDER BY c DESC, id ASC LIMIT ?1"
    );
    top_list(conn, &sql, k)
}

fn top_list(conn: &Connection, sql: &str, k: usize) -> rusqlite::Result<(Vec<(i64, i64)>, i64)> {
    let mut stmt = conn.prepare(sql)?;
    let rows: Vec<(i64, i64)> =
        stmt.query_map([k as i64], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?.collect::<rusqlite::Result<_>>()?;
    let min = if rows.len() == k { rows.last().map(|(_, c)| *c).unwrap_or(0) } else { 0 };
    Ok((rows, min))
}

/// 回退：度数→排序→截断一次入库（全量精确，语义同构但代价与总边数线性）。
/// 只在快路径不可证安全时走到——大库正常数据的快路径不会触达这里。
fn full_rank(conn: &Connection, max_nodes: usize) -> rusqlite::Result<(Vec<i64>, Vec<i64>)> {
    let rank_sql = format!(
        "WITH dan AS (SELECT s, target FROM ({DAN_SQL}) GROUP BY s, target), \
         fake AS (SELECT target, -DENSE_RANK() OVER (ORDER BY target) AS id FROM (SELECT target FROM dan GROUP BY target)), \
         dane AS (SELECT d.s AS s, f.id AS d FROM dan d JOIN fake f ON f.target = d.target), \
         e AS (SELECT src_note AS s, dst_note AS d FROM links WHERE dst_note IS NOT NULL GROUP BY src_note, dst_note \
               UNION ALL SELECT s, d FROM dane), \
         deg AS (SELECT id, SUM(c) AS deg FROM (SELECT s AS id, COUNT(*) AS c FROM e GROUP BY s \
                UNION ALL SELECT d AS id, COUNT(*) AS c FROM e GROUP BY d) GROUP BY id) \
         SELECT id FROM (SELECT id, deg FROM deg WHERE id > 0 \
                UNION ALL SELECT d AS id, COUNT(*) OVER (PARTITION BY d) AS deg FROM dane \
                UNION ALL SELECT n.id AS id, 0 AS deg FROM notes n WHERE n.id NOT IN (SELECT id FROM deg)) \
         ORDER BY deg DESC, (id > 0) DESC, id ASC LIMIT ?1"
    );
    let mut stmt = conn.prepare(&rank_sql)?;
    // full_graph 给假节点按 (src,target) 行重复建点，trim 的 take(N) 按行占坑（同 id 多行会吃掉
    // 多个名额）——这里同构：LIMIT 作用在含重复假节点的排名流上，再对 id 去重
    let mut kept: Vec<i64> = stmt.query_map([max_nodes as i64], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
    kept.sort_unstable();
    kept.dedup();
    let reals: Vec<i64> = kept.iter().copied().filter(|id| *id > 0).collect();
    let fakes: Vec<i64> = kept.iter().copied().filter(|id| *id < 0).collect();
    Ok((reals, fakes))
}

/// 保留集 → 节点与子图边（节点保持库内原顺序，边只留两端都在保留集里的，序与 full_graph 一致）
fn emit_subgraph(conn: &Connection, reals: &[i64], fakes: &[i64]) -> rusqlite::Result<GraphData> {
    let reals: Vec<i64> = reals.to_vec();
    let fakes: Vec<i64> = fakes.to_vec();

    let mut nodes = Vec::new();
    // ② 真实节点：保持库内路径序（与 nodes() 同序）
    if !reals.is_empty() {
        let sql = format!("SELECT id, path, title, mtime FROM notes WHERE id IN ({}) ORDER BY path", ph(reals.len()));
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(reals.iter().copied()), |r| {
            let (id, path, title, mtime) = (
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            );
            let group = path.split('/').next().unwrap_or("").to_string();
            Ok(GraphNode { id, path, title, group, dangling: false, mtime, tags: Vec::new() })
        })?;
        nodes.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
        // 保留集内的真实节点统一贴标签（一次装全 tags 表 map，与节点同量级）
        let tags = tag_map(conn)?;
        for n in nodes.iter_mut().take_while(|n| !n.dangling) {
            n.tags = tags.get(&n.id).cloned().unwrap_or_default();
        }
    }
    // ③ 悬空假节点：按 (target,src) 行逐行建点（full_graph 的重复点行为），顺序 = 追加序
    if !fakes.is_empty() {
        let sql = format!(
            "WITH dan AS (SELECT s, target FROM ({DAN_SQL}) GROUP BY s, target), \
             fake AS (SELECT target, -DENSE_RANK() OVER (ORDER BY target) AS id FROM (SELECT target FROM dan GROUP BY target)), \
             dane AS (SELECT d.target AS target, d.s AS s, f.id AS id FROM dan d JOIN fake f ON f.target = d.target \
                      WHERE f.id IN ({})) \
             SELECT target, id FROM dane ORDER BY target, s",
            ph(fakes.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(fakes.iter().copied()), |r| {
            let (target, id) = (r.get::<_, String>(0)?, r.get::<_, i64>(1)?);
            Ok(GraphNode { id, path: target.clone(), title: target, group: String::new(), dangling: true, mtime: 0, tags: Vec::new() })
        })?;
        nodes.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
    }

    let mut edges = Vec::new();
    // ④ 子图边 resolved 段：两端都在保留集里，按 (src,dst) 升序（与 edges() 同序）
    if !reals.is_empty() {
        let sql = format!(
            "SELECT src_note, dst_note FROM links WHERE dst_note IS NOT NULL AND src_note IN ({}) \
             AND dst_note IN ({}) GROUP BY src_note, dst_note ORDER BY src_note, dst_note",
            ph(reals.len()),
            ph(reals.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let binds = params_from_iter(reals.iter().copied().chain(reals.iter().copied()));
        let rows = stmt.query_map(binds, |r| Ok(GraphEdge { src: r.get(0)?, dst: r.get(1)? }))?;
        edges.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
    }
    // ⑤ 子图边悬空段：按 (target,src) 升序（dangling_links 的序）
    if !reals.is_empty() && !fakes.is_empty() {
        let sql = format!(
            "WITH dan AS (SELECT s, target FROM ({DAN_SQL}) GROUP BY s, target), \
             fake AS (SELECT target, -DENSE_RANK() OVER (ORDER BY target) AS id FROM (SELECT target FROM dan GROUP BY target)), \
             dane AS (SELECT d.s AS s, f.id AS d, d.target AS target FROM dan d JOIN fake f ON f.target = d.target \
                      WHERE f.id IN ({}) AND d.s IN ({})) \
             SELECT s, d FROM dane ORDER BY target, s",
            ph(fakes.len()),
            ph(reals.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let binds = params_from_iter(fakes.iter().copied().chain(reals.iter().copied()));
        let rows = stmt.query_map(binds, |r| Ok(GraphEdge { src: r.get(0)?, dst: r.get(1)? }))?;
        edges.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
    }
    Ok(GraphData { nodes, edges })
}

/// 局部图谱的默认子图深度与邻居上限（与前端 LocalGraph 的 DEPTH / MAX_NEIGHBORS 同值）
pub const DEFAULT_DEPTH: usize = 2;
pub const DEFAULT_MAX: usize = 24;

/// 局部图谱数据：子图节点与边，加上因超出上限没画出来的邻居数
#[derive(Serialize)]
pub struct LocalGraphData {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    pub omitted: usize,
}

/// 局部图谱（S7⑤）：以 `path` 为中心、`depth` 跳以内的子图，邻居按全库度数取最高的 `max` 个。
/// 在库旁就地 BFS，只取需要的邻居——不再把全库节点与边拉到前端再裁剪。
/// 笔记不在库里（尚未索引）返回 None。邻居排序、悬空节点语义与旧的前端裁剪逐项一致。
pub fn local_graph(conn: &Connection, path: &str, depth: usize, max: usize) -> rusqlite::Result<Option<LocalGraphData>> {
    let me: Option<i64> = conn.query_row("SELECT id FROM notes WHERE path = ?1", [path], |r| r.get(0)).optional()?;
    let Some(me) = me else {
        return Ok(None);
    };
    let graph = full_graph(conn)?;

    // 无向邻接表（插入顺序 = 边序，BFS 的同层排序按它稳定进行）与全库度数（每条边双向各计一次）
    let mut adj: std::collections::HashMap<i64, Vec<i64>> = std::collections::HashMap::new();
    let mut degree: std::collections::HashMap<i64, usize> = std::collections::HashMap::new();
    for e in &graph.edges {
        adj.entry(e.src).or_default().push(e.dst);
        adj.entry(e.dst).or_default().push(e.src);
        *degree.entry(e.src).or_default() += 1;
        *degree.entry(e.dst).or_default() += 1;
    }
    let by_degree_desc =
        |a: &i64, b: &i64| degree.get(b).copied().unwrap_or(0).cmp(&degree.get(a).copied().unwrap_or(0));

    // BFS：一圈一圈往外扩，跳数越近越优先（同层按度数）；只保留前 `max` 个
    let mut seen: std::collections::HashSet<i64> = std::collections::HashSet::from([me]);
    let mut ranked: Vec<i64> = Vec::new();
    let mut frontier = vec![me];
    for _ in 0..depth {
        let mut next = Vec::new();
        for id in &frontier {
            let mut ns: Vec<i64> = adj
                .get(id)
                .map(|list| list.iter().copied().filter(|x| !seen.contains(x) && *x != me).collect())
                .unwrap_or_default();
            ns.sort_by(by_degree_desc);
            for n in ns {
                if seen.insert(n) {
                    ranked.push(n);
                    next.push(n);
                }
            }
        }
        frontier = next;
    }
    let selected: std::collections::HashSet<i64> = ranked.iter().take(max).copied().chain([me]).collect();
    // 全库里两跳内的邻居总数（截断提示用）：不做排序与截断的纯 BFS
    let near = {
        let mut near: std::collections::HashSet<i64> = std::collections::HashSet::from([me]);
        let mut frontier = vec![me];
        for _ in 0..depth {
            let mut next = Vec::new();
            for id in &frontier {
                for n in adj.get(id).into_iter().flatten() {
                    if !near.contains(n) && *n != me {
                        near.insert(*n);
                        next.push(*n);
                    }
                }
            }
            frontier = next;
        }
        near
    };
    // near 含中心本身，两个集合都去掉它再相减（与前端展示「另有 n 篇未显示」同一口径）
    let omitted = (near.len() - 1).saturating_sub(selected.len() - 1);
    Ok(Some(LocalGraphData {
        nodes: graph.nodes.into_iter().filter(|n| selected.contains(&n.id)).collect(),
        edges: graph.edges.into_iter().filter(|e| selected.contains(&e.src) && selected.contains(&e.dst)).collect(),
        omitted,
    }))
}

#[tauri::command]
pub async fn get_graph(handle: tauri::AppHandle, root: String) -> Result<GraphData, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| graph(app, &root)).await
}

#[tauri::command]
pub async fn get_local_graph(
    handle: tauri::AppHandle,
    root: String,
    path: String,
    depth: Option<usize>,
    max: Option<usize>,
) -> Result<Option<LocalGraphData>, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| {
        app.db()
            .with_read(&root, |c| local_graph(c, &path, depth.unwrap_or(DEFAULT_DEPTH), max.unwrap_or(DEFAULT_MAX)))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index;
    use rusqlite::params;
    use std::collections::{HashMap, HashSet};
    use crate::util::test_dir;
    use std::fs;

    #[test]
    fn graph_has_resolved_edges_and_dangling_nodes() {
        let dir = test_dir("graph");
        for (rel, body) in [
            ("g/a.md", "# 甲\n\n[[乙]] [[丙]]\n"),
            ("g/b.md", "# 乙\n\n[[甲]] [[g/a#标题|别名]]\n"),
            ("h/c.md", "# 丙\n\n[[丁]]\n"),
        ] {
            let path = dir.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        let g = graph(&app, &root).unwrap();
        let dangling_ids = g.nodes.iter().filter(|n| n.dangling).map(|n| n.id).collect::<Vec<_>>();
        assert_eq!(dangling_ids.len(), 1, "指向不存在的「丁」是悬空节点（负 id）");
        assert!(dangling_ids[0] < 0);
        assert_eq!(g.nodes.iter().find(|n| n.dangling).unwrap().title, "丁");
        let resolved = g
            .edges
            .iter()
            .filter(|e| !dangling_ids.contains(&e.dst))
            .count();
        assert_eq!(
            resolved, 3,
            "甲↔乙 两条加 丙→甲 一条；同一对笔记的多条链接只算一条边"
        );
        assert!(
            g.edges.iter().any(|e| e.src == g.nodes.iter().find(|n| n.path == "h/c.md").unwrap().id
                && dangling_ids.contains(&e.dst)),
            "源笔记到悬空节点的边保留"
        );
    }

    /// T-63：图谱节点带 mtime（毫秒）与库内标签；全量与 top-N 两条路都带；悬空假节点为 0/空
    #[test]
    fn graph_nodes_carry_mtime_and_tags() {
        let dir = test_dir("graph-node-meta");
        write(&dir, "t/a.md", "# 甲\n\n[[乙]] #项目 甲正文\n");
        write(&dir, "t/b.md", "---\ntags: [项目, 阅读]\n---\n\n# 乙\n\n[[甲]]\n");
        write(&dir, "t/c.md", "# 丙\n\n[[不存在的目标]]\n");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();

        let g = graph(&app, &root).unwrap();
        let a = g.nodes.iter().find(|n| n.path == "t/a.md").unwrap();
        assert!(a.mtime > 0, "真实节点带 mtime（毫秒）");
        assert_eq!(a.tags, vec!["项目"], "行内 #标签 入图谱节点");
        let b = g.nodes.iter().find(|n| n.path == "t/b.md").unwrap();
        assert_eq!(b.tags, vec!["阅读", "项目"], "frontmatter tags 计入且按 SQLite 二进制字典序");
        let fake = g.nodes.iter().find(|n| n.dangling).unwrap();
        assert_eq!((fake.mtime, fake.tags.as_slice()), (0, &[][..]), "悬空假节点 mtime 0 / 无标签");

        let top = top_graph(&app, &root, 100).unwrap();
        let ta = top.nodes.iter().find(|n| n.path == "t/a.md").unwrap();
        assert_eq!(ta.mtime, a.mtime, "top-N 路径同样带 mtime");
        assert_eq!(ta.tags, vec!["项目"], "top-N 路径同样带标签");
    }


    fn write(dir: &std::path::Path, rel: &str, body: &str) {
        let path = dir.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    /// S7⑤：局部图谱只返回以当前笔记为中心的子图——中心、按度数取舍的邻居、悬空节点与 omitted 计数
    #[test]
    fn local_graph_returns_a_centered_bounded_subgraph() {
        let dir = test_dir("local-graph");
        // 星型：hub 连 6 篇叶子；leaf0 另外指向 deep（hub 的二跳邻居）
        let mut links = String::new();
        for i in 0..6 {
            let extra = if i == 0 { " [[deep]]" } else { "" };
            write(&dir, &format!("leaf{i}.md"), &format!("# 叶{i}\n\n[[hub]]{extra}\n"));
            links.push_str(&format!("[[leaf{i}]] "));
        }
        write(&dir, "hub.md", &format!("# 中心\n\n{links}\n"));
        write(&dir, "deep.md", "# 深处\n\n被 leaf0 链接\n");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();

        let local = |depth: usize, max: usize| {
            app.db().with(&root, |c| local_graph(c, "hub.md", depth, max)).unwrap().unwrap()
        };
        let result = local(DEFAULT_DEPTH, DEFAULT_MAX);
        assert_eq!(result.nodes.iter().filter(|n| n.path == "hub.md").count(), 1, "中心在子图里");
        assert_eq!(result.omitted, 0, "没有超出上限：无省略");
        assert!(result.nodes.iter().any(|n| n.path == "deep.md"), "深度 2 覆盖到 leaf0 的邻居");
        let one = local(1, DEFAULT_MAX);
        assert!(!one.nodes.iter().any(|n| n.path == "deep.md"), "深度 1 不含二跳邻居");

        // 邻居超上限：只留度数最高的 max 个，其余计入 omitted
        let small = local(DEFAULT_DEPTH, 3);
        assert_eq!(small.nodes.len(), 4, "中心 + 3 个邻居");
        assert_eq!(small.omitted, 4, "两跳内共 7 个邻居（6 叶 + deep），画了 3 个：省 4 个");
        assert!(
            small.nodes.iter().all(|n| n.path == "hub.md" || n.path.starts_with("leaf")),
            "deep 是二跳邻居，同层排序里排在度数并列的一跳叶子之后：{:?}",
            small.nodes.iter().map(|n| n.path.as_str()).collect::<Vec<_>>()
        );
        assert!(
            small.edges.iter().all(|e| small.nodes.iter().any(|n| n.id == e.src) && small.nodes.iter().any(|n| n.id == e.dst)),
            "子图的边两端都在子图里"
        );

        // 悬空：hub2 引用了不存在的目标，它是负 id 的悬空邻居
        write(&dir, "hub2.md", "# 中心二\n\n[[不存在]]\n");
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        let with_dangling = app.db().with(&root, |c| local_graph(c, "hub2.md", 1, 5)).unwrap().unwrap();
        assert!(with_dangling.nodes.iter().any(|n| n.dangling && n.path == "不存在"), "悬空目标按假节点返回");

        // 中心不在库里：None（前端显示「该笔记不在当前知识库中」）
        let missing = app.db().with(&root, |c| local_graph(c, "没有.md", 2, 5)).unwrap();
        assert!(missing.is_none());
    }

    // ---------- top_graph（get_graph 的 SQL top-N 聚合） ----------

    /// dispatch trim_graph 的结构化参考实现：top_graph 的零漂移基准
    fn reference_trim(full: &GraphData, max_nodes: usize) -> GraphData {
        let mut degree: HashMap<i64, usize> = HashMap::new();
        for e in &full.edges {
            *degree.entry(e.src).or_default() += 1;
            *degree.entry(e.dst).or_default() += 1;
        }
        let mut ranked: Vec<(i64, usize)> =
            full.nodes.iter().map(|n| (n.id, degree.get(&n.id).copied().unwrap_or(0))).collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then((b.0 > 0).cmp(&(a.0 > 0))).then(a.0.cmp(&b.0)));
        let keep: HashSet<i64> = ranked.into_iter().take(max_nodes).map(|(id, _)| id).collect();
        GraphData {
            nodes: full.nodes.iter().filter(|n| keep.contains(&n.id)).cloned().collect(),
            edges: full.edges.iter().filter(|e| keep.contains(&e.src) && keep.contains(&e.dst)).map(|e| GraphEdge { src: e.src, dst: e.dst }).collect(),
        }
    }

    /// 输出形状（id/字段/顺序/边序），绕开结构体没有 PartialEq
    fn shape(g: &GraphData) -> (Vec<(i64, String, String, String, bool)>, Vec<(i64, i64)>) {
        (
            g.nodes.iter().map(|n| (n.id, n.path.clone(), n.title.clone(), n.group.clone(), n.dangling)).collect(),
            g.edges.iter().map(|e| (e.src, e.dst)).collect(),
        )
    }

    /// 零漂移基准：真索引库上，任意 N 的 top_graph 与「full_graph + 参考裁剪」逐项一致
    #[test]
    fn top_graph_matches_the_reference_trim_on_an_indexed_vault() {
        let dir = test_dir("top-graph");
        write(&dir, "g/a.md", "# 甲\n\n[[乙]] [[丙]]\n");
        write(&dir, "g/b.md", "# 乙\n\n[[甲]] [[g/a#标题|别名]]\n");
        write(&dir, "h/c.md", "# 丙\n\n[[丁]]\n");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        let full = app.db().with_read(&root, |c| full_graph(c)).unwrap();
        for n in 1..=full.nodes.len() + 2 {
            let top = app.db().with_read(&root, |c| top_graph_sql(c, n)).unwrap();
            assert_eq!(shape(&top), shape(&reference_trim(&full, n)), "max_nodes={n}");
        }
    }

    /// 下推后的语义钉子：多拼写同目标只算一条边；同度真实优先于假节点；
    /// 假 id 按 target 首现序（rank 同度比较是 id 升序，输出序是 target 升序）；
    /// 三分支自链（路径/标题/h1）都不成悬空；度 0 笔记按 id 兜底
    #[test]
    fn top_graph_semantics_survive_the_sql_pushdown() {
        let (conn, full) = tricky_fixture();
        // 双拼写（x/y 与 y → 同一篇）只算一条边：resolved 恰 4 条
        assert_eq!(full.edges.iter().filter(|e| e.dst > 0).count(), 4);
        // 自链（路径/标题/h1 三分支）都不进悬空；假 id = target 首现序：缺A=-1、缺B=-2、缺C=-3；
        // full_graph 按 (src,target) 行重复建假节点——缺失A 有两个来源，出两个同 id 节点
        let fake: Vec<(i64, String)> = full.nodes.iter().filter(|n| n.dangling).map(|n| (n.id, n.path.clone())).collect();
        assert_eq!(
            fake,
            vec![(-1, "缺失A".to_string()), (-1, "缺失A".to_string()), (-2, "缺失B".to_string()), (-3, "缺失C".to_string())]
        );
        // 度：1→3、2/3/4/5/-1→2、6/-2/-3→1、7→0；同度真实优先，假节点同度按 id 升序（-3 在 -2 前）
        for n in 1..=full.nodes.len() + 2 {
            let top = top_graph_sql(&conn, n).unwrap();
            assert_eq!(shape(&top), shape(&reference_trim(&full, n)), "max_nodes={n}");
        }
        // n=4：保留集 {1,2,3,4}——假节点 -1（度 2）让位给同度真实 2/3/4；输出序真实按路径、假节点在后
        let top4 = top_graph_sql(&conn, 4).unwrap();
        assert_eq!(top4.nodes.iter().map(|n| n.id).collect::<Vec<_>>(), vec![2, 3, 4, 1]);
        assert_eq!(top4.edges.iter().map(|e| (e.src, e.dst)).collect::<Vec<_>>(), vec![(2, 1), (3, 1), (4, 2)]);
        // n=5：第 5 名是 5（度 2 = resolved 1 + 悬空出边 1，与 2/3/4/-1 同度，真实优先）
        let top5 = top_graph_sql(&conn, 5).unwrap();
        assert_eq!(top5.nodes.iter().map(|n| n.id).collect::<Vec<_>>(), vec![2, 3, 4, 1, 5]);
        // 6 不在保留集：(5,6) 只留一端，按 trim 口径剔除
        assert_eq!(top5.edges.iter().map(|e| (e.src, e.dst)).collect::<Vec<_>>(), vec![(2, 1), (3, 1), (4, 2)]);
        // n=6：-1 进保留集，full_graph 按 (src,target) 行重复建点的两行都按原口径输出（零漂移）
        let top6 = top_graph_sql(&conn, 6).unwrap();
        assert_eq!(top6.nodes.iter().map(|n| n.id).collect::<Vec<_>>(), vec![2, 3, 4, 1, 5, -1, -1]);
        assert_eq!(
            top6.edges.iter().map(|e| (e.src, e.dst)).collect::<Vec<_>>(),
            vec![(2, 1), (3, 1), (4, 2), (1, -1), (3, -1)]
        );
    }

    /// 语义夹具：直插 SQL 造库（返回库与其 full_graph）
    fn tricky_fixture() -> (Connection, GraphData) {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        {
            let mut note = conn
                .prepare("INSERT INTO notes (path, title, h1, mtime, size, content_hash, created_at, updated_at) VALUES (?1, ?2, ?3, 0, 0, '', 0, 0)")
                .unwrap();
            for (path, title, h1) in [
                ("x/y.md", "y", ""),  // 1：「x/y」与「y」双拼写同目标；「y」自链走标题分支
                ("a.md", "a", ""),    // 2
                ("b.md", "b", ""),    // 3
                ("c.md", "c", ""),    // 4
                ("z.md", "z", ""),    // 5：经 h1 解析到 6
                ("h.md", "h", "H一"), // 6：h1 = H一（h1 分支解析 + h1 自链）
                ("zz.md", "zz", ""),  // 7：度 0 兜底
            ] {
                note.execute(params![path, title, h1]).unwrap();
            }
            let mut link = conn.prepare("INSERT INTO links (src_note, target, anchor, dst_note) VALUES (?1, ?2, '', ?3)").unwrap();
            let resolved = [(2, "y", 1), (2, "x/y", 1), (3, "y", 1), (4, "a", 2), (5, "H一", 6)];
            for (src, target, dst) in resolved {
                link.execute(params![src, target, dst]).unwrap();
            }
            for (src, target) in [(1, "缺失A"), (3, "缺失A"), (4, "缺失B"), (5, "缺失C")] {
                link.execute(params![src, target, Option::<i64>::None]).unwrap();
            }
            for (src, target) in [(3, "b"), (2, "a"), (1, "y"), (6, "H一")] {
                link.execute(params![src, target, Option::<i64>::None]).unwrap();
            }
        }
        let full = full_graph(&conn).unwrap();
        (conn, full)
    }

    /// 回退路径（快路径不可证安全时的全量精确排名）与参考裁剪逐项一致
    #[test]
    fn full_rank_fallback_matches_the_reference_trim() {
        let (conn, full) = tricky_fixture();
        for n in 1..=full.nodes.len() + 2 {
            let (reals, fakes) = full_rank(&conn, n).unwrap();
            let kept: Vec<i64> = reals.iter().chain(fakes.iter()).copied().collect();
            let got = {
                let nodes: Vec<GraphNode> = full.nodes.iter().filter(|nd| kept.contains(&nd.id)).cloned().collect();
                let edges: Vec<GraphEdge> =
                    full.edges.iter().filter(|e| kept.contains(&e.src) && kept.contains(&e.dst)).map(|e| GraphEdge { src: e.src, dst: e.dst }).collect();
                GraphData { nodes, edges }
            };
            assert_eq!(shape(&got), shape(&reference_trim(&full, n)), "fallback max_nodes={n}");
        }
    }

    /// 大库性质：聚合全在 SQL——2 万笔记 / ~30 万链接（含共享悬空名池与自链）上，
    /// top200 与参考裁剪一致；子图边按保留集索引取（查询计划无 links 全表 SCAN），
    /// 亚秒级完成（全量物化管线在此规模为秒级）
    #[test]
    fn top_graph_pushes_aggregation_into_sql() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        const NOTES: i64 = 20_000;
        const LINKS: i64 = 300_000;
        {
            let mut note = conn
                .prepare("INSERT INTO notes (path, title, h1, mtime, size, content_hash, created_at, updated_at) VALUES (?1, ?2, '', 0, 0, '', 0, 0)")
                .unwrap();
            for id in 1..=NOTES {
                note.execute(params![format!("n{id:05}.md"), format!("n{id:05}")]).unwrap();
            }
            let mut link = conn.prepare("INSERT OR IGNORE INTO links (src_note, target, anchor, dst_note) VALUES (?1, ?2, '', ?3)").unwrap();
            for k in 0..LINKS {
                let src = k % NOTES + 1;
                let dst = (k * 7919 + 13) % NOTES + 1;
                if dst == src {
                    continue; // 解析器不会给自链写 dst
                }
                link.execute(params![src, format!("n{dst:05}"), dst]).unwrap();
            }
            // 共享悬空名池（400 名 × 10 源）与自链（同 full_graph 口径 dst NULL、被自链过滤排除）
            for d in 0..400i64 {
                for s in 0..10i64 {
                    link.execute(params![(d * 37 + s * 1999) % NOTES + 1, format!("缺失{d:03}"), Option::<i64>::None]).unwrap();
                }
            }
            for i in 1..=200i64 {
                link.execute(params![i, format!("n{i:05}"), Option::<i64>::None]).unwrap();
            }
        }
        let full = full_graph(&conn).unwrap();
        let t0 = std::time::Instant::now();
        let top = top_graph_sql(&conn, 200).unwrap();
        let dt = t0.elapsed();
        assert_eq!(shape(&top), shape(&reference_trim(&full, 200)), "大库 top200 与参考裁剪零漂移");
        assert!(dt < std::time::Duration::from_secs(2), "top200 应为 SQL 聚合的亚秒级，实测 {dt:?}");
        println!("top200 @ 2万笔记/{}条链接: {:?}", full.edges.len(), dt);

        // 查询计划证据：子图边按保留集走 idx_links_src 检索，不扫 links 全表
        let sql = format!(
            "SELECT src_note, dst_note FROM links WHERE dst_note IS NOT NULL AND src_note IN ({}) \
             AND dst_note IN ({}) GROUP BY src_note, dst_note ORDER BY src_note, dst_note",
            ph(200),
            ph(200)
        );
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let binds: Vec<i64> = std::iter::repeat(1).take(400).collect();
        let plan: Vec<String> =
            stmt.query_map(params_from_iter(binds), |r| r.get::<_, String>(3)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
        println!("子图边查询计划: {plan:?}");
        let mut cstmt = conn
            .prepare("EXPLAIN QUERY PLAN SELECT src_note AS id, COUNT(*) AS c FROM links GROUP BY src_note ORDER BY c DESC, id ASC LIMIT 800")
            .unwrap();
        let cplan: Vec<String> = cstmt.query_map([], |r| r.get::<_, String>(3)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
        println!("候选扫描查询计划: {cplan:?}");
        assert!(cplan.iter().any(|p| p.contains("COVERING INDEX")), "候选扫描应为覆盖索引流式聚合：{cplan:?}");
        let joined = plan.join(" | ");
        assert!(joined.contains("SEARCH links USING"), "子图边应按保留集索引检索（V20 双向覆盖索引后可为 COVERING）：{joined}");
        assert!(!joined.contains("SCAN links"), "子图边不应全表扫描：{joined}");
    }
}
