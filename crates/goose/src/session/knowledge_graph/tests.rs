// Local AI Desktop. All fixtures use isolated temporary SQLite databases.
use super::*;
use vectors::{configure, state, Config};

#[tokio::test]
async fn knowledge_graph_branches_revisions_and_isolation() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let m = SessionManager::new(dir.path().into());
    let a = chat(&m).await;
    let b = chat(&m).await;
    let add = |v| append(&m, &a, entry(v));
    let root = add(json!({"title":"Review","kind":"goal","content":"Review platform"})).await?;
    let id = root["graph_id"].as_i64().unwrap();
    let plan=add(json!({"graph_id":id,"kind":"plan","content":"Study session_cache database","parents":[root["node_id"]]})).await?;
    let other =
        add(json!({"graph_id":id,"kind":"plan","content":"Investigate renderer layout"})).await?;
    let fact =
        json!({"graph_id":id,"kind":"fact","content":"session_cache database enabled version 2"});
    let old = add(fact.clone()).await?;
    assert_eq!(add(fact).await?["node_id"], old["node_id"]);
    let new=add(json!({"graph_id":id,"kind":"decision","content":"session_cache database disabled version 3","links":[{"target":old["node_id"],"relation":"supersedes"},{"target":other["node_id"],"relation":"depends_on"}]})).await?;
    let snapshot = read(&m, &a, Page::default(), false).await?.unwrap();
    assert_eq!(snapshot["nodes"][0]["parents"], json!([plan["node_id"]]));
    assert_eq!(snapshot["nodes"][1]["replaced"], new["node_id"]);
    assert_eq!(snapshot["nodes"][0]["links"].as_array().unwrap().len(), 2);
    let query = || Page {
        query: Some("session_cache".into()),
        budget: Some(1000),
        ..Default::default()
    };
    let brief = read(&m, &a, query(), true).await?.unwrap();
    assert!(brief.to_string().contains("version 3") && !brief.to_string().contains("version 2"));
    assert!(brief.to_string().chars().count() <= 1000);
    assert!(read(&m, &b, query(), true).await?.is_none());
    let other_graph = append(
        &m,
        &b,
        entry(json!({"title":"Other","kind":"goal","content":"other project"})),
    )
    .await?;
    assert!(add(json!({"graph_id":id,"kind":"fact","content":"bad","links":[{"target":other_graph["node_id"],"relation":"related_to"}]})).await.is_err());
    assert!(
        add(json!({"graph_id":id,"kind":"fact","content":"password=hunter2"}))
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn knowledge_graph_v19_rollback_and_backfill() -> Result<()> {
    let mut db = sqlx::SqlitePool::connect("sqlite::memory:")
        .await?
        .acquire()
        .await?;
    sqlx::raw_sql("CREATE TABLE sessions(id TEXT PRIMARY KEY);
 CREATE TABLE knowledge_graphs(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL);
 CREATE TABLE graph_nodes(id INTEGER PRIMARY KEY AUTOINCREMENT,graph_id INTEGER,kind TEXT,content TEXT,parents TEXT);
 INSERT INTO knowledge_graphs VALUES(7,'Old');
 INSERT INTO graph_nodes VALUES(5,7,'goal','Research','[]'),(18,7,'fact','archive_index.rs','[5]');").execute(&mut *db).await?;
    use sqlx::Connection;
    let mut tx = db.begin().await?;
    create_tables(&mut tx).await?;
    tx.rollback().await?;
    let mut tx = db.begin().await?;
    create_tables(&mut tx).await?;
    create_tables(&mut tx).await?;
    tx.commit().await?;
    let hits = retrieval::search(&mut db, 7, "archive_index.rs", &[], 1, false).await?;
    assert_eq!(hits[0]["id"], 18);
    assert_eq!(hits[0]["parents"], json!([5]));
    assert_eq!(hits[1]["id"], 5);
    assert_eq!(hits[0]["source"], "legacy");
    Ok(())
}

#[tokio::test]
async fn knowledge_graph_provider_failure_and_consolidation() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let m = SessionManager::new(dir.path().into());
    let a = chat(&m).await;
    let root = append(
        &m,
        &a,
        entry(json!({"title":"Review","kind":"goal","content":"Review"})),
    )
    .await?;
    let id = root["graph_id"].as_i64().unwrap();
    for content in [
        "Service cache is enabled version 2",
        "Service cache is not enabled version 3",
    ] {
        append(
            &m,
            &a,
            entry(json!({"graph_id":id,"kind":"fact","content":content})),
        )
        .await?;
    }
    let pool = m.storage().pool().await?;
    let c = Config {
        enabled: true,
        port: 1,
        ..Config::default()
    };
    configure(&mut *pool.acquire().await?, id, c, false).await?;
    vectors::run(pool, id).await?;
    let s = state(&mut *pool.acquire().await?, id).await?;
    assert!(s.error.is_some());
    assert_eq!(s.cursor, 0);
    let page = read(
        &m,
        &a,
        Page {
            query: Some("cache".into()),
            ..Default::default()
        },
        false,
    )
    .await?
    .unwrap();
    assert!(page.to_string().contains("review"));
    assert_eq!(page["nodes"].as_array().unwrap().len(), 2);
    Ok(())
}

#[tokio::test]
#[ignore = "requires a local CPU embedding server on port 18947"]
async fn knowledge_graph_real_cpu() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let m = SessionManager::new(dir.path().into());
    let a = chat(&m).await;
    let root = append(
        &m,
        &a,
        entry(json!({"title":"Research","kind":"goal","content":"Evaluate systems"})),
    )
    .await?;
    let id = root["graph_id"].as_i64().unwrap();
    let corpus = [
        (
            "Database backup and recovery after a disk failure",
            "Как восстановить данные из резервной копии?",
        ),
        (
            "Снижение использования видеопамяти при запуске нейросети",
            "How can I reduce GPU memory consumption during inference?",
        ),
        (
            "Password reset link expires after ten minutes",
            "Время жизни ссылки для сброса пароля",
        ),
        (
            "Индексирование документов для полнотекстового поиска",
            "How do we index text for document retrieval?",
        ),
    ];
    for (content, _) in corpus {
        manage(&m,json!({"sessionId":a,"action":"add","entry":{"graph_id":id,"kind":"fact","content":content}})).await?;
    }
    let pool = m.storage().pool().await?;
    // Drain wakeups from setup before simulating an interrupted worker.
    pool.close().await;
    drop(m);
    let m = SessionManager::new(dir.path().into());
    let pool = m.storage().pool().await?;
    let c = Config {
        enabled: true,
        batch: 2,
        ..Default::default()
    };
    configure(&mut *pool.acquire().await?, id, c.clone(), false).await?;
    let now = std::time::Instant::now();
    let initial = state(&mut *pool.acquire().await?, id).await?;
    assert!(vectors::batch(pool, id, &initial).await?);
    drop(m);
    let m = SessionManager::new(dir.path().into());
    let pool = m.storage().pool().await?;
    vectors::run(pool, id).await?;
    let s = state(&mut *pool.acquire().await?, id).await?;
    println!(
        "5 notes, restart {:?}, dim {:?}, error {:?}",
        now.elapsed(),
        s.dimension,
        s.error
    );
    assert_eq!(s.dimension, Some(1024));
    assert!(!vectors::batch(pool, id, &s).await?);
    let mut hits = 0;
    let mut rr = 0.;
    for (text, q) in corpus {
        let now = std::time::Instant::now();
        let page = read(
            &m,
            &a,
            Page {
                query: Some(q.into()),
                ..Default::default()
            },
            false,
        )
        .await?
        .unwrap();
        let rank = page["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .position(|n| n["content"] == text);
        println!("rank {rank:?} time {:?}", now.elapsed());
        if let Some(pos) = rank {
            hits += usize::from(pos == 0);
            rr += 1. / (pos + 1) as f64;
        }
    }
    println!("top1 {hits}/4 MRR {}", rr / 4.);
    assert_eq!(hits, 4);
    let last = std::time::Instant::now();
    let reused = vectors::search(pool, id, &s, corpus[3].1, false).await?;
    assert!(!reused.is_empty());
    println!("cached query {:?}", last.elapsed());
    assert!(vectors::sensitive_query("password=example"));
    assert!(vectors::sensitive_query("Bearer abcdef"));
    assert!(vectors::sensitive_query("API_KEY: confidential"));
    configure(
        &mut *pool.acquire().await?,
        id,
        Config {
            revision: "new".into(),
            enabled: false,
            ..c
        },
        false,
    )
    .await?;
    assert_eq!(state(&mut *pool.acquire().await?, id).await?.cursor, 0);
    vectors::run(pool, id).await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM graph_bands")
            .fetch_one(pool)
            .await?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn knowledge_graph_window_compaction_and_cleanup() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let m = SessionManager::new(dir.path().into());
    let a = chat(&m).await;
    let graph = manage(
        &m,
        json!({"sessionId":a,"action":"create","title":"Archive"}),
    )
    .await?;
    let id = graph["active"].as_i64().unwrap();
    let pool = m.storage().pool().await?;
    let mut tx = pool.begin().await?;
    sqlx::query("WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<420)
 INSERT INTO graph_nodes(graph_id,kind,content,parents) SELECT ?,'fact','archive_'||i,'[]' FROM ids").bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    let window = manage(&m, json!({"sessionId":a,"action":"view","id":id})).await?;
    assert_eq!(window["nodes"].as_array().unwrap().len(), 400);
    let earlier = manage(
        &m,
        json!({"sessionId":a,"action":"view","id":id,"before":window["nodes"][0]["id"]}),
    )
    .await?;
    assert_eq!(earlier["nodes"].as_array().unwrap().len(), 20);
    let page = Page::context(
        &[crate::conversation::message::Message::user().with_text("Find archive_12")],
        6000,
    );
    let restored = read(&m, &a, page, true).await?.unwrap();
    assert_eq!(restored["nodes"][0]["content"], "archive_12");
    let tiny = Page::context(&[], 100);
    assert!(read(&m, &a, tiny, true).await?.is_none());
    manage(&m, json!({"sessionId":a,"action":"delete","id":id})).await?;
    let remaining:i64=sqlx::query_scalar("SELECT (SELECT count(*) FROM graph_memory)+(SELECT count(*) FROM graph_fts)+(SELECT count(*) FROM graph_origin)+(SELECT count(*) FROM graph_links)").fetch_one(pool).await?;
    assert_eq!(remaining, 0);
    Ok(())
}

#[tokio::test]
#[ignore = "requires LAD_GRAPH_SERVER and LAD_GRAPH_MODEL pointing to the installed runtime and GGUF"]
async fn knowledge_graph_managed_cpu_lifecycle() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let manager = SessionManager::new(dir.path().into());
    let session = chat(&manager).await;
    let create_graph = || {
        manage(
            &manager,
            json!({"sessionId":session,"action":"create","title":"Autostart"}),
        )
    };
    let first = create_graph().await?["active"].as_i64().unwrap();
    manage(&manager,json!({"sessionId":session,"action":"add","entry":{"kind":"fact","content":"A local graph","graph_id":first}})).await?;
    let enable = |id: i64, enabled: bool| {
        manage(
            &manager,
            json!({"sessionId":session,"action":"configure","id":id,"config":{"enabled":enabled},"reset":false}),
        )
    };
    assert!(server::endpoint().await.is_err());
    assert_eq!(enable(first, true).await?["memory"]["managed"], true);
    let pool = manager.storage().pool().await?;
    tokio::time::timeout(std::time::Duration::from_secs(40), async {
        loop {
            let s = state(&mut *pool.acquire().await?, first).await?;
            ensure!(
                s.error.as_deref() != Some("startup"),
                "Worker could not start"
            );
            if s.indexed == 1 {
                assert_eq!(s.dimension, Some(1024));
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    let (port, key) = server::endpoint().await?;
    let res = reqwest::Client::builder()
        .no_proxy()
        .build()?
        .get(format!("http://127.0.0.1:{port}/v1/models"))
        .send()
        .await?;
    assert_eq!(res.status().as_u16(), 401);
    let second = create_graph().await?["active"].as_i64().unwrap();
    enable(second, true).await?;
    enable(second, false).await?;
    assert_eq!(server::endpoint().await?.1, key);
    manage(
        &manager,
        json!({"sessionId":session,"action":"delete","id":first}),
    )
    .await?;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while server::endpoint().await.is_ok() {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await?;
    assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .is_err());
    Ok(())
}

// Modified for Local AI Desktop: verify generation isolation at the HTTP and SQLite boundaries.
#[tokio::test]
async fn knowledge_graph_generation_settings_are_isolated() -> Result<()> {
    use crate::session::generation::{self, Request};
    use goose_providers::base::SamplingBackend;
    use wiremock::{matchers::path, Mock, MockServer, ResponseTemplate};
    let server = MockServer::start().await;
    Mock::given(path("/v1/embeddings"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"data":[{"index":0,"embedding":[1.0,0.0]}]})),
        )
        .expect(1)
        .mount(&server)
        .await;
    let dir = tempfile::tempdir()?;
    let manager = SessionManager::new(dir.path().into());
    let session = chat(&manager).await;
    let root = append(
        &manager,
        &session,
        entry(json!({"title":"Study","kind":"goal","content":"Test memory"})),
    )
    .await?;
    let id = root["graph_id"].as_i64().unwrap();
    let pool = manager.storage().pool().await?;
    let config = Config {
        model: "test-encoder".into(),
        external: true,
        enabled: true,
        port: server.address().port(),
        ..Default::default()
    };
    configure(&mut *pool.acquire().await?, id, config.clone(), false).await?;
    manager
        .set_extension_value(&session, "native_mode", "v1", json!(true))
        .await?;
    let apply = |temperature: f64| {
        generation::manage(
            &manager,
            Request {
                session_id: session.clone(),
                apply: Some(
                    serde_json::from_value(
                        json!({"preset":"custom","values":{"temperature":temperature,"top_k":40}}),
                    )
                    .unwrap(),
                ),
            },
            SamplingBackend::LlamaServer,
        )
    };
    apply(0.7).await?;
    vectors::run(pool, id).await?;
    let before = state(&mut *pool.acquire().await?, id).await?;
    assert_eq!(before.indexed, 1);
    let requests = server.received_requests().await.unwrap();
    assert_eq!(
        requests[0].body_json::<Value>()?,
        json!({"model":"test-encoder","input":["Test memory"]})
    );
    apply(0.2).await?;
    let after = state(&mut *pool.acquire().await?, id).await?;
    assert_eq!(*after.config, config);
    assert_eq!(
        (before.generation, before.cursor, before.indexed),
        (after.generation, after.cursor, after.indexed)
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM graph_vectors")
            .fetch_one(pool)
            .await?,
        1
    );
    Ok(())
}
