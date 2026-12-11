//! 向量存储：`VectorStore` Trait 与 SQLite 实现（ADR-002 的 `VectorStore` 隔离；LanceDB 留到 M2）。
//! 向量按切片 id 与模型存成小端 f32 的 BLOB，检索是把当前模型的向量读进内存算余弦。

use rusqlite::{params, Connection};


/// 一条待写入的向量；切片行必须已经存在
pub struct Vector {
    pub chunk_id: String,
    pub vec: Vec<f32>,
}

pub trait VectorStore {
    /// 写入或覆盖；同一模型下切片 id 唯一
    fn upsert(&self, conn: &Connection, model: &str, rows: &[Vector]) -> rusqlite::Result<()>;
    /// 删掉一篇文档全部切片的向量。现在切片行删除时向量随外键一起删，这条留给换向量存储实现时用
    #[allow(dead_code)]
    fn delete_by_document(&self, conn: &Connection, doc_path: &str) -> rusqlite::Result<()>;
    /// 余弦相似度最高的 k 个 `(chunk_id, 相似度)`，相似度降序
    fn search(&self, conn: &Connection, model: &str, query: &[f32], k: usize) -> rusqlite::Result<Vec<(String, f32)>>;
    /// 当前模型下已有向量的切片数
    fn count(&self, conn: &Connection, model: &str) -> rusqlite::Result<i64>;
    /// 换了向量模型：只留下当前模型的向量，其余删除（新模型缺的由后台任务重新生成）
    fn rebuild(&self, conn: &Connection, model: &str) -> rusqlite::Result<()>;
}

/// SQLite 实现：表 `chunk_vectors(chunk_id, model, dim, vec)`
pub struct SqliteVectors;

impl VectorStore for SqliteVectors {
    fn upsert(&self, conn: &Connection, model: &str, rows: &[Vector]) -> rusqlite::Result<()> {
        let mut stmt = conn.prepare(
            "INSERT INTO chunk_vectors (chunk_id, model, dim, vec) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (chunk_id, model) DO UPDATE SET dim = excluded.dim, vec = excluded.vec",
        )?;
        for v in rows {
            stmt.execute(params![v.chunk_id, model, v.vec.len() as i64, encode(&v.vec)])?;
        }
        Ok(())
    }

    fn delete_by_document(&self, conn: &Connection, doc_path: &str) -> rusqlite::Result<()> {
        conn.execute(
            "DELETE FROM chunk_vectors WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE doc_path = ?1)",
            [doc_path],
        )?;
        Ok(())
    }

    // ponytail: 每次检索把当前模型的全部向量读出、逐一算余弦（O(切片数 × 维度)）。L1 / L2 够用；
    // 超过约 10 万个切片时换成带索引的实现（LanceDB / sqlite-vec，M2）。
    fn search(&self, conn: &Connection, model: &str, query: &[f32], k: usize) -> rusqlite::Result<Vec<(String, f32)>> {
        if query.is_empty() || k == 0 {
            return Ok(Vec::new());
        }
        let q = normalize(query);
        let mut stmt = conn.prepare("SELECT chunk_id, vec FROM chunk_vectors WHERE model = ?1 AND dim = ?2")?;
        let rows = stmt.query_map(params![model, query.len() as i64], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)))?;
        let mut hits: Vec<(String, f32)> = rows
            .map(|r| {
                let (id, blob) = r?;
                Ok((id, cosine(&decode(&blob), &q)))
            })
            .collect::<rusqlite::Result<_>>()?;
        hits.sort_by(|a, b| b.1.total_cmp(&a.1));
        hits.truncate(k);
        Ok(hits)
    }

    fn count(&self, conn: &Connection, model: &str) -> rusqlite::Result<i64> {
        Ok(conn.query_row("SELECT COUNT(*) FROM chunk_vectors WHERE model = ?1", [model], |r| r.get(0))?)
    }

    fn rebuild(&self, conn: &Connection, model: &str) -> rusqlite::Result<()> {
        conn.execute("DELETE FROM chunk_vectors WHERE model <> ?1", [model])?;
        Ok(())
    }
}

fn encode(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

fn decode(bytes: &[u8]) -> Vec<f32> {
    bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect()
}

/// 除以长度；零向量原样返回
fn normalize(v: &[f32]) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm == 0.0 { v.to_vec() } else { v.iter().map(|x| x / norm).collect() }
}

/// `a` 已经归一化：余弦 = 点积 / |b|
fn cosine(a: &[f32], q: &[f32]) -> f32 {
    let dot: f32 = a.iter().zip(q).map(|(x, y)| x * y).sum();
    let norm = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm == 0.0 { 0.0 } else { dot / norm }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use rusqlite::params;

    pub(crate) fn mem() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        conn
    }

    /// 插一行切片（向量表对它有外键）
    pub(crate) fn chunk(conn: &Connection, id: &str, doc: &str) {
        conn.execute(
            "INSERT INTO chunks (chunk_id, doc_path, heading_path, ordinal, text, content_hash) VALUES (?1, ?2, '', 0, '正文', 'h')",
            params![id, doc],
        )
        .unwrap();
    }

    fn up(conn: &Connection, model: &str, id: &str, vec: &[f32]) {
        SqliteVectors.upsert(conn, model, &[Vector { chunk_id: id.into(), vec: vec.to_vec() }]).unwrap();
    }

    fn ids(conn: &Connection, model: &str, query: &[f32]) -> Vec<(String, i32)> {
        SqliteVectors.search(conn, model, query, 10).unwrap().into_iter().map(|(id, s)| (id, (s * 1000.0).round() as i32)).collect()
    }

    #[test]
    fn search_ranks_by_cosine_similarity() {
        let conn = mem();
        chunk(&conn, "a", "a.md");
        chunk(&conn, "b", "b.md");
        chunk(&conn, "c", "c.md");
        up(&conn, "m", "a", &[1.0, 0.0, 0.0]);
        up(&conn, "m", "b", &[0.0, 2.0, 0.0]);
        up(&conn, "m", "c", &[0.9, 0.1, 0.0]);
        assert_eq!(
            ids(&conn, "m", &[1.0, 0.0, 0.0]),
            [("a".to_string(), 1000), ("c".to_string(), 994), ("b".to_string(), 0)],
            "按余弦相似度降序；向量的长度不影响结果"
        );
        assert_eq!(SqliteVectors.search(&conn, "m", &[1.0, 0.0, 0.0], 2).unwrap().len(), 2, "只取前 k 个");
    }

    #[test]
    fn upsert_replaces_the_vector_of_the_same_chunk_and_model() {
        let conn = mem();
        chunk(&conn, "a", "a.md");
        up(&conn, "m", "a", &[1.0, 0.0]);
        up(&conn, "m", "a", &[0.0, 1.0]);
        assert_eq!(SqliteVectors.count(&conn, "m").unwrap(), 1, "同一模型下重复写入是覆盖");
        assert_eq!(ids(&conn, "m", &[0.0, 1.0]), [("a".to_string(), 1000)]);
    }

    #[test]
    fn models_are_isolated_and_rebuild_keeps_only_the_current_one() {
        let conn = mem();
        chunk(&conn, "a", "a.md");
        up(&conn, "m1", "a", &[1.0]);
        up(&conn, "m2", "a", &[1.0]);
        assert_eq!((SqliteVectors.count(&conn, "m1").unwrap(), SqliteVectors.count(&conn, "m2").unwrap()), (1, 1));
        SqliteVectors.rebuild(&conn, "m2").unwrap();
        assert_eq!((SqliteVectors.count(&conn, "m1").unwrap(), SqliteVectors.count(&conn, "m2").unwrap()), (0, 1));
        assert!(SqliteVectors.search(&conn, "m1", &[1.0], 5).unwrap().is_empty());
    }

    #[test]
    fn deleting_a_document_removes_its_vectors_and_ignores_other_documents() {
        let conn = mem();
        chunk(&conn, "a", "dir/a.md");
        chunk(&conn, "b", "dir/b.md");
        up(&conn, "m", "a", &[1.0]);
        up(&conn, "m", "b", &[1.0]);
        SqliteVectors.delete_by_document(&conn, "dir/a.md").unwrap();
        assert_eq!(SqliteVectors.count(&conn, "m").unwrap(), 1);
        assert_eq!(ids(&conn, "m", &[1.0]), [("b".to_string(), 1000)]);
    }

    #[test]
    fn dimension_mismatch_and_round_trip_of_extreme_values() {
        let conn = mem();
        chunk(&conn, "a", "a.md");
        chunk(&conn, "b", "b.md");
        let a = [-0.5, 1e-8, 3.5];
        up(&conn, "m", "a", &a);
        up(&conn, "m", "b", &[1.0]);
        let hits = SqliteVectors.search(&conn, "m", &a, 5).unwrap();
        assert_eq!(hits.len(), 1, "维度对不上的向量不参与比较");
        assert_eq!(hits[0].0, "a");
        assert!((hits[0].1 - 1.0).abs() < 1e-5, "自己和自己最像：{}", hits[0].1);
        assert_eq!(decode(&encode(&a)), a.to_vec(), "小数原样存回");
    }

    #[test]
    fn zero_vectors_and_empty_queries_are_harmless() {
        let conn = mem();
        chunk(&conn, "a", "a.md");
        up(&conn, "m", "a", &[0.0, 0.0]);
        assert_eq!(SqliteVectors.search(&conn, "m", &[1.0, 0.0], 5).unwrap(), [("a".to_string(), 0.0)]);
        assert!(SqliteVectors.search(&conn, "m", &[], 5).unwrap().is_empty());
    }
}
