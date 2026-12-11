//! 切片落库与混合检索：切片随正文增量更新，全文（FTS5）与向量两路召回用 RRF 融合。

use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ai::chunk::{self};
use crate::ai::vector::{SqliteVectors, VectorStore};
use crate::util::blake3_hex;

/// 检索命中的一块
#[derive(TS, Clone, Debug, PartialEq)]
pub struct Hit {
    pub chunk_id: String,
    pub doc_path: String,
    pub heading_path: String,
    pub text: String,
    /// 所属笔记的标题
    pub title: String,
    /// RRF 得分，越大越相关
    pub score: f32,
    /// 这一块正文的哈希；回答时记下来，之后用来判断引用有没有过期
    pub content_hash: String,
}

/// 交给界面的命中（`backend.ts` 的 `ChunkHit`；ADR-053 起在 Pi 通道的落库载荷里原样往返，也需要 Deserialize）
#[derive(TS, Clone, Debug, Serialize, Deserialize)]
pub struct ChunkHit {
    pub path: String,
    pub title: String,
    pub chunk_id: String,
    pub text: String,
    pub score: f32,
    pub heading: Option<String>,
}

impl From<Hit> for ChunkHit {
    fn from(h: Hit) -> Self {
        ChunkHit {
            path: h.doc_path,
            title: h.title,
            chunk_id: h.chunk_id,
            text: h.text,
            score: h.score,
            heading: (!h.heading_path.is_empty()).then_some(h.heading_path),
        }
    }
}

/// RRF 的平滑常数（`12` §4：k = 60）
pub const RRF_K: usize = 60;

/// 多路排序融合成一路：每一路按名次贡献 `1 / (k + 名次)`，名次从 1 起；分高在前，同分按首次出现的先后
pub fn fuse(rankings: &[Vec<String>]) -> Vec<(String, f32)> {
    let mut order: Vec<String> = Vec::new();
    let mut scores: Vec<f32> = Vec::new();
    for ranking in rankings {
        let mut rank = 0;
        let mut counted: Vec<&String> = Vec::new();
        for id in ranking {
            if counted.contains(&id) {
                continue;
            }
            counted.push(id);
            rank += 1;
            let pos = match order.iter().position(|x| x == id) {
                Some(pos) => pos,
                None => {
                    order.push(id.clone());
                    scores.push(0.0);
                    order.len() - 1
                }
            };
            scores[pos] += 1.0 / (RRF_K + rank) as f32;
        }
    }
    let mut by_score: Vec<usize> = (0..order.len()).collect();
    by_score.sort_by(|&a, &b| scores[b].total_cmp(&scores[a]).then(a.cmp(&b)));
    by_score.into_iter().map(|i| (order[i].clone(), scores[i])).collect()
}

/// 删掉满足条件的切片：全文索引的行没有外键也没有触发器，要先手动删；
/// 向量先按内容 id 手动清（内容寻址后与切片行不再有外键，S12），再删切片行
fn delete_chunks<P: rusqlite::Params>(conn: &Connection, condition: &str, params: impl Fn() -> P) -> rusqlite::Result<()> {
    conn.execute(
        &format!("DELETE FROM chunk_vectors WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE {condition})"),
        params(),
    )?;
    conn.execute(&format!("DELETE FROM chunk_fts WHERE rowid IN (SELECT id FROM chunks WHERE {condition})"), params())?;
    conn.execute(&format!("DELETE FROM chunks WHERE {condition}"), params())?;
    Ok(())
}

/// 笔记行删除时清掉它的全部切片衍生数据（S1 表主人：ai 拥有切片、向量、全文与待切片标记，
/// 索引删笔记行时调这里，不再由 sync_stale 兜底全库扫）。
pub fn forget_document(conn: &Connection, doc_path: &str) -> rusqlite::Result<()> {
    delete_chunks(conn, "doc_path = ?1", || [doc_path])?;
    conn.execute("DELETE FROM chunk_docs WHERE doc_path = ?1", [doc_path])?;
    conn.execute("DELETE FROM chunk_pending WHERE doc_path = ?1", [doc_path])?;
    Ok(())
}

/// 整目录（`prefix` 以 `/` 结尾）：前缀匹配批量清理
pub fn forget_tree(conn: &Connection, prefix: &str) -> rusqlite::Result<()> {
    delete_chunks(conn, "substr(doc_path, 1, length(?1)) = ?1", || [prefix])?;
    conn.execute("DELETE FROM chunk_docs WHERE substr(doc_path, 1, length(?1)) = ?1", [prefix])?;
    conn.execute("DELETE FROM chunk_pending WHERE substr(doc_path, 1, length(?1)) = ?1", [prefix])?;
    Ok(())
}

/// 改名 / 移动（切片衍生表的主人，S1）：doc_path 跟着笔记走，切片行与向量原地保留——
/// 漏掉这里，AI 检索与引用会指向旧路径（hybrid_search 按 doc_path JOIN notes，全部落空）。
/// vault::rename 在同一个事务里调用。
pub fn rename_document(conn: &Connection, old: &str, new: &str) -> rusqlite::Result<()> {
    conn.execute("UPDATE chunks SET doc_path=?1 WHERE doc_path=?2", params![new, old])?;
    conn.execute("UPDATE chunk_docs SET doc_path=?1 WHERE doc_path=?2", params![new, old])?;
    conn.execute("UPDATE chunk_pending SET doc_path=?1 WHERE doc_path=?2", params![new, old])?;
    Ok(())
}

/// 整目录改名：前缀替换
pub fn rename_tree(conn: &Connection, old_prefix: &str, new_prefix: &str) -> rusqlite::Result<()> {
    for table in ["chunks", "chunk_docs", "chunk_pending"] {
        conn.execute(
            &format!(
                "UPDATE {table} SET doc_path = ?1 || substr(doc_path, length(?2) + 1) WHERE substr(doc_path, 1, length(?2)) = ?2"
            ),
            params![new_prefix, old_prefix],
        )?;
    }
    Ok(())
}

/// 迁移 V11 的 Rust 段：切片 id 从「含 doc_path」重算为内容寻址（S12），向量按 old→new 映射保留。
/// 在迁移事务内、V11 的 SQL 之后执行（SQL 算不了 blake3，表已在 V11 SQL 里备好）
pub(crate) fn remap_content_addressed_ids(conn: &Connection) -> rusqlite::Result<()> {
    let rows: Vec<(i64, String, String, i64, String)> = {
        let mut stmt = conn.prepare("SELECT id, chunk_id, heading_path, ordinal, text FROM chunks")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?, r.get::<_, String>(4)?))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut set_id = conn.prepare("UPDATE chunks SET chunk_id = ?1 WHERE id = ?2")?;
    let mut remap = conn.prepare("INSERT OR IGNORE INTO chunk_remap (old, new) VALUES (?1, ?2)")?;
    for (id, old, heading, ordinal, text) in rows {
        let new = chunk::chunk_id(&heading, ordinal as usize, &text);
        set_id.execute(params![new, id])?;
        remap.execute(params![old, new])?;
    }
    drop(set_id);
    drop(remap);
    // 向量按映射保留；同内容的多行映射到同一个新 id，向量留一份（相同正文 → 相同向量）
    conn.execute_batch(
        "INSERT OR IGNORE INTO chunk_vectors_final (chunk_id, model, dim, vec)
         SELECT r.new, v.model, v.dim, v.vec FROM chunk_vectors_new v JOIN chunk_remap r ON r.old = v.chunk_id;
         DROP TABLE chunk_vectors_new;
         ALTER TABLE chunk_vectors_final RENAME TO chunk_vectors;
         CREATE INDEX idx_vectors_model ON chunk_vectors(model);
         DROP TABLE chunk_remap;",
    )
}

/// 一篇文档准备好的全部切片：切片、编 id、分词（纯 CPU，不碰连接）都在落库前算完
struct PreparedDoc {
    doc_path: String,
    content_hash: String,
    chunks: Vec<PreparedChunk>,
}

struct PreparedChunk {
    chunk_id: String,
    heading_path: String,
    ordinal: usize,
    text: String,
    tokens: String,
}

/// 准备一篇：把「正文 → 切片 + 内容寻址 id + 全文词元」这段最重的纯 CPU 工作单独拎出来，
/// 让 sync_stale 能按文件并行做（跨文件顺序无关：id 只由本文的标题路径‖序号‖正文决定，S12）
fn prepare_document<F: Fn(&str) -> String + ?Sized>(doc: &(String, String, String), tokenize: &F) -> PreparedDoc {
    let (path, hash, body) = doc;
    let chunks = chunk::chunks(body)
        .into_iter()
        .map(|c| PreparedChunk {
            chunk_id: chunk::chunk_id(&c.heading_path, c.ordinal, &c.text),
            tokens: tokenize(&c.text),
            heading_path: c.heading_path,
            ordinal: c.ordinal,
            text: c.text,
        })
        .collect();
    PreparedDoc { doc_path: path.clone(), content_hash: hash.clone(), chunks }
}

/// 把一篇准备好的文档落库。与逐篇同步的写路径逐语句一致：这一版里没有的切片删掉
/// （向量与全文索引随行手动清，S12），新出现的切片补行进全文索引，`chunk_docs` 记下切到哪一版正文。
/// 落库失败返回 Err：调用方按篇跳过计数，该篇留在待切片表，下轮同步重试
fn write_document(conn: &Connection, p: &PreparedDoc) -> rusqlite::Result<()> {
    if p.chunks.is_empty() {
        delete_chunks(conn, "doc_path = ?1", || [p.doc_path.as_str()])?;
    } else {
        let holes: Vec<String> = (2..p.chunks.len() + 2).map(|i| format!("?{i}")).collect();
        let kept = || {
            params_from_iter(
                std::iter::once(p.doc_path.as_str()).chain(p.chunks.iter().map(|c| c.chunk_id.as_str())),
            )
        };
        delete_chunks(conn, &format!("doc_path = ?1 AND chunk_id NOT IN ({})", holes.join(",")), kept)?;
    }
    for c in &p.chunks {
        // id = 内容哈希 ⇒ 行已存在就意味着标题路径、序号、正文全部一致，行内字段无需更新
        let existing: Option<i64> = conn
            .query_row(
                "SELECT id FROM chunks WHERE doc_path = ?1 AND chunk_id = ?2",
                params![p.doc_path, c.chunk_id],
                |r| r.get(0),
            )
            .optional()?;
        if existing.is_none() {
            let hash = blake3_hex(c.text.as_bytes());
            conn.execute(
                "INSERT INTO chunks (chunk_id, doc_path, heading_path, ordinal, text, content_hash) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![c.chunk_id, p.doc_path, c.heading_path, c.ordinal as i64, c.text, hash],
            )?;
            let rowid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO chunk_fts (rowid, tokens, heading) VALUES (?1, ?2, ?3)",
                params![rowid, c.tokens, c.heading_path],
            )?;
        }
    }
    conn.execute(
        "INSERT INTO chunk_docs (doc_path, content_hash) VALUES (?1, ?2)
         ON CONFLICT (doc_path) DO UPDATE SET content_hash = excluded.content_hash",
        params![p.doc_path, p.content_hash],
    )?;
    Ok(())
}

/// 每批并行准备多少篇：控制峰值内存（准备结果含正文与词元，约源文件的两倍大）
const PREPARE_BATCH: usize = 500;

/// 给「待切片」表里的笔记补切片。待办由索引在 `upsert` / 删除时维护（S7②），
/// 这里只处理待办——AI 检索与后台索引不再每次全库扫正文比对哈希。返回这次处理的篇数。
/// 并行化（P-29b，2026-12-05）：切片 + 编 id + 分词（约八成耗时）按文件并行准备，
/// 落库仍走单连接逐篇写（SQLite 写并发无收益）；`par_map` 保序，行序与串行版一致，
/// 落库结果与逐篇同步完全相同。单篇落库失败跳过并汇总告警（沿非 UTF-8 跳过的口径），
/// 该篇留在待切片表，其余文档照常。
pub fn sync_stale<F: Fn(&str) -> String + Sync>(conn: &Connection, tokenize: &F) -> rusqlite::Result<usize> {
    let stale: Vec<(String, String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT n.path, n.content_hash, n.body FROM chunk_pending p JOIN notes n ON n.path = p.doc_path
             WHERE n.indexed = 1",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    // 调用方已在事务里（retrieve）时直接逐语句写；裸连接上按批包事务，省掉每条语句的提交开销
    let own_tx = conn.is_autocommit();
    let mut processed = 0;
    let mut skipped = 0;
    for batch in stale.chunks(PREPARE_BATCH) {
        let prepared = crate::util::par_map(batch.len(), |i| prepare_document(&batch[i], tokenize));
        let tx = own_tx.then(|| conn.unchecked_transaction()).transpose()?;
        let sink: &Connection = tx.as_ref().map_or(conn, |t| &**t);
        for (p, row) in prepared.into_iter().zip(batch) {
            if let Err(e) = write_document(sink, &p) {
                if skipped == 0 {
                    tracing::warn!("ai slice: {} 切片落库失败，本篇跳过：{e}", row.0);
                }
                skipped += 1;
                continue;
            }
            sink.execute("DELETE FROM chunk_pending WHERE doc_path = ?1", [&row.0])?;
            processed += 1;
        }
        if let Some(t) = tx {
            t.commit()?;
        }
    }
    if skipped > 0 {
        tracing::warn!("ai slice: 共 {skipped} 篇切片落库失败已跳过，下轮同步重试");
    }
    Ok(processed)
}

/// 每一路最多取多少个候选
const CANDIDATES: usize = 50;

/// 标题命中的加权（N4）：笔记标题每命中一个查询词，就在得分上加一次 RRF 首名次贡献——
/// 等效多出一路「标题通道」，日期开头的实体长文不再被方法论短笔记的词频密度挤出 Top-K。
/// 不走 notes_fts 的 title 列 MATCH：unicode61 把连续中文标题分成整段一个 token，
/// `title : "公司"` 命中不了「2025-10-23-甲公司分析」整段标题（unicode61 分词限制）（2026-12-04 实测），所以按标题子串比对。
const TITLE_BOOST: f32 = 1.0 / (RRF_K + 1) as f32;

/// 参与标题比对的查询词：去引号与空白，单字词不要（「我」「的」会把所有标题都点亮）
fn title_term(term: &str) -> Option<String> {
    let t = term.trim_matches('"').trim();
    (t.chars().count() >= 2).then(|| t.to_lowercase())
}

/// 标题命中了几个查询词（大小写不敏感的子串比对）
fn title_hits(title: &str, terms: &[String]) -> usize {
    let lower = title.to_lowercase();
    terms.iter().filter(|t| lower.contains(t.as_str())).count()
}

/// 混合检索。`match_query` 是 FTS5 的 MATCH 表达式（空串 = 不走全文这一路），
/// `query_vec` 是查询向量（None = 不走向量这一路），
/// `title_terms` 是查询词（[`crate::util::Tokenizer::query_terms`] 的原样输出，可带引号），
/// 标题命中的文档获得加权（N4），传空切片 = 不加权。
pub fn hybrid_search(
    conn: &Connection,
    model: &str,
    match_query: &str,
    query_vec: Option<&[f32]>,
    title_terms: &[String],
    limit: usize,
) -> rusqlite::Result<Vec<Hit>> {
    let mut rankings: Vec<Vec<String>> = Vec::new();
    if !match_query.trim().is_empty() {
        // bm25 越小越相关
        let ids = conn
            .prepare(
                "SELECT c.chunk_id FROM chunk_fts f JOIN chunks c ON c.id = f.rowid
                 WHERE chunk_fts MATCH ?1 ORDER BY bm25(chunk_fts) LIMIT 50",
            )?
            .query_map([match_query], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        rankings.push(ids);
    }
    if let Some(v) = query_vec {
        rankings.push(SqliteVectors.search(conn, model, v, CANDIDATES)?.into_iter().map(|(id, _)| id).collect());
    }
    let terms: Vec<String> = title_terms.iter().filter_map(|t| title_term(t)).collect();
    let mut out = Vec::new();
    for (id, score) in fuse(&rankings) {
        // 只返回还存在的笔记的切片
        let hit = conn
            .query_row(
                "SELECT c.chunk_id, c.doc_path, c.heading_path, c.text, n.title, c.content_hash
                 FROM chunks c JOIN notes n ON n.path = c.doc_path WHERE c.chunk_id = ?1",
                [&id],
                |r| {
                    Ok(Hit {
                        chunk_id: r.get(0)?,
                        doc_path: r.get(1)?,
                        heading_path: r.get(2)?,
                        text: r.get(3)?,
                        title: r.get(4)?,
                        content_hash: r.get(5)?,
                        score,
                    })
                },
            )
            .optional()?;
        if let Some(mut hit) = hit {
            if !terms.is_empty() {
                hit.score += TITLE_BOOST * title_hits(&hit.title, &terms) as f32;
            }
            out.push(hit);
        }
    }
    // 加权可能改写名次：按新得分重排再截断；稳定排序保住 RRF 的同分先后
    if !terms.is_empty() {
        out.sort_by(|a, b| b.score.total_cmp(&a.score));
    }
    out.truncate(limit);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::vector::{SqliteVectors, Vector, VectorStore};
    use crate::util::Tokenizer;
    use rusqlite::params;

    /// 插一篇已索引的笔记（切片的正文与哈希都取自这里），并登记待切片——
    /// 索引的 `upsert` 在生产路径做这件事（S7②），测试里用 `sync_stale` 等价补切片
    fn note(conn: &Connection, path: &str, body: &str) {
        conn.execute(
            "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, indexed)
             VALUES (?1, ?2, 0, 0, ?3, 0, 0, ?4, 1)
             ON CONFLICT (path) DO UPDATE SET body = excluded.body, content_hash = excluded.content_hash",
            params![path, body.lines().next().unwrap_or(path).trim_start_matches('#').trim(), format!("h{:x}", body.len()), body],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chunk_pending (doc_path) VALUES (?1) ON CONFLICT (doc_path) DO NOTHING",
            [path],
        )
        .unwrap();
    }

    fn setup() -> (Connection, Tokenizer) {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        (conn, Tokenizer::new())
    }

    fn paths(hits: &[Hit]) -> Vec<&str> {
        hits.iter().map(|h| h.doc_path.as_str()).collect()
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    /// 给某篇文档的每个切片都放一个向量
    fn embed_all(conn: &Connection, doc: &str) -> Vec<String> {
        let ids: Vec<String> = {
            let mut stmt = conn.prepare("SELECT chunk_id FROM chunks WHERE doc_path = ?1 ORDER BY ordinal").unwrap();
            let rows = stmt.query_map([doc], |r| r.get(0)).unwrap();
            rows.collect::<rusqlite::Result<_>>().unwrap()
        };
        SqliteVectors
            .upsert(conn, "m", &ids.iter().map(|id| Vector { chunk_id: id.clone(), vec: vec![1.0, 0.0] }).collect::<Vec<_>>())
            .unwrap();
        ids
    }

    #[test]
    fn fuse_prefers_items_found_by_both_lists() {
        let fts = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        let vec = vec!["c".to_string(), "a".to_string()];
        let out = fuse(&[fts, vec]);
        let order: Vec<&str> = out.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(order, ["a", "c", "b"], "两路都命中的 a、c 排在只被一路找到的 b 前面；名次之和更小的 a 在 c 前");
        let score = |id: &str| out.iter().find(|(x, _)| x == id).unwrap().1;
        assert!((score("a") - 1.0 / 61.0 - 1.0 / 62.0).abs() < 1e-6, "k = 60，名次从 1 起：a 在两路里分别是第 1、第 2");
        assert!((score("c") - 1.0 / 63.0 - 1.0 / 61.0).abs() < 1e-6);
        assert!(fuse(&[]).is_empty());
    }

    #[test]
    fn fuse_keeps_the_first_list_order_on_ties_and_dedups() {
        let out = fuse(&[vec!["a".to_string(), "b".to_string()], vec!["b".to_string(), "a".to_string(), "a".to_string()]]);
        assert_eq!(out.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["a", "b"], "同一路里重复的不重复计分");
        assert_eq!(fuse(&[vec!["x".to_string()], vec!["x".to_string()]]).len(), 1);
    }

    #[test]
    fn sync_stale_keeps_vectors_of_unchanged_chunks() {
        let (conn, tok) = setup();
        let para = |head: &str, n: usize| format!("{head}\n\n{}\n", "字".repeat(n));
        note(&conn, "a.md", &para("# 甲\n\n段落一", 200));
        sync_stale(&conn, &|t| tok.tokenize(t)).unwrap();
        let first = embed_all(&conn, "a.md");
        assert_eq!(first.len(), 1);

        // 在后面加一节：原来那一片的 id 与正文都没变
        let grown = format!("{}{}", para("# 甲\n\n段落一", 200), para("## 小节\n\n段落二", 200));
        note(&conn, "a.md", &grown);
        sync_stale(&conn, &|t| tok.tokenize(t)).unwrap();
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM chunks WHERE doc_path = 'a.md'"), 2);
        assert_eq!(SqliteVectors.count(&conn, "m").unwrap(), 1, "没变的那一片留着向量，新的一片还没有");
        let heading: String = conn.query_row("SELECT heading_path FROM chunks WHERE ordinal = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(heading, "甲 > 小节");
        let synced: String = conn.query_row("SELECT content_hash FROM chunk_docs WHERE doc_path = 'a.md'", [], |r| r.get(0)).unwrap();
        assert_eq!(synced, format!("h{:x}", grown.len()), "记下这篇切到哪一版正文");
    }

    #[test]
    fn sync_stale_drops_vectors_when_a_chunk_text_changes() {
        let (conn, tok) = setup();
        let body = |tail: &str| format!("# 甲\n\n{}\n\n## 小节\n\n{}\n", tail, "二".repeat(200));
        note(&conn, "a.md", &body(&"一".repeat(200)));
        sync_stale(&conn, &|t| tok.tokenize(t)).unwrap();
        embed_all(&conn, "a.md");
        assert_eq!(SqliteVectors.count(&conn, "m").unwrap(), 2);
        // 第一段换了内容：内容寻址的 id 随之变化，旧行删掉（向量随行手动清），新行补进全文索引
        note(&conn, "a.md", &body(&"壹".repeat(300)));
        sync_stale(&conn, &|t| tok.tokenize(t)).unwrap();
        assert_eq!(SqliteVectors.count(&conn, "m").unwrap(), 1, "只有没变的那一片留着向量");
        let text: String = conn.query_row("SELECT text FROM chunks WHERE ordinal = 0", [], |r| r.get(0)).unwrap();
        assert!(text.starts_with('壹'), "切片正文跟着更新");
    }

    /// S12：改名不再重做切片与向量——doc_path 跟着走，切片 id 与向量原样保留，sync_stale 不重切
    #[test]
    fn rename_keeps_chunk_ids_and_vectors() {
        let (conn, tok) = setup();
        note(&conn, "a.md", "# 甲\n\n第一段正文。\n\n## 小节\n\n第二段正文。\n");
        sync_stale(&conn, &|t| tok.tokenize(t)).unwrap();
        embed_all(&conn, "a.md");
        let vectors_before = SqliteVectors.count(&conn, "m").unwrap();
        let rows = |doc: &str| -> Vec<(String, i64, String)> {
            let mut stmt = conn
                .prepare("SELECT chunk_id, ordinal, text FROM chunks WHERE doc_path = ?1 ORDER BY ordinal")
                .unwrap();
            let rows = stmt.query_map([doc], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
            rows.collect::<rusqlite::Result<_>>().unwrap()
        };
        let before = rows("a.md");

        rename_document(&conn, "a.md", "b/c.md").unwrap();
        // 完整改名 = 三张表的主人各改各的：notes 行也换新路径（生产由 index::rename_document 做）
        conn.execute("UPDATE notes SET path = 'b/c.md' WHERE path = 'a.md'", []).unwrap();
        // 改名不改内容：没有新的待切片，向量一行不少
        assert_eq!(sync_stale(&conn, &|t| tok.tokenize(t)).unwrap(), 0, "不重切");
        assert_eq!(SqliteVectors.count(&conn, "m").unwrap(), vectors_before, "向量全保留（云模型不再重新付费）");
        assert_eq!(rows("b/c.md"), before, "切片 id 与正文原样，只是 doc_path 变了");

        // 检索仍能按新路径 JOIN 到笔记，向量这一路照常命中
        let hits = hybrid_search(&conn, "m", "", Some(&[1.0, 0.0]), &[], 5).unwrap();
        assert!(!hits.is_empty() && hits.iter().all(|h| h.doc_path == "b/c.md"), "向量命中新路径：{:?}", paths(&hits));
    }

    #[test]
    fn sync_stale_chunks_changed_notes_once_and_forgets_removed_ones() {
        let (conn, tok) = setup();
        note(&conn, "a.md", "# 甲\n\n正文甲。\n");
        note(&conn, "b.md", "# 乙\n\n正文乙。\n");
        assert_eq!(sync_stale(&conn, &|t| tok.tokenize(t)).unwrap(), 2);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM chunks"), 2);
        assert_eq!(sync_stale(&conn, &|t| tok.tokenize(t)).unwrap(), 0, "正文没变就不重切");
        embed_all(&conn, "a.md");

        note(&conn, "a.md", "# 甲\n\n正文甲，改过了。\n");
        assert_eq!(sync_stale(&conn, &|t| tok.tokenize(t)).unwrap(), 1);
        assert_eq!(SqliteVectors.count(&conn, "m").unwrap(), 0, "正文变了，a 的旧向量作废");

        // 笔记没了：切片随笔记行一起删（索引的 remove 调 forget_document，S1 表主人）
        crate::index::remove_tree(&conn, "b.md", false).unwrap();
        assert_eq!(sync_stale(&conn, &|t| tok.tokenize(t)).unwrap(), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM chunks WHERE doc_path = 'b.md'"), 0, "笔记没了，切片跟着删");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM chunk_docs WHERE doc_path = 'b.md'"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM chunk_fts"), 1, "全文索引里也只剩 a 的一片");
    }

    /// S7②：只有待切片表里的笔记会被处理——没登记待办的笔记不再每轮全库扫正文比对
    #[test]
    fn sync_stale_processes_only_pending_documents() {
        let (conn, tok) = setup();
        note(&conn, "a.md", "# 甲\n\n正文甲。\n");
        note(&conn, "b.md", "# 乙\n\n正文乙。\n");
        assert_eq!(sync_stale(&conn, &|t| tok.tokenize(t)).unwrap(), 2, "两篇都在待办里");
        assert_eq!(sync_stale(&conn, &|t| tok.tokenize(t)).unwrap(), 0, "处理完从待办移除，不再重切");
        // 待办为空时改 notes 表（比如手动改哈希）也不会触发重切：扫描只看待办
        conn.execute("UPDATE notes SET content_hash = 'changed' WHERE path = 'a.md'", []).unwrap();
        assert_eq!(sync_stale(&conn, &|t| tok.tokenize(t)).unwrap(), 0);
        let hash: String = conn.query_row("SELECT content_hash FROM chunk_docs WHERE doc_path = 'a.md'", [], |r| r.get(0)).unwrap();
        assert_ne!(hash, "changed", "没有待办就不切片");
    }

    #[test]
    fn hybrid_search_returns_keyword_vector_and_fused_results() {
        let (conn, tok) = setup();
        note(&conn, "pages/索引笔记.md", "# 索引笔记\n\n增量索引应当在文件变化后只更新变化的文件。\n");
        note(&conn, "pages/向量笔记.md", "# 向量笔记\n\n向量检索把语义相近的切片找出来。\n");
        sync_stale(&conn, &|t| tok.tokenize(t)).unwrap();
        let index_id: String = conn.query_row("SELECT chunk_id FROM chunks WHERE doc_path LIKE '%索引笔记.md'", [], |r| r.get(0)).unwrap();
        let vector_id: String = conn.query_row("SELECT chunk_id FROM chunks WHERE doc_path LIKE '%向量笔记.md'", [], |r| r.get(0)).unwrap();
        SqliteVectors
            .upsert(&conn, "m", &[Vector { chunk_id: index_id.clone(), vec: vec![0.0, 1.0] }, Vector { chunk_id: vector_id.clone(), vec: vec![1.0, 0.0] }])
            .unwrap();

        let keyword = tok.query_terms("索引").join(" OR ");

        // 只有全文这一路：「索引」只出现在第一篇
        let fts_only = hybrid_search(&conn, "m", &keyword, None, &[], 5).unwrap();
        assert_eq!(paths(&fts_only), ["pages/索引笔记.md"]);
        assert!(fts_only[0].text.contains("增量索引") && fts_only[0].heading_path == "索引笔记", "命中带回原文与标题路径");
        assert_eq!(fts_only[0].title, "索引笔记");
        assert_eq!(fts_only[0].chunk_id, index_id);

        // 只有向量这一路：查询向量靠近第二篇
        let vec_only = hybrid_search(&conn, "m", "", Some(&[1.0, 0.0]), &[], 5).unwrap();
        assert_eq!(paths(&vec_only), ["pages/向量笔记.md", "pages/索引笔记.md"], "按相似度降序");

        // 两路融合：全文排第一、向量排第二的那篇仍然在最前；只被向量找到的也在结果里
        let both = hybrid_search(&conn, "m", &keyword, Some(&[1.0, 0.0]), &[], 5).unwrap();
        assert_eq!(paths(&both), ["pages/索引笔记.md", "pages/向量笔记.md"]);
        assert_eq!(both[0].score, fuse(&[vec![index_id.clone()], vec![vector_id.clone(), index_id.clone()]])[0].1);
        assert_eq!(hybrid_search(&conn, "m", &keyword, Some(&[1.0, 0.0]), &[], 1).unwrap().len(), 1, "limit 生效");

        // 什么都没有：不报错
        assert!(hybrid_search(&conn, "m", "", None, &[], 5).unwrap().is_empty());
        assert!(hybrid_search(&conn, "别的模型", "", Some(&[1.0, 0.0]), &[], 5).unwrap().is_empty(), "向量按模型隔离");
    }

    /// N4 前后对比：口语化回忆型查询里，日期开头的实体长文在纯 bm25 下被方法论短笔记挤出
    /// Top-K（词频密度高）；标题加权后进 Top-K 并排到前列。语料仿真实库结构：
    /// 投资记录/2025-10-23-甲公司分析（长文）+ 多篇方法论短笔记，不含真实库内容。
    /// 语料按 FTS5 的 bm25 特性调过（某词出现在超过一半的行里 idf 归零）：每类正例只占少数行，
    /// 实体长文只在很靠后的位置有一处弱命中，竞品短文各自有某一词的高密度命中。
    #[test]
    fn title_weighting_lifts_the_dated_entity_note_into_top_k() {
        let (conn, tok) = setup();
        let note = |conn: &Connection, path: &str, body: &str| {
            conn.execute(
                "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, indexed)
                 VALUES (?1, ?2, 0, 0, ?3, 0, 0, ?4, 1)
                 ON CONFLICT (path) DO UPDATE SET body = excluded.body, content_hash = excluded.content_hash",
                params![path, body.lines().next().unwrap_or(path).trim_start_matches('#').trim(), format!("h{:x}", body.len()), body],
            )
            .unwrap();
            conn.execute("INSERT INTO chunk_pending (doc_path) VALUES (?1) ON CONFLICT (doc_path) DO NOTHING", [path]).unwrap();
        };
        // 实体长文：正文几乎全是中性的档案内容，只在结论处提到一次「投资」；
        // 查询词「公司」「分析」只出现在标题里（标题不参与 FTS 候选，但参与加权比对）
        let mut entity = String::from("# 2025-10-23-甲公司分析\n\n今年对甲公司做了一次完整的基本面研究，记录如下。\n");
        for i in 0..8 {
            entity.push_str(&format!(
                "\n第{i}节。这一节记录当时收集的资料要点与行业背景信息，包括白电市场的规模、渠道结构、原材料价格走势，以及当时的汇率环境。这些内容与估值判断关系不大，但保留了完整的档案。\n"
            ));
        }
        entity.push_str("\n结论：把甲公司列入了关注清单，等待合适的投资价格。\n");
        note(&conn, "10-Areas/01-研究/价值投资/投资记录/2025-10-23-甲公司分析.md", &entity);

        // 方法论短笔记：标题最多命中一个查询词（都不带「甲公司」），正文把各自那一个词提到高密度
        let method = [
            ("10-Areas/01-研究/方法论/分析方法笔记.md", "# 分析方法笔记\n\n分析方法三步：拆解、对比、归纳。分析方法要成套，分析方法重在练，分析方法服务于结论。"),
            ("10-Areas/01-研究/方法论/选股方法论.md", "# 选股方法论\n\n看公司的商业模式，看公司的竞争壁垒，看公司的管理层。选公司先看生意再做决定。"),
            ("10-Areas/01-研究/方法论/护城河笔记.md", "# 护城河笔记\n\n护城河来自品牌、成本与网络效应。公司的护城河要年年复核。"),
            ("10-Areas/01-研究/方法论/管理层评估.md", "# 管理层评估\n\n管理层看诚信与配置能力。评估一家公司先看管理层的历史决策。"),
            ("10-Areas/01-研究/方法论/投资决策清单.md", "# 投资决策清单\n\n投资之前过一遍清单：投资逻辑、投资价格、投资期限。投资清单是纪律。"),
            ("10-Areas/01-研究/方法论/仓位纪律.md", "# 仓位纪律\n\n分批建仓，投资仓位跟着确定性与价格走。投资纪律高于观点。"),
            ("10-Areas/01-研究/方法论/卖出原则.md", "# 卖出原则\n\n基本面变了、价格到了、更好的标的出现，三者居其一才考虑卖出。"),
            ("10-Areas/01-研究/方法论/复盘模板.md", "# 复盘模板\n\n每笔投资之后写复盘：投资的依据、后来的变化、下一次改进什么，复盘跟投资一一对应。"),
            ("10-Areas/01-研究/方法论/估值入门.md", "# 估值入门\n\n估值一家公司：相对估值与绝对估值。估值是工具，给公司出价前先算两遍。"),
            ("10-Areas/01-研究/方法论/行业研究框架.md", "# 行业研究框架\n\n行业研究看格局、看渗透率、看产业链，研究框架按行业裁剪。"),
        ];
        for (path, body) in method {
            note(&conn, path, body);
        }
        sync_stale(&conn, &|t| tok.tokenize(t)).unwrap();

        let terms: Vec<String> = ["公司", "分析", "投资"].iter().map(|t| format!("\"{t}\"")).collect();
        let match_query = terms.join(" OR ");
        let entity_path = "10-Areas/01-研究/价值投资/投资记录/2025-10-23-甲公司分析.md";

        // 修前（不加权）：实体长文被方法论短笔记挤出 Top-8
        let before = hybrid_search(&conn, "m", &match_query, None, &[], 8).unwrap();
        assert_eq!(before.len(), 8);
        assert!(
            !before.iter().any(|h| h.doc_path == entity_path),
            "不加权时实体笔记不该进 Top-8：{:?}",
            paths(&before)
        );

        // 修后（标题加权）：实体笔记进 Top-8 且排到前列（标题命中公司、分析两个词，
        // 竞品标题至多命中一个）；加权只对已在候选里的文档抬分，不凭空造命中
        let after = hybrid_search(&conn, "m", &match_query, None, &terms, 8).unwrap();
        let pos = after.iter().position(|h| h.doc_path == entity_path).expect("加权后实体笔记应进 Top-8");
        assert!(pos <= 1, "实体笔记应排到前两位，实际第 {} 位：{:?}", pos + 1, paths(&after));
        let boosted = |hits: &[Hit], path: &str| hits.iter().find(|h| h.doc_path == path).map(|h| h.score);
        assert!(
            boosted(&after, entity_path).unwrap() > boosted(&before, entity_path).map_or(0.0, |s| s),
            "标题命中抬高了实体笔记的得分"
        );

        // 单字词不参与标题比对：只带「的」时排序与不加权一致（不然所有标题都会被点亮）
        let plain = hybrid_search(&conn, "m", "\"方法\"", None, &[], 8).unwrap();
        let single = hybrid_search(&conn, "m", "\"方法\"", None, &["\"的\"".to_string()], 8).unwrap();
        assert_eq!(paths(&single), paths(&plain), "单字词不点亮标题");
    }
}
