// Local AI Desktop. Same corpus and transactions for baseline and hybrid measurements.
use super::*;
#[tokio::test]
#[ignore = "writes 100k synthetic notes to a temporary database"]
async fn knowledge_graph_scale() -> Result<()> {
    use std::time::Instant;
    let dir = tempfile::tempdir()?;
    let m = SessionManager::new(dir.path().into());
    let a = chat(&m).await;
    let root = append(
        &m,
        &a,
        entry(json!({"kind":"goal","title":"Corpus","content":"Audit workspace"})),
    )
    .await?;
    let id = root["graph_id"].as_i64().unwrap();
    let db = m.storage().pool().await?;
    let mut previous = 0;
    for size in [100, 1000, 10000, 50000, 100000] {
        let start = Instant::now();
        let mut tx = db.begin().await?;
        for i in previous..size {
            sqlx::query(
                "INSERT INTO graph_nodes(graph_id,kind,content,parents) VALUES(?,'fact',?,'[1]')",
            )
            .bind(id)
            .bind(format!("module_{i}.rs check_cache_{i} passed"))
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        let load = start.elapsed().as_millis();
        previous = size;
        let mut times = vec![];
        let mut hits = 0;
        let mut writes = vec![];
        for i in 0..30 {
            let query = format!("check_cache_{}", (i * 37) % size);
            let now = Instant::now();
            let result = read(
                &m,
                &a,
                serde_json::from_value(json!({"query":query}))?,
                true,
            )
            .await?
            .unwrap();
            times.push(now.elapsed().as_micros());
            hits += usize::from(result.to_string().contains(&format!("{query} passed")));
            let now = Instant::now();
            append(
                &m,
                &a,
                entry(json!({"kind":"fact","content":format!("sample {size} {i}"),"graph_id":id})),
            )
            .await?;
            writes.push(now.elapsed().as_micros());
        }
        times.sort();
        writes.sort();
        let bytes: i64 = sqlx::query_scalar(
            "SELECT page_count * page_size FROM pragma_page_count,pragma_page_size",
        )
        .fetch_one(db)
        .await?;
        println!(
            "scale {size} load_ms={load} read_us={}/{} hit={hits}/30 write_us={}/{} bytes={bytes}",
            times[15], times[28], writes[15], writes[28]
        );
    }
    Ok(())
}

// Keep this separate from the before/after fixture so it can be run overnight.
#[tokio::test]
#[ignore = "requires a local CPU embedding server on port 18947"]
async fn knowledge_graph_vector_scale() -> Result<()> {
    use std::time::Instant;
    let size = std::env::var("GRAPH_BENCH_SIZE")
        .unwrap_or_else(|_| "100".into())
        .parse::<i64>()?;
    ensure!((1..=100_000).contains(&size), "Size outside 1..=100000");
    let dir = tempfile::tempdir()?;
    let manager = SessionManager::new(dir.path().into());
    let session = chat(&manager).await;
    let db = manager.storage().pool().await?;
    let mut tx = db.begin().await?;
    let id = create(&mut tx, &session, "Corpus").await?;
    sqlx::query(
        "WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<?)
        INSERT INTO graph_nodes(graph_id,kind,content,parents)
        SELECT ?,'fact','Проверка модуля cache_'||i||'.rs after database migration','[]' FROM ids",
    )
    .bind(size)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    vectors::configure(
        &mut tx,
        id,
        vectors::Config {
            enabled: true,
            ..Default::default()
        },
        false,
    )
    .await?;
    tx.commit().await?;
    let start = Instant::now();
    vectors::run(db, id).await?;
    let s = vectors::state(&mut *db.acquire().await?, id).await?;
    ensure!(s.indexed == size, "Index paused after {} notes", s.indexed);
    let initial = start.elapsed();
    sqlx::query("INSERT INTO graph_nodes(graph_id,kind,content,parents) VALUES(?,'result','Cache restored successfully','[]')").bind(id).execute(db).await?;
    let start = Instant::now();
    vectors::run(db, id).await?;
    let delta = start.elapsed();
    let s = vectors::state(&mut *db.acquire().await?, id).await?;
    assert_eq!(s.indexed, size + 1);
    let bytes: i64 =
        sqlx::query_scalar("SELECT page_count*page_size FROM pragma_page_count,pragma_page_size")
            .fetch_one(db)
            .await?;
    println!("vectors={size} initial={initial:?} one_more={delta:?} bytes={bytes}");
    Ok(())
}
