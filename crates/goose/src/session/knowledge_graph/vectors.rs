// Local AI Desktop. Durable cursors are the work queue. No inference inside SQLite transactions.
use super::*;
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use std::time::Duration;
use tokio::sync::Semaphore;

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(default)]
pub(super) struct Config {
    pub enabled: bool,
    pub external: bool,
    pub port: u16,
    pub model: String,
    pub revision: String,
    pub batch: usize,
    pub budget: usize,
    pub depth: usize,
    pub consolidate: bool,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            external: false,
            port: 18947,
            model: "Qwen3-Embedding-0.6B".into(),
            revision: "Q8_0-v1".into(),
            batch: 4,
            budget: 2400,
            depth: 1,
            consolidate: true,
        }
    }
}
#[derive(sqlx::FromRow)]
pub(super) struct State {
    pub config: sqlx::types::Json<Config>,
    pub generation: i64,
    pub cursor: i64,
    pub indexed: i64,
    pub purge_until: i64,
    pub dimension: Option<i64>,
    pub error: Option<String>,
    pub consolidated: i64,
}
pub(super) async fn state(db: &mut SqliteConnection, id: i64) -> Result<State> {
    Ok(sqlx::query_as("SELECT config,generation,cursor,indexed,purge_until,dimension,error,consolidated FROM graph_memory WHERE graph=?").bind(id).fetch_one(db).await?)
}
pub(super) async fn configure(
    db: &mut SqliteConnection,
    id: i64,
    c: Config,
    reset: bool,
) -> Result<()> {
    ensure!(
        c.port > 0
            && (1..=8).contains(&c.batch)
            && (600..=8000).contains(&c.budget)
            && c.depth <= 2
            && [&c.model, &c.revision]
                .iter()
                .all(|s| !s.trim().is_empty() && s.len() <= 160),
        "Invalid memory settings"
    );
    let old = state(db, id).await?.config;
    let rebuild = reset
        || old.external != c.external
        || (old.port, &old.model, &old.revision) != (c.port, &c.model, &c.revision);
    if rebuild {
        sqlx::query("DELETE FROM graph_links WHERE relation IN ('similar','semantic_topic') AND EXISTS(SELECT 1 FROM graph_nodes n WHERE n.id=graph_links.node AND graph_id=?)").bind(id).execute(&mut *db).await?;
        sqlx::query("UPDATE graph_memory SET purge_until=max(purge_until,cursor),cursor=0,indexed=0,query_hash=NULL,query_vector=NULL,dimension=NULL WHERE graph=?")
            .bind(id)
            .execute(&mut *db)
            .await?;
    }
    sqlx::query(
        "UPDATE graph_memory SET generation=generation+1,config=?,error=NULL WHERE graph=?",
    )
    .bind(sqlx::types::Json(c))
    .bind(id)
    .execute(db)
    .await?;
    Ok(())
}

#[async_trait::async_trait]
trait Embeddings {
    async fn encode(&self, inputs: &[String], query: bool) -> Result<Vec<Vec<f32>>>;
}
#[derive(Deserialize)]
struct Response {
    data: Vec<Item>,
}
#[derive(Deserialize)]
struct Item {
    index: usize,
    embedding: Vec<f32>,
}
#[async_trait::async_trait]
impl Embeddings for Config {
    async fn encode(&self, inputs: &[String], query: bool) -> Result<Vec<Vec<f32>>> {
        let texts: Vec<_> = inputs
            .iter()
            .map(|s| {
                let prefix = if self.model.to_lowercase().contains("e5") {
                    if query {
                        "query: "
                    } else {
                        "passage: "
                    }
                } else if query && self.model.to_lowercase().contains("qwen") {
                    "Instruct: Retrieve relevant technical notes for this query\nQuery: "
                } else {
                    ""
                };
                format!("{prefix}{}", s.chars().take(1500).collect::<String>())
            })
            .collect();
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()?;
        let request = if server::bundled(self) {
            let (port, key) = server::endpoint().await?;
            client
                .post(format!("http://127.0.0.1:{port}/v1/embeddings"))
                .bearer_auth(key)
        } else {
            client.post(format!("http://127.0.0.1:{}/v1/embeddings", self.port))
        };
        let mut response = request
            .json(&json!({"model":self.model,"input":texts}))
            .send()
            .await?
            .error_for_status()?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(bytes.len() + chunk.len() <= 4_000_000, "Oversized response");
            bytes.extend_from_slice(&chunk);
        }
        let mut items = serde_json::from_slice::<Response>(&bytes)?.data;
        ensure!(items.len() == inputs.len(), "Incomplete batch");
        items.sort_by_key(|v| v.index);
        let dim = items[0].embedding.len();
        ensure!((1..=8192).contains(&dim), "Bad dimension");
        items
            .into_iter()
            .enumerate()
            .map(|(i, v)| {
                let norm = v.embedding.iter().map(|x| x * x).sum::<f32>().sqrt();
                ensure!(
                    v.index == i && v.embedding.len() == dim && norm.is_finite() && norm > 0.,
                    "Invalid vector"
                );
                Ok(v.embedding.into_iter().map(|x| x / norm).collect())
            })
            .collect()
    }
}

// Sixteen sign signatures narrow large graphs before exact cosine scoring.
fn bands(v: &[f32]) -> Vec<i64> {
    (0..16)
        .map(|b| {
            (0..8).fold(b as i64 * 256, |k, i| {
                k + (((v[((b * 8 + i) * 37) % v.len()] >= 0.) as i64) << i)
            })
        })
        .collect()
}
async fn nearest(
    db: &mut SqliteConnection,
    id: i64,
    v: &[f32],
    before: i64,
) -> Result<Vec<(i64, f32)>> {
    let rows:Vec<(i64,Vec<u8>)>=sqlx::query_as("WITH candidates AS (
 SELECT node FROM graph_bands WHERE graph=? AND band IN (SELECT value FROM json_each(?)) AND node<? GROUP BY node ORDER BY count(*) DESC,node DESC LIMIT 384)
 SELECT node,vector FROM graph_vectors WHERE node IN (SELECT node FROM candidates UNION SELECT id FROM (SELECT id FROM graph_nodes WHERE graph_id=? AND id<? ORDER BY id DESC LIMIT 128))")
 .bind(id).bind(sqlx::types::Json(bands(v))).bind(before).bind(id).bind(before).fetch_all(db).await?;
    let mut scores: Vec<_> = rows
        .into_iter()
        .filter(|(_, b)| b.len() == v.len() * 4)
        .map(|(n, b)| {
            let score = b
                .as_chunks::<4>()
                .0
                .iter()
                .zip(v)
                .map(|(a, x)| f32::from_le_bytes(*a) * x)
                .sum::<f32>();
            (n, score)
        })
        .collect();
    scores.sort_by(|a, b| b.1.total_cmp(&a.1));
    scores.truncate(16);
    Ok(scores)
}
// Queries about security concepts are allowed. Keep credentials and long opaque values local.
pub(super) fn sensitive_query(q: &str) -> bool {
    static PATTERN: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
        regex::Regex::new(
      r"(?i)bearer\s+|authorization|private key|://[^ ]+@|[a-z0-9_+/=-]{32,}|(?:password|passwd|парол[ья]|секрет|токен|ключ доступа|api[ _-]?key|token|secret)\s*(?:[:=]|is\s|\S*\d)"
    ).unwrap()
    });
    PATTERN.is_match(q)
}
pub(super) async fn search(
    pool: &SqlitePool,
    id: i64,
    s: &State,
    q: &str,
    brief: bool,
) -> Result<Vec<i64>> {
    if !s.config.enabled || s.dimension.is_none() || q.is_empty() || sensitive_query(q) {
        return Ok(vec![]);
    }
    let hash = Sha256::digest(q.as_bytes()).to_vec();
    let cached: Option<Vec<u8>> = sqlx::query_scalar(
        "SELECT query_vector FROM graph_memory WHERE graph=? AND generation=? AND query_hash=?",
    )
    .bind(id)
    .bind(s.generation)
    .bind(&hash)
    .fetch_optional(pool)
    .await?;
    let v: Vec<f32> = if let Some(bytes) = cached {
        bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|a| f32::from_le_bytes(*a))
            .collect()
    } else {
        let vector = tokio::time::timeout(
            Duration::from_millis(if brief { 750 } else { 4000 }),
            s.config.encode(&[q.to_string()], true),
        )
        .await??
        .remove(0);
        ensure!(
            Some(vector.len() as i64) == s.dimension,
            "Embedding model changed"
        );
        let bytes: Vec<_> = vector.iter().flat_map(|x| x.to_le_bytes()).collect();
        sqlx::query(
            "UPDATE graph_memory SET query_hash=?,query_vector=? WHERE graph=? AND generation=?",
        )
        .bind(hash)
        .bind(bytes)
        .bind(id)
        .bind(s.generation)
        .execute(pool)
        .await?;
        vector
    };
    ensure!(
        Some(v.len() as i64) == s.dimension,
        "Invalid cached dimension"
    );
    let mut db = pool.begin().await?;
    ensure!(
        state(&mut db, id).await?.generation == s.generation,
        "Index changed"
    );
    Ok(nearest(&mut db, id, &v, i64::MAX)
        .await?
        .into_iter()
        .filter(|x| x.1 > 0.35)
        .map(|x| x.0)
        .collect())
}
pub(super) async fn batch(pool: &SqlitePool, id: i64, s: &State) -> Result<bool> {
    ensure!(s.purge_until == 0, "Rebuild pending");
    let c = &s.config;
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT id,content FROM graph_nodes WHERE graph_id=? AND id>? ORDER BY id LIMIT ?",
    )
    .bind(id)
    .bind(s.cursor)
    .bind(c.batch as i64)
    .fetch_all(pool)
    .await?;
    let Some((last, _)) = rows.last() else {
        return Ok(false);
    };
    let values: Vec<_> = rows.iter().map(|r| r.1.clone()).collect();
    let vectors = c.encode(&values, false).await?;
    let dim = vectors[0].len() as i64;
    ensure!(s.dimension.is_none_or(|d| d == dim), "Dimension changed");
    // Do scoring outside the writer lock, including neighbors in this uncommitted batch.
    let mut related = Vec::new();
    if c.consolidate {
        let mut db = pool.begin().await?;
        for (i, ((node, _), v)) in rows.iter().zip(&vectors).enumerate() {
            let mut neighbors = nearest(&mut db, id, v, *node).await?;
            for (j, (prior, _)) in rows[..i].iter().enumerate() {
                neighbors.push((*prior, v.iter().zip(&vectors[j]).map(|(a, b)| a * b).sum()));
            }
            neighbors.sort_by(|a, b| b.1.total_cmp(&a.1));
            for (target, score) in neighbors.into_iter().take(2) {
                if score >= 0.84 {
                    related.push((*node, target));
                }
            }
        }
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if sqlx::query(
        "UPDATE graph_memory SET cursor=?,indexed=indexed+?,dimension=?,error=NULL
        WHERE graph=? AND generation=? AND cursor=?",
    )
    .bind(last)
    .bind(rows.len() as i64)
    .bind(dim)
    .bind(id)
    .bind(s.generation)
    .bind(s.cursor)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        == 0
    {
        return Ok(false);
    }
    for (node, target) in related {
        sqlx::query("INSERT OR IGNORE INTO graph_links SELECT ?,id,CASE WHEN kind IN ('plan','intention') THEN 'semantic_topic' ELSE 'similar' END FROM graph_nodes WHERE graph_id=? AND id=?")
            .bind(node).bind(id).bind(target).execute(&mut *tx).await?;
    }
    for ((node, text), v) in rows.iter().zip(vectors) {
        let bytes: Vec<_> = v.iter().flat_map(|x| x.to_le_bytes()).collect();
        sqlx::query("INSERT INTO graph_vectors VALUES(?,?,?)")
            .bind(node)
            .bind(Sha256::digest(text.as_bytes()).to_vec())
            .bind(bytes)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO graph_bands SELECT ?,value,? FROM json_each(?)")
            .bind(id)
            .bind(node)
            .bind(sqlx::types::Json(bands(&v)))
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(true)
}

static WORKERS: Semaphore = Semaphore::const_new(1);
// Coalesce bursts of checkpoints for the same graph, including a wake racing
// the last empty batch. A cancelled runtime must also release the reservation.
type Job = (std::path::PathBuf, i64);
static JOBS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<Job, bool>>> =
    std::sync::LazyLock::new(Default::default);
struct Reservation(Option<Job>);
impl Drop for Reservation {
    fn drop(&mut self) {
        if let Some(key) = self.0.take() {
            JOBS.lock().unwrap().remove(&key);
        }
    }
}
pub(super) fn wake(pool: &SqlitePool, id: i64) {
    let key = (pool.connect_options().get_filename().to_owned(), id);
    let mut jobs = JOBS.lock().unwrap();
    if let Some(again) = jobs.get_mut(&key) {
        *again = true;
        return;
    }
    if jobs.len() >= 32 {
        return;
    }
    jobs.insert(key.clone(), false);
    drop(jobs);
    let mut reservation = Reservation(Some(key.clone()));
    let pool = pool.clone();
    tokio::spawn(async move {
        loop {
            if let Err(e) = run(&pool, id).await {
                tracing::debug!("Graph indexing stopped: {e}");
                break;
            }
            let mut jobs = JOBS.lock().unwrap();
            if jobs.get(&key) == Some(&true) {
                jobs.insert(key.clone(), false);
            } else {
                jobs.remove(&key);
                reservation.0.take();
                break;
            }
        }
        drop(reservation);
    });
}
pub(super) async fn run(pool: &SqlitePool, id: i64) -> Result<()> {
    loop {
        let permit = WORKERS.acquire().await?;
        let s = state(&mut *pool.acquire().await?, id).await?;
        if s.purge_until > 0 {
            // Retire old vectors in short transactions, even when indexing is now disabled.
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
            let end:Option<i64>=sqlx::query_scalar("SELECT min(id) FROM (SELECT id FROM graph_nodes WHERE graph_id=? AND id<=? ORDER BY id DESC LIMIT 128)")
                .bind(id).bind(s.purge_until).fetch_one(&mut *tx).await?;
            let next = end.map_or(0, |n| n - 1);
            if sqlx::query("UPDATE graph_memory SET purge_until=? WHERE graph=? AND generation=? AND purge_until=?")
                .bind(next).bind(id).bind(s.generation).bind(s.purge_until).execute(&mut *tx).await?.rows_affected()==1 {
                sqlx::query("DELETE FROM graph_vectors WHERE node IN (SELECT id FROM graph_nodes WHERE graph_id=? AND id>? AND id<=?)")
                    .bind(id).bind(next).bind(s.purge_until).execute(&mut *tx).await?;
            }
            tx.commit().await?;
            drop(permit);
            tokio::task::yield_now().await;
            continue;
        }
        let consolidated =
            s.config.consolidate && super::retrieval::consolidate(pool, id, &s).await?;
        let indexed = if s.config.enabled && s.error.is_none() {
            match batch(pool, id, &s).await {
                Ok(done) => done,
                Err(_) => {
                    sqlx::query(
                        "UPDATE graph_memory SET error='offline' WHERE graph=? AND generation=?",
                    )
                    .bind(id)
                    .bind(s.generation)
                    .execute(pool)
                    .await?;
                    false
                }
            }
        } else {
            false
        };
        drop(permit);
        if !consolidated && !indexed {
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    Ok(())
}
