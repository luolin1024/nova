//! 只读查询：全文搜索、笔记信息（反向链接 / 正向链接 / 标签）、标签。

use rusqlite::{Connection, OptionalExtension, ToSql};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde::Serialize;
use ts_rs::TS;

use crate::index;
use crate::state::{self, App};
use crate::util::Res;
/// 探针/单测观测：tf-index 早停命中次数与回退次数（早停 = 候选集上直接精确打分）
pub static TF_EARLY_STOP: AtomicUsize = AtomicUsize::new(0);
pub static TF_FALLBACK: AtomicUsize = AtomicUsize::new(0);

#[derive(TS, Serialize)]
pub struct SearchHit {
    pub path: String,
    pub title: String,
    pub snippet: String,
    /// bm25 取负：正分越高越相关（nova-mcp search_knowledge 的评分同源）
    pub score: f32,
    /// 首处命中词在正文里的字符偏移（SRCH-FULL-02 跳转定位用；正文没命中 = 0）
    pub offset: usize,
    /// 首处命中的查询词原样（正文没命中 = 空串，前端只跳笔记不定位）
    pub term: String,
}

#[derive(TS, Serialize)]
pub struct NoteRef {
    pub path: String,
    pub title: String,
    /// true = 悬空链接：目标不存在（已删除或尚未创建）；`path` 是链接目标文本，不是笔记路径
    pub dangling: bool,
}

#[derive(TS, Serialize)]
pub struct NoteInfo {
    pub backlinks: Vec<NoteRef>,
    pub forward: Vec<NoteRef>,
    pub tags: Vec<String>,
    /// frontmatter 键值属性（ADR-047 属性面板的数据源）；Markdown 是事实来源，面板只是投影
    pub props: Vec<(String, String)>,
}

#[derive(TS, Serialize)]
pub struct TagCount {
    pub tag: String,
    pub count: i64,
}

#[derive(Serialize)]
pub struct TagNotes {
    pub tag: String,
    pub notes: Vec<NoteRef>,
}

fn char_safe(s: &str, mut i: usize) -> usize {
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// 摘录 + 命中定位（T-62 SRCH-FULL-02）：从第一个命中词往前约 20 字节处起，取 90 个字符；
/// 返回（摘录, 命中词首的字符偏移, 命中词原样）。查询词剥引号再匹配（`"短语"` 同样落位）；
/// 正文里找不到任何词 → 偏移 0、词空。大小写折叠可能变长，偏移按 body 的字符边界取齐。
fn snippet_at(body: &str, query: &str) -> (String, usize, String) {
    let lower_body = body.to_lowercase();
    let mut hit_at = 0usize;
    let mut term = String::new();
    for word in query.split_whitespace() {
        let w = word.trim_matches('"');
        if w.is_empty() {
            continue;
        }
        if let Some(i) = lower_body.find(&w.to_lowercase()) {
            hit_at = char_safe(body, i);
            term = w.to_string();
            break;
        }
    }
    let snippet_start = char_safe(body, hit_at.saturating_sub(20));
    let snippet = body.get(snippet_start..).unwrap_or_default().chars().take(90).collect();
    let offset = body[..hit_at].chars().count();
    (snippet, offset, term)
}

/// 全文搜索：查询分词成 FTS5 短语（OR 连接），按 bm25 取前 20。
/// 两段式（P-29b，2026-12-05）：先在 FTS 里按 bm25 排出前 20 的 rowid（排序载荷只有 id 与分），
/// 再按主键回表取这 20 行的正文。同一个 bm25、同样的取前 20，排序语义不变。
pub fn find(app: &App, root: &str, query: &str) -> Res<Vec<SearchHit>> {
    find_with_limit(app, root, query, 20)
}

/// 检索并行分片数：bm25 逐行打分是 O(命中行) 的单线程热点（300k 库命中 29 万行 ≈ 180ms，
/// 1M 命中 ~97 万行 ≈ 1.8s，全程 walk 只占 ~12ms）。按 rowid 分片各取 top-K 再归并，
/// 单次查询吃满核数。分片数 ≤ READ_POOL（db.rs）；小库分片自然落空（lo > mx 即止）。
/// NOVA_SEARCH_SHARDS 仅调参探针用，不参与正式行为。
fn search_shards() -> usize {
    static SHARDS: std::sync::LazyLock<usize> = std::sync::LazyLock::new(|| {
        std::env::var("NOVA_SEARCH_SHARDS").ok().and_then(|v| v.parse().ok()).unwrap_or(16).min(16).max(1)
    });
    *SHARDS
}

/// 带上限的全文搜索（nova-mcp search_knowledge 用）；上限钳到 1..=50，语义与 [`find`] 完全一致。
/// 分片各取 top-K 后按 (bm25, rowid) 归并——SQLite 全量稳定排序的并列次序就是 rowid 序，
/// 归并结果与单连接全量扫描零漂移（单测 `sharded_search_matches_full_scan` 钉住）。
pub fn find_with_limit(app: &App, root: &str, query: &str, limit: usize) -> Res<Vec<SearchHit>> {
    find_filtered(app, root, query, &[], limit)
}

/// 全文搜索（SRCH-KW-01）：`query` 是剥掉 tag:/path: 条件的搜索词（可带 `"短语"`，引号交给
/// FTS5 短语语义）；`excl` 是 `-排除词`——以 FTS5 NOT 子句参与 MATCH（令牌级，正文含排除词
/// 的行直接出局）。NOT 优先级高于 OR，正词组先括起来；有排除词时不用 tf-index 早停
///（早停账目不含负词），走分片全量 walk，排序语义零漂移。
pub fn find_filtered(app: &App, root: &str, query: &str, excl: &[String], limit: usize) -> Res<Vec<SearchHit>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(vec![]);
    }
    let excl = excl.iter().map(|e| e.trim()).filter(|e| !e.is_empty()).collect::<Vec<_>>();
    let words = app.tokenizer().query_terms(trimmed);
    if words.is_empty() {
        return Ok(vec![]);
    }
    let limit = limit.clamp(1, 50) as i64;
    let mut match_query = if words.len() > 1 { format!("({})", words.join(" OR ")) } else { words.join(" OR ") };
    for e in &excl {
        match_query = format!("({match_query}) NOT \"{}\"", e.replace('"', "\"\""));
    }
    // tf-index 早停（V22）：单连接执行——FTS df 计数、term_tf 分带、页缓存都按「词 × 连接」
    // 驻留，走池轮换（with_read_par 每次取不同连接）会把缓存打散，1M 常见词实测 +150ms。
    // 任何账目疑点（stats 缺、词形不建账、对账不符、界打不开、预算超限）→ None/Err →
    // 回退下方分片全量 walk——就是原实现，零漂移保底。带排除词时直接回退（账目不含负词）。
    let early = if excl.is_empty() {
        let early = app.db().with_read(root, |c| tf_candidates(c, &words, limit as usize));
        match early {
            Ok(v) => v,
            Err(_) => None, // 早停内部错误视同账目疑点，回退
        }
    } else {
        None
    };
    if let Some(ranked) = early {
        TF_EARLY_STOP.fetch_add(1, Ordering::Relaxed);
        return app
            .db()
            .with_read(root, |c| fetch_hits(c, &ranked, trimmed).map_err(|e| e.to_string()));
    }
    TF_FALLBACK.fetch_add(1, Ordering::Relaxed);

    app.db().with_read_par(root, search_shards(), |conns| {
        let Some((mn, mx)) = id_bounds(&conns[0])? else {
            return Ok(Vec::<SearchHit>::new());
        };
        let k = conns.len() as i64;
        let step = ((mx - mn + 1) + k - 1) / k;
        let need = (((mx - mn + 1) + step - 1) / step) as usize;
        let taken: Vec<Connection> = conns.drain(..need).collect();
        let mq = match_query.as_str();
        let mut ranked: Vec<(i64, f64)> = Vec::new();
        std::thread::scope(|s| -> Res<()> {
            let mut handles = taken
                .into_iter()
                .enumerate()
                .map(|(i, conn)| {
                    let lo = mn + i as i64 * step;
                    let hi = (lo + step - 1).min(mx);
                    s.spawn(move || {
                        let out = shard_top(&conn, mq, lo, hi, limit);
                        (out, conn)
                    })
                })
                .collect::<Vec<_>>();
            for h in handles.drain(..) {
                let (out, conn) = h.join().map_err(|_| "检索分片线程崩溃".to_string())?;
                conns.push(conn);
                ranked.extend(out.map_err(|e| e.to_string())?);
            }
            Ok(())
        })?;
        ranked.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
        ranked.truncate(limit as usize);
        fetch_hits(&conns[0], &ranked, trimmed).map_err(|e| e.to_string())
    })
}

/// 笔记 id 范围（分片边界）；空库 None
fn id_bounds(conn: &Connection) -> Res<Option<(i64, i64)>> {
    conn.query_row("SELECT min(id), max(id) FROM notes", [], |r| {
        Ok(r.get::<_, Option<i64>>(0)?.zip(r.get::<_, Option<i64>>(1)?))
    })
    .map_err(|e| e.to_string())
}

/// 单分片：rowid 范围内的命中行按 bm25 取前 limit（与全量扫描同一段打分与排序语义）
fn shard_top(conn: &Connection, match_query: &str, lo: i64, hi: i64, limit: i64) -> rusqlite::Result<Vec<(i64, f64)>> {
    let mut stmt = conn.prepare(
        "SELECT rowid, bm25(notes_fts) FROM notes_fts WHERE notes_fts MATCH ?1 AND rowid BETWEEN ?2 AND ?3 ORDER BY 2 LIMIT ?4",
    )?;
    let rows = stmt.query_map(rusqlite::params![match_query, lo, hi, limit], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?))
    })?;
    rows.collect()
}

/// 归并后的 top id 回表取正文并拼摘要（排序载荷只有 id 与分，回表行数 = 结果数）
fn fetch_hits(conn: &Connection, ranked: &[(i64, f64)], query: &str) -> rusqlite::Result<Vec<SearchHit>> {
    if ranked.is_empty() {
        return Ok(vec![]);
    }
    let sql = format!(
        "SELECT id, path, title, body FROM notes WHERE id IN ({})",
        vec!["?"; ranked.len()].join(",")
    );
    let mut rows: HashMap<i64, (String, String, String)> = conn
        .prepare(&sql)?
        .query_map(rusqlite::params_from_iter(ranked.iter().map(|(id, _)| id)), |r| {
            Ok((
                r.get::<_, i64>(0)?,
                (r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?),
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(ranked
        .iter()
        .filter_map(|(id, score)| {
            rows.remove(id).map(|(path, title, body)| {
                let (snippet, offset, term) = snippet_at(&body, query);
                SearchHit {
                    path,
                    title,
                    snippet,
                    score: -*score as f32,
                    offset,
                    term,
                }
            })
        })
        .collect())
}
/// bm25 的 tf 饱和乘子（fts5 `fts5Bm25Function` 同形：k1=1.2、b=0.75、D=整行词元数、列权全 1）。
/// 用于早停界与候选入围（ORDER BY m）；候选终分由 Rust 同式重算（见 tf_candidates）。
fn bm25_mult(tf: i64, dl: i64, avgdl: f64) -> f64 {
    let tf = tf as f64;
    (tf * (1.2 + 1.0)) / (tf + 1.2 * (1.0 - 0.75 + 0.75 * dl as f64 / avgdl))
}

/// fts5 的 idf（`fts5Bm25GetData` 同形：ln((N−n+.5)/(n+.5))，≤0 钳 1e-6）。
/// df 直接用 FTS count（= SQLite 打分时的真值 nHit），n_row 用 stats 维护的行数。
fn bm25_idf(n_row: i64, df: i64) -> f64 {
    let idf = ((n_row - df) as f64 + 0.5) / (df as f64 + 0.5);
    let idf = idf.ln();
    if idf <= 0.0 { 1e-6 } else { idf }
}

/// 早停界的安全余量（~2%）：账目口径已由 fts5vocab 真值单测钉死（dl/tf 与 FTS 零偏差）、
/// 词形分歧由 mine==df 计数闸回退——余量只为浮点次序与「同数不同集」的极端残留兜底，
/// 不为系统性近似买单；余量越大，常见词越晚收敛（多扫一整条 tf 带）。
const CAP_MARGIN: f64 = 1.01;
const FLOOR_MARGIN: f64 = 0.99;

/// 堆外文档得分上界（Σ idf·cap，cap=未扫部分 m 上界）×CAP_MARGIN 是否仍低于
/// 候选得分下界（min idf·floor，floor=该词堆内第 limit 名的 m）×FLOOR_MARGIN。
/// 成立 ⇒ top-limit 必然 ⊆ 候选并集（堆外文档严格排在所有候选之后，余量吸收账目偏差）。
fn bound_fires(ledger: &[(String, usize, f64, i64)], heaps: &[Vec<(f64, i64)>], caps: &[f64]) -> bool {
    let mut cap_sum = 0.0;
    let mut floor_min = f64::INFINITY;
    for (ti, (_, count, idf, _)) in ledger.iter().enumerate() {
        let w = *idf * *count as f64;
        cap_sum += w * caps[ti];
        if let Some(floor) = heaps[ti].last().map(|h| h.0) {
            floor_min = floor_min.min(w * floor);
        }
    }
    floor_min.is_finite() && cap_sum * CAP_MARGIN < floor_min * FLOOR_MARGIN
}

/// 堆内保持 top-limit（m 升序，尾=堆底）；满了且 m 不超过堆底就丢弃
fn heap_push(heap: &mut Vec<(f64, i64)>, m: f64, docid: i64, limit: usize) {
    if heap.len() == limit && m <= heap[0].0 {
        return;
    }
    let pos = heap.partition_point(|e| e.0 < m);
    heap.insert(pos, (m, docid));
    if heap.len() > limit {
        heap.remove(0);
    }
}

fn unquote(q: &str) -> &str {
    q.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(q)
}

/// tf-index 早停（V22）：Some(候选) = 对候选用同式 bm25 自算打分，结果与全量 walk
/// 字节级同序同分（界成立时 top-limit ⊆ 候选；排序按 (bm25, rowid) 与全量扫描同序）；
/// None = 账目不可信/界不成立，调用方回退原实现。
///
/// 流程：每词先取 df = FTS count（真值，兼作对账基准）→ idf；再按 tf 降序扫 term_tf
/// 倒排（先 tf≥2 主区，tf=1 长尾仅在界打不开时补扫），维护 top-limit 堆；全局界
/// Σ idf·cap < min idf·floor 成立即停——堆外文档严格排在全部候选之后。tf=1 整带可跳过
/// 是 1M 常见词的关键（qualifying 只在 tf≥2 区，长尾零读取）。
/// 对账：每词扫完的总行数必须等于 FTS df，不符即回退（词形切分近似的兜底真值闸）。
fn tf_candidates(conn: &Connection, quoted: &[String], limit: usize) -> Res<Option<Vec<(i64, f64)>>> {
    let stats: Option<(i64, i64, i64, i64)> = conn
        .query_row(
            "SELECT n_row, total_dl, dl_min, dl_max FROM term_stats WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((n_row, total_dl, dl_min, _)) = stats else {
        return Ok(None);
    };
    if n_row <= 0 || total_dl <= 0 {
        return Ok(None);
    }
    let avgdl = total_dl as f64 / n_row as f64;
    let mut ledger: Vec<(String, usize, f64, i64)> = Vec::new(); // (词键, 查询出现次数, idf, df)
    for q in quoted {
        let Some(key) = crate::index::tf_key(unquote(q)) else {
            return Ok(None); // 不建账词形（标点/变音/其他文字）：回退
        };
        let df: i64 = conn
            .query_row("SELECT count(*) FROM notes_fts WHERE notes_fts MATCH ?1", [q], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if df == 0 {
            continue; // FTS 不命中：该词对任何文档得分为 0，界里权重为 0
        }
        let idf = bm25_idf(n_row, df);
        if let Some(e) = ledger.iter_mut().find(|e| e.0 == key) {
            e.1 += 1; // 同词多次出现：bm25 按短语实例逐个累加，界里按倍数计
        } else {
            ledger.push((key, 1, idf, df));
        }
    }
    if ledger.is_empty() {
        return Ok(Some(Vec::new())); // 每词 0 命中：全量 walk 同样返回空
    }
    let mut heaps: Vec<Vec<(f64, i64)>> = vec![Vec::new(); ledger.len()];
    // 候选打分需要的 (tf, dl) 账目：每词一个 docid→(tf, dl) 映射（≤5 带 × limit 条，很小）
    let mut facts: Vec<HashMap<i64, (i64, i64)>> = vec![HashMap::new(); ledger.len()];
    let mut caps = vec![2.2_f64; ledger.len()]; // 2.2 = bm25_mult 的渐近上界（k1+1）
    let mut fired = false;
    // 扫描走 SQL 分带（C 速取每带 top-limit，Rust 不逐行迭代）。带阶从高 tf 往下收：
    // [1024,∞) → [256,1024) → [64,256) → [32,64) → [16,32) → [8,16) → [4,8) → [2,4) → [1,2)。
    // 带扫完后的未扫部分 = tf<lo，界 = m(lo-1, dl_min)；界在带间成立即停——带越细，
    // 收敛点越贴近真实 qualifying 边界（1M 常见词在 tf≈7 的带上收敛，[4,8) 以下整带不读）。
    // 带内 ORDER BY m DESC 由 SQLite 按当前 avgdl 现算。
    let started = std::time::Instant::now();
    'terms: for ti in 0..ledger.len() {
        let key = ledger[ti].0.clone();
        let df = ledger[ti].3;
        for (lo, hi) in [(1024i64, i64::MAX), (256, 1024), (64, 256), (32, 64), (16, 32), (8, 16), (4, 8), (2, 4), (1, 2)] {
            if started.elapsed().as_millis() > 250 {
                return Ok(None); // 时间预算超限：不赌，回退全量 walk
            }
            let sql = format!(
                "SELECT tf, dl, docid FROM term_tf \
                 WHERE term=?1 AND tf>={lo} AND tf<{hi} \
                 ORDER BY (tf*2.2)/(tf + 1.2*(0.25 + 0.75*dl/{avgdl})) DESC LIMIT {limit}"
            );
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([&key], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            for (tf, dl, docid) in rows {
                facts[ti].insert(docid, (tf, dl));
                heap_push(&mut heaps[ti], bm25_mult(tf, dl, avgdl), docid, limit);
            }
            // 带尽：未扫的只剩 tf<lo
            caps[ti] = bm25_mult(lo - 1, dl_min, avgdl);
            if bound_fires(&ledger, &heaps, &caps) {
                fired = true;
                break 'terms;
            }
        }
        // 全部 posting 已进带评估：被堆挤掉的行 ≤ 堆底（df≤limit 时堆=全部，无挤出）
        if heaps[ti].len() as i64 == df {
            caps[ti] = 0.0;
        } else {
            caps[ti] = heaps[ti].last().map_or(0.0, |h| h.0);
        }
        if bound_fires(&ledger, &heaps, &caps) {
            fired = true;
            break 'terms;
        }
    }
    if !fired {
        return Ok(None);
    }
    let mut cands: Vec<(f64, i64)> = heaps.iter().flatten().copied().collect();
    cands.sort_by(|a, b| a.1.cmp(&b.1));
    cands.dedup_by(|a, b| a.1 == b.1);
    if cands.len() < limit {
        return Ok(None); // 候选不足 limit：全量 walk 还会补堆外行，早停结果会变短
    }
    // 候选打分自算：bm25 与 SQLite 同式同序——短语按 query 顺序逐实例累加（重复词相邻，
    // 顺序一致），idf/m 同形同参，dl/avgdl 同源（账目口径由 fts5vocab 真值单测钉死）。
    // 绕开 FTS 打分：MATCH + rowid IN 的计划仍以 MATCH 驱动，打 20 篇要扫全部命中行
    // （≈48ms@100k）；自算零 SQL。逐位一致由 `tf_index_fast_path_matches_full_scan` 钉住。
    let mut ranked: Vec<(i64, f64)> = Vec::with_capacity(cands.len());
    for (_, docid) in &cands {
        let mut score = 0.0f64;
        for q in quoted {
            let Some(key) = crate::index::tf_key(unquote(q)) else {
                unreachable!("循环开头已验证全部词形可建账");
            };
            let Some(idx) = ledger.iter().position(|e| e.0 == key) else {
                continue; // df=0 的词：FTS 同样不命中，贡献为 0
            };
            if let Some((tf, dl)) = facts[idx].get(docid) {
                score += ledger[idx].2 * bm25_mult(*tf, *dl, avgdl);
            }
        }
        ranked.push((*docid, -score));
    }
    // 与全量 walk 同一排序语义：(bm25, rowid)，截前 limit
    ranked.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
    ranked.truncate(limit);
    Ok(Some(ranked))
}

fn refs(conn: &Connection, sql: &str, key: &dyn ToSql) -> rusqlite::Result<Vec<NoteRef>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([key], |r| Ok(NoteRef { path: r.get(0)?, title: r.get(1)?, dangling: false }))?;
    rows.collect()
}

/// 笔记信息；尚未索引的笔记返回空
pub fn note_info(app: &App, root: &str, path: &str) -> Res<NoteInfo> {
    app.db().with_read(root, |c| {
        let Some(id) = c
            .query_row("SELECT id FROM notes WHERE path=?1", [path], |r| r.get::<_, i64>(0))
            .optional()?
        else {
            return Ok::<_, rusqlite::Error>(NoteInfo { backlinks: vec![], forward: vec![], tags: vec![], props: vec![] });
        };
        // 同一篇笔记用不同写法指向同一目标会有多行链接：反链 / 正向链接按笔记去重
        let backlinks = refs(
            c,
            "SELECT DISTINCT n.path, n.title FROM links l JOIN notes n ON n.id = l.src_note WHERE l.dst_note = ?1 ORDER BY n.title",
            &id,
        )?;
        let mut forward = refs(
            c,
            "SELECT DISTINCT n.path, n.title FROM links l JOIN notes n ON n.id = l.dst_note WHERE l.src_note = ?1 AND l.dst_note IS NOT NULL ORDER BY n.title",
            &id,
        )?;
        // 悬空的外链（目标已删除或尚未创建）：按目标文本展示，点击可一键重建
        for (src, target) in index::dangling_links(c)? {
            if src == id {
                forward.push(NoteRef { dangling: true, path: target.clone(), title: target });
            }
        }
        let mut stmt = c.prepare("SELECT tag FROM tags WHERE note_id=?1 ORDER BY tag")?;
        let tags = stmt.query_map([id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        // 属性从落盘正文（notes.body 存的是原文件全文）现场解析：Markdown 是事实来源（ADR-047 决策 3），
        // 非标准 YAML 按同一降级口径返回纯文本属性，面板只读不阻断
        let props = c
            .query_row("SELECT body FROM notes WHERE id=?1", [id], |r| r.get::<_, String>(0))
            .ok()
            .and_then(|body| index::frontmatter_of(&body).map(|yaml| index::parse_frontmatter(yaml).props))
            .unwrap_or_default();
        Ok(NoteInfo { backlinks, forward, tags, props })
    })
}

pub fn tags(app: &App, root: &str) -> Res<Vec<TagCount>> {
    app.db().with_read(root, |c| {
        let mut stmt = c.prepare("SELECT tag, COUNT(*) AS cnt FROM tags GROUP BY tag ORDER BY cnt DESC, tag")?;
        let rows = stmt.query_map([], |r| Ok(TagCount { tag: r.get(0)?, count: r.get(1)? }))?;
        rows.collect()
    })
}

pub fn tag_notes(app: &App, root: &str, tag: &str) -> Res<TagNotes> {
    let notes = app.db().with_read(root, |c| {
        refs(
            c,
            "SELECT n.path, n.title FROM tags t JOIN notes n ON n.id = t.note_id WHERE t.tag = ?1 ORDER BY n.title",
            &tag,
        )
    })?;
    Ok(TagNotes { tag: tag.to_string(), notes })
}

#[tauri::command]
pub async fn search(handle: tauri::AppHandle, root: String, query: String, excl: Option<Vec<String>>) -> Result<Vec<SearchHit>, String> {
    state::authorize_root(&handle, &root)?;
    let excl = excl.unwrap_or_default();
    state::blocking(handle, move |app| find_filtered(app, &root, &query, &excl, 20)).await
}

#[tauri::command]
pub async fn get_note_info(handle: tauri::AppHandle, root: String, path: String) -> Result<NoteInfo, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| note_info(app, &root, &path)).await
}

#[tauri::command]
pub async fn get_tags(handle: tauri::AppHandle, root: String) -> Result<Vec<TagCount>, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| tags(app, &root)).await
}

#[tauri::command]
pub async fn get_tag_notes(handle: tauri::AppHandle, root: String, tag: String) -> Result<TagNotes, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| tag_notes(app, &root, &tag)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index;
    use crate::util::test_dir;
    use std::fs;
    use std::path::PathBuf;
    use std::time::Instant;

    /// 建一个已索引的小库
    fn vault(name: &str, notes: &[(&str, &str)]) -> (PathBuf, App, String) {
        let dir = test_dir(name);
        for (rel, body) in notes {
            fs::write(dir.join(rel), body).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        (dir, app, root)
    }

    #[test]
    fn search_matches_tokens_and_snippets_around_the_hit() {
        let body = format!("# 甲\n\n{}这里是要找的引文内容\n", "开头".repeat(60));
        let (_dir, app, root) = vault("search", &[("a.md", &body), ("b.md", "# 乙\n\n无关内容\n")]);
        let hits = find(&app, &root, "引文").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "a.md");
        assert!(hits[0].snippet.contains("引文"), "摘要要落在命中处：{}", hits[0].snippet);
        assert!(hits[0].score > 0.0, "评分 = -bm25，正分越高越相关：{}", hits[0].score);
        assert!(find(&app, &root, "   ").unwrap().is_empty());
    }

    /// find_with_limit（nova-mcp search_knowledge）：limit 生效、排序与评分语义与 find 一致
    #[test]
    fn find_with_limit_caps_results_and_keeps_scores_positive() {
        let (_dir, app, root) = vault(
            "search-limit",
            &[
                ("a.md", "# 甲\n\n关键词在第一篇\n"),
                ("b.md", "# 乙\n\n关键词在第二篇\n"),
                ("c.md", "# 丙\n\n没有命中词\n"),
            ],
        );
        let all = find(&app, &root, "关键词").unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|h| h.score > 0.0) && all[0].score >= all[1].score, "按正分降序");
        let one = find_with_limit(&app, &root, "关键词", 1).unwrap();
        assert_eq!(one.len(), 1, "limit 生效");
        assert_eq!(one[0].path, all[0].path, "截掉的是尾部，首名不变");
        // 越界钳制：0 也至少取 1 条，超大的取全部
        assert_eq!(find_with_limit(&app, &root, "关键词", 0).unwrap().len(), 1);
        assert_eq!(find_with_limit(&app, &root, "关键词", 999).unwrap().len(), 2);
    }

    /// SRCH-KW-01：-排除词以 FTS NOT 生效（令牌级）；无排除词时与 find 全等
    #[test]
    fn find_filtered_excludes_terms_at_fts_level() {
        let (_dir, app, root) = vault(
            "search-excl",
            &[("a.md", "# 甲\n\n关键词在第一篇\n"), ("b.md", "# 乙\n\n关键词在第二篇，要排除\n")],
        );
        assert_eq!(find(&app, &root, "关键词").unwrap().len(), 2);
        let got = find_filtered(&app, &root, "关键词", &["排除".into()], 20).unwrap();
        assert_eq!(got.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), ["a.md"]);
        assert_eq!(find_filtered(&app, &root, "关键词", &[], 20).unwrap().len(), 2, "无排除词与 find 全等");
        assert!(find_filtered(&app, &root, "   ", &["排除".into()], 20).unwrap().is_empty(), "空搜索词照旧返回空");
    }

    /// T-148：`"短语"` 真短语语义——连续片段命中、词序打乱或中间插词的不命中（引号曾退化成 OR）
    #[test]
    fn quoted_phrase_matches_contiguous_sequence_only() {
        let (_dir, app, root) = vault(
            "search-phrase",
            &[
                ("a.md", "# 甲\n\n武夷山岩茶是乌龙茶的代表\n"),
                ("b.md", "# 乙\n\n乌龙茶与武夷山，岩茶另说\n"),
            ],
        );
        assert_eq!(find(&app, &root, "岩茶").unwrap().len(), 2, "无引号 OR：两篇都含岩茶");
        let phrase = find(&app, &root, "\"岩茶是乌龙茶\"").unwrap();
        assert_eq!(phrase.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), ["a.md"], "短语只命中连续片段");
        assert_eq!(phrase[0].term, "岩茶是乌龙茶", "命中词原样（剥引号）供定位");
    }

    /// SRCH-FULL-02：Hit 带命中偏移（字符计）与命中词原样，摘要照旧落在命中处
    #[test]
    fn search_hit_carries_offset_and_term() {
        let body = format!("# 甲\n\n{}这里是要找的引文内容\n", "开头".repeat(60));
        let (_dir, app, root) = vault("search-offset", &[("a.md", &body)]);
        let hits = find(&app, &root, "引文").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].term, "引文");
        let at = body.find("引文").unwrap();
        assert_eq!(hits[0].offset, body[..at].chars().count(), "偏移按字符计（前端字符串同口径）");
        assert!(hits[0].snippet.contains("引文"), "摘要要落在命中处：{}", hits[0].snippet);
        // 引号短语词同样落位（`"短语"` 语义沿既有 FTS5 口径）
        let quoted = find(&app, &root, "\"引文\"").unwrap();
        assert_eq!(quoted.len(), 1);
        assert_eq!(quoted[0].term, "引文");
        assert_eq!(quoted[0].offset, hits[0].offset);
    }

    #[test]
    fn note_info_and_tags() {
        let (_dir, app, root) = vault(
            "tags",
            &[
                ("a.md", "# 甲\n\n[[乙]] [[b.md#标题]] [[#只带标题]] [[不存在]] #x/y #x/y\n"),
                ("b.md", "# 乙\n\n#x/y\n今天记下#中文标签，后面还是正文；以及 #a/b-c_1。\n"),
            ],
        );
        let a = note_info(&app, &root, "a.md").unwrap();
        assert_eq!(
            a.forward.iter().map(|r| (r.path.as_str(), r.dangling)).collect::<Vec<_>>(),
            [("b.md", false), ("不存在", true)],
            "两种写法指向同一篇只算一条；解析不到的目标（悬空）按文本追加，点击可重建"
        );
        assert_eq!(a.tags, ["x/y"], "只带标题的链接 `[[#…]]` 不算标签");
        let b = note_info(&app, &root, "b.md").unwrap();
        assert_eq!(
            b.tags,
            ["a/b-c_1", "x/y"],
            "紧贴正文的 #中文标签 不算（2026-11-27 修订）；有空白前缀的 #a/b-c_1 算"
        );
        assert_eq!(b.backlinks.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(), ["a.md"]);
        assert!(note_info(&app, &root, "missing.md").unwrap().forward.is_empty());

        let counts = tags(&app, &root).unwrap();
        assert_eq!(
            counts.iter().map(|t| (t.tag.as_str(), t.count)).collect::<Vec<_>>(),
            [("x/y", 2), ("a/b-c_1", 1)]
        );
        let tagged = tag_notes(&app, &root, "x/y").unwrap();
        assert_eq!(tagged.notes.iter().map(|r| r.title.as_str()).collect::<Vec<_>>(), ["a", "b"]);
    }

    /// PRD 验收 5 + ADR-047：frontmatter `tags: [甲,乙]` 在标签面板与全文搜索中命中；属性入库可检索
    #[test]
    fn frontmatter_tags_hit_tags_panel_and_search_props_are_indexed() {
        let (_dir, app, root) = vault(
            "frontmatter",
            &[
                ("a.md", "---\ntags: [甲, 乙]\nstatus: draft\n---\n\n正文没有标签写法\n"),
                ("b.md", "---\ntags:\n  - 甲\nbad_yaml ][\n---\n\n#正文标签\n"),
                ("c.md", "# 无元数据\n"),
            ],
        );
        // 标签面板：get_tags / get_note_info 都命中甲、乙（行内写法）；
        // b.md 的 YAML 坏了 → 整块降级为纯文本属性，列表写法的 甲 与正文标签都不算（降级方向 = 少识别）
        let counts = tags(&app, &root).unwrap();
        assert_eq!(
            counts.iter().map(|t| (t.tag.as_str(), t.count)).collect::<Vec<_>>(),
            [("乙", 1), ("正文标签", 1), ("甲", 1)]
        );
        let a = note_info(&app, &root, "a.md").unwrap();
        assert_eq!(a.tags, ["乙", "甲"]);
        assert_eq!(a.props, [("status".to_string(), "draft".to_string())], "键值属性入库");

        // 全文搜索：标签与属性值都能命中（frontmatter 原文随 tokenize 输入进 FTS）
        assert_eq!(find(&app, &root, "乙").unwrap().iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), ["a.md"]);
        assert_eq!(find(&app, &root, "draft").unwrap().iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), ["a.md"]);

        // 非标准 YAML 降级：不阻断入库，正文标签照常；frontmatter 原文仍可按文本检索
        let b = note_info(&app, &root, "b.md").unwrap();
        assert_eq!(b.tags, ["正文标签"]);
        assert_eq!(b.props.len(), 1, "降级为一条纯文本属性（frontmatter）");
        assert_eq!(b.props[0].0, "frontmatter");
        assert_eq!(find(&app, &root, "bad_yaml").unwrap().iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), ["b.md"]);
    }

    /// 旧两段式 SQL 的参考实现（单连接全量扫描 + 排序截断），分片归并必须与其零漂移
    fn reference_scan(app: &App, root: &str, query: &str) -> Vec<(String, u32)> {
        let words = app.tokenizer().query_terms(query);
        let match_query = words.join(" OR ");
        app.db()
            .with_read(root, |c| -> rusqlite::Result<Vec<(String, f32)>> {
                let mut stmt = c.prepare(
                    "SELECT n.path, t.score FROM \
                       (SELECT rowid AS id, bm25(notes_fts) AS score FROM notes_fts WHERE notes_fts MATCH ?1 ORDER BY score LIMIT 20) \
                     t JOIN notes n ON n.id = t.id ORDER BY t.score",
                )?;
                let rows: Vec<(String, f64)> =
                    stmt.query_map([&match_query], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
                Ok(rows.iter().map(|(p, s)| (p.clone(), -*s as f32)).collect::<Vec<_>>())
            })
            .unwrap()
            .into_iter()
            .map(|(p, s)| (p, s.to_bits()))
            .collect()
    }

    /// 分片并行检索与单连接全量扫描零漂移：结果集、排序、评分逐位一致。
    /// 语料按模板分组，同组正文与标题词数完全相同 → bm25 并列（考验归并的并列次序）。
    #[test]
    fn sharded_search_matches_full_scan() {
        let notes: Vec<(String, String)> = (0..60)
            .map(|i| {
                let body = match i % 4 {
                    0 => format!("# 甲{i}\n\n关键词 关键词 关键词\n"),
                    1 => format!("# 乙{i}\n\n关键词 词语 另一词\n"),
                    2 => format!("# 丙{i}\n\n毫无关系的正文内容\n"),
                    _ => format!("# 丁{i}\n\n关键词 与 检索词 一起出现\n"),
                };
                (format!("{i}.md"), body)
            })
            .collect();
        let refs: Vec<(&str, &str)> = notes.iter().map(|(p, b)| (p.as_str(), b.as_str())).collect();
        let (_dir, app, root) = vault("search-shards", &refs);
        for query in ["关键词", "检索词", "关键词 检索词", "无关"] {
            let hits = find(&app, &root, query).unwrap();
            let expect = reference_scan(&app, &root, query);
            assert_eq!(
                hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
                expect.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(),
                "query={query} 路径与排序零漂移"
            );
            assert_eq!(
                hits.iter().map(|h| h.score.to_bits()).collect::<Vec<_>>(),
                expect.iter().map(|(_, s)| *s).collect::<Vec<_>>(),
                "query={query} 评分逐位一致"
            );
        }
        // limit 截取同语义：首名与 find 一致
        let one = find_with_limit(&app, &root, "关键词", 3).unwrap();
        assert_eq!(one.len(), 3);
        assert_eq!(one[0].path, find(&app, &root, "关键词").unwrap()[0].path);
    }

    /// 计时（容量门⑤归因，300k/1M 档；库不存在时跳过）：lib 级检索延迟，含分片并行效果
    /// 运行：`cargo test --test unit -- --ignored --nocapture probe_search`
    #[test]
    #[ignore]
    fn probe_search_300k() {
        let roots = std::env::var("NOVA_PROBE_SEARCH").unwrap_or_else(|_| "C:/nova-bench-1209/vault-300k,C:/nova-bench-1209/vault-1m".into());
        for root in roots.split(',') {
            if !std::path::Path::new(root).is_dir() {
                eprintln!("[probe-search] 跳过：{root} 不存在");
                continue;
            }
            let app = App::new();
            let t = Instant::now();
            let hits = find(&app, root, "系统").unwrap();
            eprintln!("[probe-search] {root} 首查（含连接池建立）{} ms（{} hits）", t.elapsed().as_millis(), hits.len());
            let t = Instant::now();
            for i in 0..5 {
                let hits = find(&app, root, "系统").unwrap();
                eprintln!("[probe-search] {root} #{} = {} ms（{} hits）", i, t.elapsed().as_millis(), hits.len());
            }
        }
    }

    /// 分片并行度取证：每分片独立计时 + 总 wall（对照单分片耗时推算有效并行度）
    #[test]
    #[ignore]
    fn probe_shard_timing() {
        let root = "C:/nova-bench-1209/vault-300k";
        let app = App::new();
        find(&app, root, "系统").unwrap(); // 预热连接池
        let k = search_shards();
        app.db().with_read_par(root, k, |conns| {
            let (mn, mx) = id_bounds(&conns[0]).unwrap().unwrap();
            let step = ((mx - mn + 1) + k as i64 - 1) / k as i64;
            let t = Instant::now();
            let taken: Vec<rusqlite::Connection> = conns.drain(..).collect();
            std::thread::scope(|s| {
                let handles: Vec<_> = taken
                    .into_iter()
                    .enumerate()
                    .map(|(i, conn)| {
                        let lo = mn + i as i64 * step;
                        let hi = (lo + step - 1).min(mx);
                        s.spawn(move || {
                            let t = Instant::now();
                            let out = shard_top(&conn, "\"系统\"", lo, hi, 20);
                            (i, t.elapsed().as_millis(), out, conn)
                        })
                    })
                    .collect();
                for h in handles {
                    let (i, ms, out, conn) = h.join().unwrap();
                    conns.push(conn);
                    eprintln!("[shard] #{i} = {} ms（{} rows，{:?}）", ms, out.as_ref().map(|v| v.len()).unwrap_or(0), out.as_ref().err());
                }
            });
            eprintln!("[shard] 总 wall = {} ms（{} 分片）", t.elapsed().as_millis(), k);
            Ok::<(), String>(())
        })
        .unwrap();
    }
    /// tf-index 早停与全量扫描零漂移：热词（df 过半 → idf 钳 1e-6）+ 稀有锚点词混合语料，
    /// 早停必须在热词查询上真实命中，且全部查询与参考实现（单连接全量 walk）逐位一致。
    #[test]
    fn tf_index_fast_path_matches_full_scan() {
        let notes: Vec<(String, String)> = (0..200)
            .map(|i| {
                let heat = match i {
                    0..=39 => 6 + i % 25,   // 高 tf：qualifying 区
                    40..=139 => 1 + i % 5,  // 低 tf 长尾
                    _ => 0,                 // 不含热词
                };
                let filler = "填充".repeat((i * 37) % 90); // 拉开 dl 差异
                let heat_text = "热点 ".repeat(heat);
                let rare = if i % 50 == 0 { " 稀有锚点" } else { "" };
                (format!("{i}.md"), format!("# 标题{i}\n\n{heat_text}{filler}{rare}\n"))
            })
            .collect();
        let refs: Vec<(&str, &str)> = notes.iter().map(|(p, b)| (p.as_str(), b.as_str())).collect();
        let (_dir, app, root) = vault("search-tf", &refs);
        let before = TF_EARLY_STOP.load(Ordering::Relaxed);
        for query in ["热点", "热点 稀有锚点", "稀有锚点", "不存在的词"] {
            let hits = find(&app, &root, query).unwrap();
            let expect = reference_scan(&app, &root, query);
            assert_eq!(
                hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
                expect.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(),
                "query={query} 排序零漂移"
            );
            assert_eq!(
                hits.iter().map(|h| h.score.to_bits()).collect::<Vec<_>>(),
                expect.iter().map(|(_, s)| *s).collect::<Vec<_>>(),
                "query={query} 评分逐位一致"
            );
        }
        assert!(TF_EARLY_STOP.load(Ordering::Relaxed) > before, "热词查询必须真实走早停路径");
    }

    /// 回退保语义：账目缺失（stats 清掉）时回退原 walk，结果与参考实现逐位一致。
    #[test]
    fn tf_fallback_on_missing_stats_keeps_reference_semantics() {
        let (_dir, app, root) = vault(
            "search-tf-fb",
            &[
                ("a.md", "# 甲\n\n热点 数据 3.14 版本\n"),
                ("b.md", "# 乙\n\n热点 热点\n"),
            ],
        );
        let fb = TF_FALLBACK.load(Ordering::Relaxed);
        app.db().with(&root, |c| c.execute("DELETE FROM term_stats", [])).unwrap();
        for query in ["热点", "3.14", "数据"] {
            let hits = find(&app, &root, query).unwrap();
            let expect = reference_scan(&app, &root, query);
            assert_eq!(
                hits.iter().map(|h| h.score.to_bits()).collect::<Vec<_>>(),
                expect.iter().map(|(_, s)| *s).collect::<Vec<_>>(),
                "query={query} 回退后评分必须逐位一致"
            );
        }
        assert!(TF_FALLBACK.load(Ordering::Relaxed) > fb, "账目缺失必须走回退路径");
    }

    /// 保存（改写正文）后的账目增量维护：新账下早停语义仍与全量扫描逐位一致。
    #[test]
    fn save_updates_tf_ledger_and_keeps_exactness() {
        let dir = test_dir("search-tf-save");
        fs::write(dir.join("a.md"), "# 甲\n\n热点 热点 热点 旧内容\n").unwrap();
        fs::write(dir.join("b.md"), "# 乙\n\n热点 新内容 新内容 新内容 新内容\n").unwrap();
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        fs::write(dir.join("a.md"), "# 甲\n\n热点 旧内容 旧内容 旧内容 旧内容 旧内容\n").unwrap();
        index::index_paths(&app, &root, &["a.md".to_string()]).unwrap();
        let hits = find(&app, &root, "热点").unwrap();
        let expect = reference_scan(&app, &root, "热点");
        assert_eq!(hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), expect.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>());
        assert_eq!(hits.iter().map(|h| h.score.to_bits()).collect::<Vec<_>>(), expect.iter().map(|(_, s)| *s).collect::<Vec<_>>());
    }

    /// 写路径 + 早停联合取证（容量门⑥/⑤锁口径；库不存在时跳过）：
    /// save→索引就绪 p50/p95 与早停检索延迟。文件写入后即删并登记 stale，净零污染。
    /// 运行：`cargo test --test unit -- --ignored --nocapture probe_tf_save`
    #[test]
    #[ignore]
    fn probe_tf_save() {
        let roots = std::env::var("NOVA_PROBE_SEARCH").unwrap_or_else(|_| "C:/nova-bench-1209/vault-300k".into());
        for root in roots.split(',') {
            if !std::path::Path::new(root).is_dir() {
                eprintln!("[probe-tf] 跳过：{root} 不存在");
                continue;
            }
            let app = App::new();
            let t = Instant::now();
            let hits = find(&app, root, "系统").unwrap();
            eprintln!("[probe-tf] {root} 首查 {} ms（{} hits）", t.elapsed().as_millis(), hits.len());
            let mut saves = Vec::new();
            for i in 0..20 {
                let rel = format!("bench-save-probe-{i}.md");
                fs::write(std::path::Path::new(root).join(&rel), format!("# 探针{i}\n\n系统 热点 数据 第{i}号探针正文\n")).unwrap();
                let t = Instant::now();
                index::index_paths(&app, root, &[rel.clone()]).unwrap();
                saves.push(t.elapsed().as_millis());
                let _ = fs::remove_file(std::path::Path::new(root).join(&rel));
                index::run(&app, root, &[], &[rel], None).unwrap();
            }
            saves.sort_unstable();
            eprintln!("[probe-tf] {root} save→索引就绪 p50={} p95={} ms（n={}）", saves[saves.len() / 2], saves[(saves.len() * 19) / 20], saves.len());
            let early0 = TF_EARLY_STOP.load(Ordering::Relaxed);
            let mut times = Vec::new();
            for _ in 0..20 {
                let t = Instant::now();
                let hits = find(&app, root, "系统").unwrap();
                times.push((t.elapsed().as_millis(), hits.len()));
            }
            times.sort_unstable();
            eprintln!(
                "[probe-tf] {root} 检索 p50={} p95={} ms（hits {}；早停 {} 次 / 回退 {} 次）",
                times[times.len() / 2].0,
                times[(times.len() * 19) / 20].0,
                times[0].1,
                TF_EARLY_STOP.load(Ordering::Relaxed) - early0,
                TF_FALLBACK.load(Ordering::Relaxed)
            );
        }
    }
}
