// Local AI Desktop. Only content-bearing terms can justify a branch match.
use super::*;
use std::collections::BTreeSet;

fn terms(text: &str) -> BTreeSet<String> {
    text.split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|s| s.chars().count() >= 3)
        .take(40)
        .map(str::to_lowercase)
        .filter(|s| {
            !matches!(
                s.as_str(),
                "the"
                    | "and"
                    | "for"
                    | "this"
                    | "with"
                    | "from"
                    | "для"
                    | "это"
                    | "как"
                    | "или"
                    | "что"
                    | "при"
                    | "exit"
                    | "cat"
                    | "src"
            )
        })
        .collect()
}
fn expression(graph: i64, words: &BTreeSet<String>) -> String {
    format!(
        "scope:{graph} AND body:({})",
        words
            .iter()
            .take(16)
            .map(|s| format!("\"{s}\""))
            .collect::<Vec<_>>()
            .join(" OR ")
    )
}
pub(super) async fn branch(
    db: &mut SqliteConnection,
    graph: i64,
    text: &str,
) -> Result<Option<i64>> {
    let words = terms(text);
    if words.is_empty() {
        return Ok(None);
    }
    // Keep the category and scope constraints in FTS. A join can cause SQLite
    // to evaluate MATCH once per note on high-frequency terms.
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT rowid,body FROM graph_fts WHERE graph_fts MATCH ? ORDER BY rowid DESC LIMIT 24",
    )
    .bind(format!(
        "({}) AND category:(plan OR intention)",
        expression(graph, &words)
    ))
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(id, text)| {
            let other = terms(&text);
            let common: Vec<_> = words.intersection(&other).collect();
            (common.len() >= 2
                || common
                    .iter()
                    .any(|s| s.contains('_') || s.chars().count() >= 7))
            .then_some((common.len(), id))
        })
        .max()
        .map(|(_, id)| id))
}

// Suggestions never rewrite historical edges or replace evidence.
pub(super) async fn consolidate(
    pool: &sqlx::SqlitePool,
    id: i64,
    s: &vectors::State,
) -> Result<bool> {
    let rows:Vec<(i64,String,String,String)>=sqlx::query_as("SELECT id,kind,content,parents FROM graph_nodes WHERE graph_id=? AND id>? ORDER BY id LIMIT 24")
 .bind(id).bind(s.consolidated).fetch_all(pool).await?;
    let Some((last, ..)) = rows.last() else {
        return Ok(false);
    };
    let mut proposals = vec![];
    let mut db = pool.acquire().await?;
    for (node, kind, text, parents) in &rows {
        if matches!(kind.as_str(), "plan" | "goal" | "intention") {
            continue;
        }
        if let Some(candidate) = branch(&mut db, id, text).await? {
            if !serde_json::from_str::<Vec<i64>>(parents)?.contains(&candidate) {
                proposals.push((*node, candidate, "topic"))
            }
        }
        let words = terms(text);
        if words.len() < 2 {
            continue;
        }
        let similar:Vec<(i64,String)>=sqlx::query_as("SELECT rowid,body FROM graph_fts WHERE graph_fts MATCH ? AND rowid<? ORDER BY rowid DESC LIMIT 8")
 .bind(expression(id,&words)).bind(node).fetch_all(&mut *db).await?;
        for (other, body) in similar {
            let old = terms(&body);
            let overlap = words.intersection(&old).count();
            if overlap < 2 || overlap * 4 < words.union(&old).count() * 3 {
                continue;
            }
            let flags = |s: &str| {
                s.split_whitespace()
                    .filter(|x| {
                        x.chars().any(char::is_numeric)
                            || matches!(
                                x.to_lowercase().as_str(),
                                "not" | "no" | "не" | "нет" | "never" | "без" | "false" | "true"
                            )
                    })
                    .map(str::to_lowercase)
                    .collect::<Vec<_>>()
            };
            let rel = if text == &body {
                "same_text"
            } else if flags(text) != flags(&body) {
                "review"
            } else {
                "related_to"
            };
            proposals.push((*node, other, rel));
            break;
        }
    }
    drop(db);
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if sqlx::query(
        "UPDATE graph_memory SET consolidated=? WHERE graph=? AND generation=? AND consolidated=?",
    )
    .bind(last)
    .bind(id)
    .bind(s.generation)
    .bind(s.consolidated)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        == 0
    {
        return Ok(false);
    }
    for (node, target, rel) in proposals {
        sqlx::query("INSERT OR IGNORE INTO graph_links VALUES(?,?,?)")
            .bind(node)
            .bind(target)
            .bind(rel)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("INSERT INTO graph_outline(branch,kind,latest)
        SELECT l.target,n.kind,max(n.id) FROM graph_nodes n
        JOIN graph_links l ON l.node=n.id JOIN graph_nodes b ON b.id=l.target
        WHERE n.graph_id=? AND n.id>? AND n.id<=? AND l.relation IN ('part_of','legacy','topic')
        AND b.kind IN ('plan','intention') AND n.kind IN ('fact','decision','failure','result','conclusion','observation')
        GROUP BY l.target,n.kind ON CONFLICT(branch,kind) DO UPDATE SET latest=max(latest,excluded.latest)")
        .bind(id).bind(s.consolidated).bind(last).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(true)
}

#[derive(Default)]
struct Rank {
    score: f32,
    why: Vec<&'static str>,
}
fn fuse(
    ranks: &mut std::collections::BTreeMap<i64, Rank>,
    ids: &[i64],
    reason: &'static str,
    weight: f32,
) {
    for (pos, id) in ids.iter().enumerate() {
        let rank = ranks.entry(*id).or_default();
        rank.score += weight / (12. + pos as f32);
        rank.why.push(reason);
    }
}
pub(super) async fn search(
    db: &mut SqliteConnection,
    id: i64,
    q: &str,
    semantic: &[i64],
    depth: usize,
    brief: bool,
) -> Result<Vec<Value>> {
    let mut ranks = std::collections::BTreeMap::new();
    let words = terms(q);
    let lower = q.trim().to_lowercase();
    let technical: BTreeSet<_> = q
        .split_whitespace()
        .filter(|w| w.contains(['_', '/', '.']))
        .take(4)
        .flat_map(terms)
        .collect();
    if !technical.is_empty() {
        let exact: Vec<i64> = sqlx::query_scalar(
            "SELECT rowid FROM graph_fts WHERE graph_fts MATCH ? ORDER BY rowid DESC LIMIT 24",
        )
        .bind(expression(id, &technical).replace(" OR ", " AND "))
        .fetch_all(&mut *db)
        .await?;
        fuse(&mut ranks, &exact, "identifier", 1.5);
    }
    if !words.is_empty() {
        let mut hits: Vec<(i64, String)> = sqlx::query_as(
            "SELECT rowid,body FROM graph_fts WHERE graph_fts MATCH ? ORDER BY rowid DESC LIMIT 64",
        )
        .bind(expression(id, &words))
        .fetch_all(&mut *db)
        .await?;
        hits.sort_by_cached_key(|(_, body)| {
            let other = terms(body);
            let exact = body.to_lowercase().contains(&lower);
            let matched = words
                .intersection(&other)
                .map(|w| if w.contains('_') { 4 } else { 1 })
                .sum::<usize>();
            std::cmp::Reverse((exact, matched, usize::MAX - other.len()))
        });
        fuse(
            &mut ranks,
            &hits.iter().map(|x| x.0).collect::<Vec<_>>(),
            "text",
            1.,
        );
        if let Some(branch) = branch(db, id, q).await? {
            fuse(&mut ranks, &[branch], "topic", 0.7)
        }
    }
    fuse(&mut ranks, semantic, "vector", 1.);
    let recent: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM graph_nodes WHERE graph_id=? ORDER BY id DESC LIMIT 6")
            .bind(id)
            .fetch_all(&mut *db)
            .await?;
    if brief || q.is_empty() {
        fuse(&mut ranks, &recent, "recent", 0.42);
    }
    if brief {
        let milestones:Vec<(String,i64)>=sqlx::query_as("WITH kinds(kind) AS (VALUES ('goal'),('plan'),('decision'),('failure'),('result'),('conclusion'))
        SELECT kind,(SELECT id FROM graph_nodes n WHERE graph_id=? AND n.kind=k.kind ORDER BY id DESC LIMIT 1) AS latest FROM kinds k WHERE latest IS NOT NULL")
        .bind(id).fetch_all(&mut *db).await?;
        for (kind, n) in milestones {
            fuse(
                &mut ranks,
                &[n],
                "milestone",
                if kind == "goal" { 1.15 } else { 0.36 },
            );
        }
    }
    let mut seeds: Vec<_> = ranks.keys().copied().collect();
    seeds.sort_by(|a, b| ranks[b].score.total_cmp(&ranks[a].score));
    seeds.truncate(4);
    for hop in 0..depth {
        if seeds.is_empty() {
            break;
        }
        let neighbors:Vec<i64>=sqlx::query_scalar("SELECT DISTINCT id FROM (SELECT target id FROM graph_links WHERE node IN (SELECT value FROM json_each(?)) UNION ALL SELECT node id FROM graph_links WHERE target IN (SELECT value FROM json_each(?))) LIMIT 16")
 .bind(sqlx::types::Json(&seeds)).bind(sqlx::types::Json(&seeds)).fetch_all(&mut *db).await?;
        fuse(&mut ranks, &neighbors, "link", 0.45 / (hop + 1) as f32);
        seeds = neighbors;
    }
    if brief && depth > 0 {
        let branches: Vec<i64> = ranks.keys().copied().collect();
        let summary:Vec<i64>=sqlx::query_scalar("SELECT DISTINCT latest FROM graph_outline WHERE branch IN (SELECT value FROM json_each(?)) ORDER BY latest DESC LIMIT 12")
            .bind(sqlx::types::Json(branches)).fetch_all(&mut *db).await?;
        fuse(&mut ranks, &summary, "branch_summary", 0.65);
    }
    let nodes: Vec<Node> = sqlx::query_as(
        "SELECT * FROM graph_notes WHERE graph_id=? AND id IN (SELECT value FROM json_each(?))",
    )
    .bind(id)
    .bind(sqlx::types::Json(ranks.keys().collect::<Vec<_>>()))
    .fetch_all(db)
    .await?;
    let mut scored = vec![];
    for n in nodes {
        let mut r = ranks.remove(&n.id).unwrap();
        if n.replaced.is_some() && brief {
            continue;
        }
        if !lower.is_empty() && n.content.to_lowercase().contains(&lower) {
            r.score += 0.15;
            r.why.push("exact");
        }
        if n.source == "tool" || n.source == "user" {
            r.score *= 1.08
        }
        if n.kind == "hypothesis" || n.kind == "intention" {
            r.score *= 0.85
        }
        scored.push((r, n))
    }
    scored.sort_by(|a, b| b.0.score.total_cmp(&a.0.score).then(b.1.id.cmp(&a.1.id)));
    let mut seen = BTreeSet::new();
    let mut values = vec![];
    for (rank, mut n) in scored {
        if !seen.insert((n.kind.clone(), n.content.clone())) {
            continue;
        }
        if brief {
            n.content = n.content.chars().take(240).collect();
            n.session = None;
            n.links.0.truncate(3);
        }
        let mut value = json!(n);
        value["why"] = json!(rank.why);
        values.push(value);
        if values.len() >= 12 {
            break;
        }
    }
    Ok(values)
}
