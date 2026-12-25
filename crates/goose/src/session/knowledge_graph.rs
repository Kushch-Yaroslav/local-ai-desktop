// Local AI Desktop. Only session bindings depend on the lifetime of a chat.
mod automation;
mod retrieval;
mod server;
mod vectors;
use super::SessionManager;
use anyhow::{ensure, Context, Result};
pub(crate) use automation::{checkpoint, finish};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
pub(crate) use server::refresh as refresh_embeddings;
use sqlx::{Sqlite, SqliteConnection, Transaction};

pub(super) async fn create_tables(tx: &mut Transaction<'_, Sqlite>) -> Result<()> {
    for statement in [
        "CREATE TABLE IF NOT EXISTS knowledge_graphs(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)",
        "CREATE TABLE IF NOT EXISTS graph_sessions(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, graph_id INTEGER NOT NULL REFERENCES knowledge_graphs(id) ON DELETE CASCADE)",
        "CREATE INDEX IF NOT EXISTS graph_bindings ON graph_sessions(graph_id)",
        "CREATE TABLE IF NOT EXISTS graph_nodes(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id INTEGER NOT NULL REFERENCES knowledge_graphs(id) ON DELETE CASCADE, kind TEXT NOT NULL, content TEXT NOT NULL, parents TEXT NOT NULL)",
        "CREATE TABLE IF NOT EXISTS graph_automation(
            session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
            enabled INTEGER NOT NULL DEFAULT 1,
            turn_id TEXT, anchor INTEGER REFERENCES graph_nodes(id) ON DELETE SET NULL,
            processed INTEGER NOT NULL DEFAULT 0)",
        "CREATE INDEX IF NOT EXISTS graph_order ON graph_nodes(graph_id,id)",
    ] {
        sqlx::query(statement).execute(&mut **tx).await?;
    }
    sqlx::raw_sql(include_str!("knowledge_graph/schema.sql"))
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn current(db: &mut SqliteConnection, session: &str) -> Result<Option<i64>> {
    Ok(
        sqlx::query_scalar("SELECT graph_id FROM graph_sessions WHERE session_id=?")
            .bind(session)
            .fetch_optional(db)
            .await?,
    )
}

async fn attach(db: &mut SqliteConnection, session: &str, id: i64) -> Result<()> {
    sqlx::query("INSERT INTO graph_sessions(session_id,graph_id) VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET graph_id=excluded.graph_id")
        .bind(session).bind(id).execute(db).await?;
    Ok(())
}

async fn create(db: &mut SqliteConnection, session: &str, title: &str) -> Result<i64> {
    let title = title.trim();
    ensure!(
        (1..=120).contains(&title.chars().count()),
        "Expected a title of 1–120 characters"
    );
    let id = sqlx::query("INSERT INTO knowledge_graphs(title) VALUES (?)")
        .bind(title)
        .execute(&mut *db)
        .await?
        .last_insert_rowid();
    attach(db, session, id).await?;
    Ok(id)
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum Action {
    List,
    Status,
    Automation {
        enabled: bool,
    },
    Add {
        entry: Entry,
    },
    View {
        id: i64,
        after: Option<i64>,
        before: Option<i64>,
    },
    Configure {
        id: i64,
        config: vectors::Config,
        reset: bool,
    },
    Search {
        id: i64,
        query: String,
    },
    Create {
        title: String,
    },
    Attach {
        id: i64,
    },
    Detach,
    Delete {
        id: i64,
    },
}

#[derive(Serialize, sqlx::FromRow)]
struct Node {
    id: i64,
    kind: String,
    content: String,
    parents: sqlx::types::Json<Vec<i64>>,
    source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    created: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<String>,
    links: sqlx::types::Json<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    replaced: Option<i64>,
}

pub(crate) async fn manage(manager: &SessionManager, params: Value) -> Result<Value> {
    let session = params["sessionId"]
        .as_str()
        .context("Missing sessionId")?
        .to_owned();
    let action: Action = serde_json::from_value(params)?;
    let pool = manager.storage().pool().await?;
    if matches!(action, Action::Status) {
        let active = current(&mut *pool.acquire().await?, &session).await?;
        return Ok(json!({"active":active}));
    }
    if let Action::Search { id, query } = action {
        ensure!(
            current(&mut *pool.acquire().await?, &session).await? == Some(id),
            "Attach this graph first"
        );
        let page = Page {
            query: Some(query),
            ..Default::default()
        };
        let result = read(manager, &session, page, false)
            .await?
            .context("Graph detached")?;
        ensure!(result["graph_id"] == id, "Graph changed");
        return Ok(result);
    }
    let refresh = matches!(action, Action::Configure { .. } | Action::Delete { .. });
    let mut tx = if matches!(action, Action::List | Action::View { .. }) {
        pool.begin().await?
    } else {
        pool.begin_with("BEGIN IMMEDIATE").await?
    };
    let mut view = None;
    let mut cursor = None;
    let mut older = None;
    match action {
        Action::List | Action::Status => (),
        Action::Add { entry } => {
            ensure!(entry.graph_id.is_some(), "Attach a graph first");
            // Use the same transaction and validation as a model write.
            write_entry(&mut tx, &session, entry, "user").await?;
        }
        Action::Search { .. } => unreachable!(),
        Action::Configure { id, config, reset } => {
            ensure!(
                current(&mut tx, &session).await? == Some(id),
                "Attach this graph first"
            );
            vectors::configure(&mut tx, id, config, reset).await?;
        }
        Action::View { id, after, before } => {
            older = before;
            view = Some(id);
            cursor = after;
        }
        Action::Create { title } => {
            create(&mut tx, &session, &title).await?;
        }
        Action::Attach { id } => attach(&mut tx, &session, id).await?,
        Action::Automation { enabled } => {
            automation::set_enabled(&mut tx, &session, enabled).await?
        }
        Action::Detach => {
            automation::set_enabled(&mut tx, &session, false).await?;
            sqlx::query("DELETE FROM graph_sessions WHERE session_id=?")
                .bind(&session)
                .execute(&mut *tx)
                .await?;
        }
        Action::Delete { id } => {
            // Deleting a shared graph must not resurrect it on the next tool result.
            sqlx::query("INSERT INTO graph_automation(session_id,enabled)
                SELECT session_id,0 FROM graph_sessions WHERE graph_id=?
                ON CONFLICT(session_id) DO UPDATE SET enabled=0, turn_id=NULL, anchor=NULL, processed=0")
                .bind(id).execute(&mut *tx).await?;
            sqlx::query("DELETE FROM knowledge_graphs WHERE id=?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
    }
    let active = current(&mut tx, &session).await?;
    let rows: Vec<(i64, String, i64, i64)> = sqlx::query_as(
        "SELECT g.id,g.title,m.total,(SELECT count(*) FROM graph_sessions s WHERE s.graph_id=g.id)
        FROM knowledge_graphs g JOIN graph_memory m ON m.graph=g.id ORDER BY m.latest DESC,g.id DESC",
    )
    .fetch_all(&mut *tx)
    .await?;
    let graphs = rows.iter().map(|(id,title,count,sessions)| {
        json!({ "id":id,"title":title,"count":count,"sessions":sessions })
    }).collect::<Vec<_>>();
    let selected = view
        .or(active)
        .filter(|id| rows.iter().any(|r| r.0 == *id))
        .or_else(|| rows.first().map(|r| r.0));
    // Entries are immutable. A viewer only needs additions since its last refresh.
    let after = cursor.filter(|_| view == selected);
    let mut nodes: Vec<Node> = sqlx::query_as(
        "SELECT * FROM graph_notes WHERE graph_id=? AND id>? AND id<? ORDER BY id DESC LIMIT 401",
    )
    .bind(selected)
    .bind(after.unwrap_or(0))
    .bind(older.unwrap_or(i64::MAX))
    .fetch_all(&mut *tx)
    .await?;
    let has_older = nodes.len() > 400;
    nodes.truncate(400);
    nodes.reverse();
    let memory = if let Some(id) = selected {
        let state = vectors::state(&mut tx, id).await?;
        let indexed = state.indexed;
        json!({"managed":server::bundled(&state.config),"available":std::env::var_os("LAD_GRAPH_SERVER").is_some(),"config":state.config,"dimension":state.dimension,"indexed":indexed,"error":state.error,"consolidated":state.consolidated,"cursor":state.cursor})
    } else {
        Value::Null
    };
    let automatic = automation::enabled(&mut tx, &session).await?;
    tx.commit().await?;
    if refresh {
        server::refresh(pool);
    }
    if let Some(id) = active {
        vectors::wake(pool, id)
    }
    Ok(
        json!({"memory":memory,"older":has_older,"automatic":automatic,"active":active,"selected":selected,"graphs":graphs,"nodes":nodes,"after":after}),
    )
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
#[schemars(inline)]
enum Kind {
    Plan,
    Intention,
    Goal,
    Fact,
    Failure,
    Conclusion,
    Observation,
    Decision,
    Hypothesis,
    Result,
}

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum Relation {
    RelatedTo,
    DependsOn,
    DerivedFrom,
    Supports,
    Contradicts,
    Supersedes,
    Follows,
    Resolves,
    Causes,
}

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
struct Link {
    target: i64,
    relation: Relation,
}

#[derive(Deserialize, schemars::JsonSchema)]
pub(crate) struct Entry {
    kind: Kind,
    content: String,
    /// Explicit evidence, dependencies or revisions. Never infer causation from similarity.
    #[serde(default)]
    links: Vec<Link>,
    /// Existing hierarchical parent IDs, never implied by graph membership.
    #[serde(default)]
    parents: Vec<i64>,
    /// Required for an attached graph. Use the ID from graph_read.
    graph_id: Option<i64>,
    /// Only for creating a new graph when none is attached.
    title: Option<String>,
}

pub(crate) async fn append(manager: &SessionManager, session: &str, entry: Entry) -> Result<Value> {
    let pool = manager.storage().pool().await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    ensure!(
        automation::enabled(&mut tx, session).await?,
        "Automatic graph writing is off for this chat"
    );
    let result = write_entry(&mut tx, session, entry, "model").await?;
    tx.commit().await?;
    if let Some(id) = result["graph_id"].as_i64() {
        vectors::wake(pool, id);
    }
    Ok(result)
}

async fn write_entry(
    tx: &mut Transaction<'_, Sqlite>,
    session: &str,
    entry: Entry,
    source: &str,
) -> Result<Value> {
    ensure!(
        source == "user"
            || entry
                .title
                .as_ref()
                .is_none_or(|t| !automation::sensitive(t)),
        "Sensitive graph title"
    );
    let active = current(tx, session).await?;
    ensure!(
        entry.graph_id == active,
        "Graph changed. Call graph_read before writing."
    );
    let id = match active {
        Some(id) => id,
        None => {
            create(
                tx,
                session,
                entry
                    .title
                    .as_deref()
                    .context("Provide a title for the new graph")?,
            )
            .await?
        }
    };
    let content = entry.content.trim();
    ensure!(
        (1..=1500).contains(&content.chars().count()),
        "Expected 1–1500 characters"
    );
    let mut parents = entry.parents;
    parents.sort_unstable();
    parents.dedup();
    ensure!(parents.len() <= 8, "At most 8 parents");
    ensure!(entry.links.len() <= 8, "At most 8 cross-links");
    ensure!(
        source == "user" || !automation::sensitive(content),
        "Sensitive note"
    );
    for parent in parents.iter().chain(entry.links.iter().map(|l| &l.target)) {
        let found: i64 = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM graph_nodes WHERE graph_id=? AND id=?)",
        )
        .bind(id)
        .bind(parent)
        .fetch_one(&mut **tx)
        .await?;
        ensure!(found == 1, "Unknown parent in this graph: {parent}");
    }
    let kind = match entry.kind {
        Kind::Goal => "goal",
        Kind::Plan => "plan",
        Kind::Fact => "fact",
        Kind::Failure => "failure",
        Kind::Conclusion => "conclusion",
        Kind::Intention => "intention",
        Kind::Observation => "observation",
        Kind::Decision => "decision",
        Kind::Hypothesis => "hypothesis",
        Kind::Result => "result",
    };
    if source == "model" && !matches!(kind, "goal" | "plan" | "intention") && parents.len() == 1 {
        let root: bool = sqlx::query_scalar("SELECT kind='goal' FROM graph_nodes WHERE id=?")
            .bind(parents[0])
            .fetch_one(&mut **tx)
            .await?;
        if root {
            if let Some(branch) = retrieval::branch(tx, id, content).await? {
                parents[0] = branch;
            }
        }
    }
    if parents.is_empty() && !matches!(kind, "goal" | "plan" | "intention") && source != "user" {
        if let Some(branch) = retrieval::branch(tx, id, content).await? {
            parents.push(branch);
        }
    }
    let mut requested: Vec<_> = entry
        .links
        .iter()
        .map(|l| json!([l.target, l.relation]).to_string())
        .collect();
    requested.sort();
    requested.dedup();
    let existing:Option<i64>=sqlx::query_scalar("SELECT n.id FROM graph_nodes n JOIN graph_origin o ON o.node=n.id WHERE graph_id=? AND kind=? AND content=? AND parents=? AND o.source=? AND o.session=? AND o.explicit_links=? AND NOT EXISTS (SELECT 1 FROM graph_links WHERE target=n.id AND relation IN ('supersedes','resolves')) LIMIT 1")
        .bind(id).bind(kind).bind(content).bind(sqlx::types::Json(&parents)).bind(source).bind(session).bind(sqlx::types::Json(&requested)).fetch_optional(&mut **tx).await?;
    if let Some(node) = existing {
        return Ok(json!({"graph_id":id,"node_id":node,"duplicate":true}));
    }
    let node =
        sqlx::query("INSERT INTO graph_nodes(graph_id,kind,content,parents) VALUES(?,?,?,?)")
            .bind(id)
            .bind(kind)
            .bind(content)
            .bind(sqlx::types::Json(parents))
            .execute(&mut **tx)
            .await?
            .last_insert_rowid();
    sqlx::query("INSERT INTO graph_origin VALUES(?,?,?,unixepoch(),?)")
        .bind(node)
        .bind(source)
        .bind(session)
        .bind(sqlx::types::Json(requested))
        .execute(&mut **tx)
        .await?;
    for link in entry.links {
        sqlx::query("INSERT OR IGNORE INTO graph_links VALUES(?,?,?)")
            .bind(node)
            .bind(link.target)
            .bind(serde_json::to_value(link.relation)?.as_str())
            .execute(&mut **tx)
            .await?;
    }
    Ok(json!({"graph_id":id,"node_id":node}))
}

#[derive(Default, Deserialize, schemars::JsonSchema)]
pub(crate) struct Page {
    /// Return nodes older than this ID, newest first.
    before: Option<i64>,
    /// Search the attached graph for a question, topic or exact identifier.
    query: Option<String>,
    #[serde(skip)]
    budget: Option<usize>,
    #[serde(skip)]
    visible: String,
}

impl Page {
    pub(crate) fn context(
        turn: &[crate::conversation::message::Message],
        remaining: usize,
    ) -> Self {
        let mut query = turn
            .first()
            .map(|m| {
                m.user_visible_content()
                    .as_concat_text()
                    .chars()
                    .take(600)
                    .collect::<String>()
            })
            .unwrap_or_default();
        if let Some(progress) = turn.iter().rev().find(|m| {
            m.role == rmcp::model::Role::Assistant && m.is_user_visible() && m.is_tool_call()
        }) {
            let detail = progress.user_visible_content().as_concat_text();
            if !detail.is_empty() {
                query.push(' ');
                query.extend(detail.chars().take(180));
            }
        }
        let visible = turn
            .iter()
            .rev()
            .take(12)
            .filter(|m| m.is_user_visible())
            .map(|m| {
                m.user_visible_content()
                    .as_concat_text()
                    .chars()
                    .take(1600)
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        Self {
            query: Some(query),
            budget: Some((remaining / 5).min(8000)),
            visible,
            before: None,
        }
    }
}

pub(crate) async fn read(
    manager: &SessionManager,
    session: &str,
    page: Page,
    brief: bool,
) -> Result<Option<Value>> {
    let pool = manager.storage().pool().await?;
    let mut tx = pool.begin().await?;
    let Some(id) = current(&mut tx, session).await? else {
        return Ok(None);
    };
    let title: String = sqlx::query_scalar("SELECT title FROM knowledge_graphs WHERE id=?")
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    if brief || page.query.is_some() {
        let s = vectors::state(&mut tx, id).await?;
        tx.commit().await?;
        let budget = s.config.budget.min(page.budget.unwrap_or(8000));
        if brief && budget < 400 {
            return Ok(None);
        }
        let q = page
            .query
            .unwrap_or_default()
            .chars()
            .take(1200)
            .collect::<String>();
        vectors::wake(pool, id);
        let semantic = vectors::search(pool, id, &s, &q, brief)
            .await
            .unwrap_or_default();
        let mut tx = pool.begin().await?;
        ensure!(
            current(&mut tx, session).await? == Some(id),
            "Graph changed"
        );
        let hits = retrieval::search(&mut tx, id, &q, &semantic, s.config.depth, brief).await?;
        let mut result = json!({"graph_id":id,"title":title,"nodes":[],"more":false});
        for hit in hits {
            if brief
                && page
                    .visible
                    .lines()
                    .any(|line| line.trim() == hit["content"].as_str().unwrap_or_default())
            {
                continue;
            }
            result["nodes"].as_array_mut().unwrap().push(hit);
            if brief && result.to_string().chars().count() > budget {
                result["nodes"].as_array_mut().unwrap().pop();
                result["more"] = json!(true);
            }
        }
        return Ok(Some(result));
    }
    let mut nodes: Vec<Node> = sqlx::query_as(
        "SELECT * FROM graph_notes WHERE graph_id=? AND id<? ORDER BY id DESC LIMIT 9",
    )
    .bind(id)
    .bind(page.before.unwrap_or(i64::MAX))
    .fetch_all(&mut *tx)
    .await?;
    let more = nodes.len() > 8;
    nodes.truncate(8);
    Ok(Some(
        json!({"graph_id":id,"title":title,"nodes":nodes,"more":more}),
    ))
}

#[cfg(test)]
mod tests {
    mod hybrid {
        include!("knowledge_graph/tests.rs");
    }
    mod scale {
        include!("knowledge_graph/benchmark.rs");
    }
    use super::*;
    use crate::session::SessionType;

    async fn chat(m: &SessionManager) -> String {
        m.create_session(
            std::env::temp_dir(),
            "Research".into(),
            SessionType::User,
            Default::default(),
        )
        .await
        .unwrap()
        .id
    }
    fn entry(value: Value) -> Entry {
        serde_json::from_value(value).unwrap()
    }

    #[tokio::test]
    async fn knowledge_graph_automatic_progress_and_opt_out() -> Result<()> {
        use crate::conversation::message::Message;
        use rmcp::model::{CallToolRequestParams, CallToolResult};
        let dir = tempfile::tempdir()?;
        let m = SessionManager::new(dir.path().into());
        let a = chat(&m).await;
        let mut turn = vec![Message::user().with_text("Fix a typo").with_generated_id()];
        for index in 0..5 {
            let id = format!("call{index}");
            turn.push(
                Message::assistant().with_tool_request(
                    &id,
                    Ok(CallToolRequestParams::new("edit").with_arguments(
                        json!({"path":format!("src/{index}.rs"),"after":"PRIVATE_BODY"})
                            .as_object()
                            .unwrap()
                            .clone(),
                    )),
                ),
            );
            turn.push(Message::user().with_tool_response(
                &id,
                Ok(if index == 4 {
                    CallToolResult::error(vec![])
                } else {
                    CallToolResult::success(vec![])
                }),
            ));
            checkpoint(&m, &a, &turn).await?;
            if index < 4 {
                assert!(read(&m, &a, Page::default(), true).await?.is_none());
            }
        }
        checkpoint(&m, &a, &turn).await?;
        turn.push(Message::assistant().with_text("Verified the index.\npassword=PRIVATE_BODY"));
        finish(&m, &a, &turn).await?;
        finish(&m, &a, &turn).await?;
        let data = manage(&m, json!({"sessionId":a,"action":"list"})).await?;
        let nodes = data["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 4);
        assert_eq!(nodes[0]["kind"], "goal");
        assert_eq!(nodes[1]["kind"], "observation");
        assert_eq!(nodes[2]["kind"], "failure");
        assert_eq!(nodes[3]["kind"], "conclusion");
        assert!(!data.to_string().contains("PRIVATE_BODY"));
        for n in &nodes[1..] {
            assert_eq!(n["parents"], json!([]));
        }
        let id = &data["active"];
        let b = chat(&m).await;
        manage(&m, json!({"sessionId":b,"action":"attach","id":id})).await?;
        manage(&m, json!({"sessionId":a,"action":"detach"})).await?;
        assert!(!checkpoint(&m, &a, &turn).await?);
        assert!(append(
            &m,
            &a,
            entry(json!({"kind":"goal","title":"New","content":"Unwanted"}))
        )
        .await
        .is_err());
        manage(&m, json!({"sessionId":b,"action":"delete","id":id})).await?;
        assert!(!checkpoint(&m, &b, &turn).await?);
        manage(
            &m,
            json!({"sessionId":b,"action":"automation","enabled":true}),
        )
        .await?;
        turn[0] = Message::user()
            .with_text("Исследуй архив")
            .with_generated_id();
        checkpoint(&m, &b, &turn[..3]).await?;
        assert!(read(&m, &b, Page::default(), true).await?.is_some());
        Ok(())
    }

    #[tokio::test]
    async fn knowledge_graph_survives_restart_and_chat_deletion() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let m = SessionManager::new(dir.path().into());
        let a = chat(&m).await;
        let b = chat(&m).await;
        let root = append(
            &m,
            &a,
            entry(json!({"kind":"goal","content":"Проверить архив","title":"Архив"})),
        )
        .await?;
        let id = &root["graph_id"];
        assert!(read(&m, &b, Page::default(), false).await?.is_none());
        manage(&m, json!({"sessionId":b,"action":"attach","id":id})).await?;
        append(&m,&b,entry(json!({"kind":"fact","content":"index.txt","parents":[root["node_id"]],"graph_id":id}))).await?;
        m.delete_session(&a).await?;
        drop(m);
        let m = SessionManager::new(dir.path().into());
        let data = manage(&m, json!({"sessionId":b,"action":"list"})).await?;
        assert_eq!(data["graphs"][0]["sessions"], 1);
        assert_eq!(data["nodes"][1]["parents"][0], root["node_id"]);
        manage(&m, json!({"sessionId":b,"action":"detach"})).await?;
        assert!(read(&m, &b, Page::default(), false).await?.is_none());
        m.delete_session(&b).await?;
        let c = chat(&m).await;
        let data = manage(&m, json!({"sessionId":c,"action":"attach","id":id})).await?;
        assert_eq!(data["graphs"][0]["count"], 2);
        let data = manage(&m, json!({"sessionId":c,"action":"delete","id":id})).await?;
        assert_eq!(data["active"], Value::Null);
        assert_eq!(data["graphs"], json!([]));
        m.get_session(&c, false).await?;
        Ok(())
    }

    #[tokio::test]
    async fn knowledge_graph_isolation_and_paging() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let m = SessionManager::new(dir.path().into());
        let a = chat(&m).await;
        let first = append(
            &m,
            &a,
            entry(json!({"kind":"goal","content":"A","title":"A"})),
        )
        .await?;
        let data = manage(&m, json!({"action":"create","title":"B","sessionId":a})).await?;
        let id = &data["active"];
        for invalid in [
            json!({"graph_id":first["graph_id"],"content":"x","kind":"fact"}),
            json!({"graph_id":id,"content":"x","kind":"fact","parents":[first["node_id"]]}),
            json!({"graph_id":id,"content":" ","kind":"fact"}),
        ] {
            assert!(append(&m, &a, entry(invalid)).await.is_err());
        }
        for i in 0..10 {
            append(
                &m,
                &a,
                entry(json!({"graph_id":id,"content":i.to_string(),"kind":"plan"})),
            )
            .await?;
        }
        let page = read(&m, &a, Page::default(), false).await?.unwrap();
        assert_eq!(page["more"], true);
        let earlier = read(
            &m,
            &a,
            Page {
                before: page["nodes"][7]["id"].as_i64(),
                ..Default::default()
            },
            false,
        )
        .await?
        .unwrap();
        assert_eq!(earlier["nodes"][1]["content"], "0");
        assert_eq!(earlier["more"], false);
        Ok(())
    }

    #[tokio::test]
    async fn knowledge_graph_upgrade_and_concurrent_writers() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let m = SessionManager::new(dir.path().into());
        let a = chat(&m).await;
        let b = chat(&m).await;
        let db = m.storage().pool().await?;
        for sql in [
            "DROP TABLE graph_sessions",
            "DROP TABLE graph_nodes",
            "DROP TABLE knowledge_graphs",
            "UPDATE schema_version SET version=17",
        ] {
            sqlx::query(sql).execute(db).await?;
        }
        drop(m);
        let m = SessionManager::new(dir.path().into());
        let created = manage(
            &m,
            json!({"sessionId":a,"action":"create","title":"Shared"}),
        )
        .await?;
        let id = &created["active"];
        manage(&m, json!({"sessionId":b,"action":"attach","id":id})).await?;
        let (a_result, b_result) = tokio::join!(
            append(
                &m,
                &a,
                entry(json!({"graph_id":id,"kind":"fact","content":"A"}))
            ),
            append(
                &m,
                &b,
                entry(json!({"graph_id":id,"kind":"failure","content":"B"}))
            )
        );
        a_result?;
        b_result?;
        let all = manage(&m, json!({"sessionId":a,"action":"list"})).await?;
        assert_eq!(all["nodes"].as_array().unwrap().len(), 2);
        let delta = manage(
            &m,
            json!({"sessionId":a,"action":"view","id":id,"after":all["nodes"][0]["id"]}),
        )
        .await?;
        assert_eq!(delta["nodes"], json!([all["nodes"][1]]));
        Ok(())
    }
}
