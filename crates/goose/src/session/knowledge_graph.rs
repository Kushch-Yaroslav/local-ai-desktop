// Local AI Desktop. Only session bindings depend on the lifetime of a chat.
mod automation;
use super::SessionManager;
use anyhow::{ensure, Context, Result};
pub(crate) use automation::{checkpoint, finish};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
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
    Automation { enabled: bool },
    Add { entry: Entry },
    View { id: i64, after: Option<i64> },
    Create { title: String },
    Attach { id: i64 },
    Detach,
    Delete { id: i64 },
}

#[derive(Serialize, sqlx::FromRow)]
struct Node {
    id: i64,
    kind: String,
    content: String,
    parents: sqlx::types::Json<Vec<i64>>,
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
    let mut tx = if matches!(action, Action::List | Action::View { .. }) {
        pool.begin().await?
    } else {
        pool.begin_with("BEGIN IMMEDIATE").await?
    };
    let mut view = None;
    let mut cursor = None;
    match action {
        Action::List | Action::Status => (),
        Action::Add { entry } => {
            ensure!(entry.graph_id.is_some(), "Attach a graph first");
            // Use the same transaction and validation as a model write.
            write_entry(&mut tx, &session, entry).await?;
        }
        Action::View { id, after } => {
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
        "SELECT g.id, g.title, count(n.id),
                (SELECT count(*) FROM graph_sessions s WHERE s.graph_id=g.id)
         FROM knowledge_graphs g LEFT JOIN graph_nodes n ON n.graph_id=g.id
         GROUP BY g.id ORDER BY max(n.id) DESC, g.id DESC",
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
    let nodes: Vec<Node> = sqlx::query_as(
        "SELECT id,kind,content,parents FROM graph_nodes WHERE graph_id=? AND id>? ORDER BY id",
    )
    .bind(selected)
    .bind(after.unwrap_or(0))
    .fetch_all(&mut *tx)
    .await?;
    let automatic = automation::enabled(&mut tx, &session).await?;
    tx.commit().await?;
    Ok(
        json!({"automatic":automatic,"active":active,"selected":selected,"graphs":graphs,"nodes":nodes,"after":after}),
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
}

#[derive(Deserialize, schemars::JsonSchema)]
pub(crate) struct Entry {
    kind: Kind,
    content: String,
    /// Existing node IDs this entry follows or depends on. Empty for a root.
    #[serde(default)]
    parents: Vec<i64>,
    /// Required for an attached graph. Use the ID from graph_read.
    graph_id: Option<i64>,
    /// Only for creating a new graph when none is attached.
    title: Option<String>,
}

pub(crate) async fn append(manager: &SessionManager, session: &str, entry: Entry) -> Result<Value> {
    let mut tx = manager
        .storage()
        .pool()
        .await?
        .begin_with("BEGIN IMMEDIATE")
        .await?;
    ensure!(
        automation::enabled(&mut tx, session).await?,
        "Automatic graph writing is off for this chat"
    );
    let result = write_entry(&mut tx, session, entry).await?;
    tx.commit().await?;
    Ok(result)
}

async fn write_entry(
    tx: &mut Transaction<'_, Sqlite>,
    session: &str,
    entry: Entry,
) -> Result<Value> {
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
    for parent in &parents {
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
    };
    let node =
        sqlx::query("INSERT INTO graph_nodes(graph_id,kind,content,parents) VALUES(?,?,?,?)")
            .bind(id)
            .bind(kind)
            .bind(content)
            .bind(sqlx::types::Json(parents))
            .execute(&mut **tx)
            .await?
            .last_insert_rowid();
    Ok(json!({"graph_id":id,"node_id":node}))
}

#[derive(Default, Deserialize, schemars::JsonSchema)]
pub(crate) struct Page {
    /// Return nodes older than this ID, newest first.
    before: Option<i64>,
}

pub(crate) async fn read(
    manager: &SessionManager,
    session: &str,
    page: Page,
    brief: bool,
) -> Result<Option<Value>> {
    let mut tx = manager.storage().pool().await?.begin().await?;
    let Some(id) = current(&mut tx, session).await? else {
        return Ok(None);
    };
    let title: String = sqlx::query_scalar("SELECT title FROM knowledge_graphs WHERE id=?")
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    let limit = if brief { 4 } else { 8 };
    let mut nodes: Vec<Node> = sqlx::query_as(
        "SELECT id, kind, substr(content,1,?) AS content, parents FROM graph_nodes
         WHERE graph_id=? AND id<? ORDER BY id DESC LIMIT ?",
    )
    .bind(if brief { 180 } else { 1500 })
    .bind(id)
    .bind(page.before.unwrap_or(i64::MAX))
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let more = nodes.len() > limit as usize;
    if more {
        nodes.pop();
    }
    let mut snapshot = json!({"graph_id":id,"title":title,"nodes":nodes,"more":more});
    if brief && more {
        let goal: Option<Node> = sqlx::query_as(
            "SELECT id,kind,substr(content,1,300) AS content,parents FROM graph_nodes
             WHERE graph_id=? AND kind='goal' ORDER BY id DESC LIMIT 1",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(goal) = goal.filter(|g| !nodes.iter().any(|n| n.id == g.id)) {
            snapshot["goal"] = json!(goal);
        }
    }
    Ok(Some(snapshot))
}

#[cfg(test)]
mod tests {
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
        assert_eq!(nodes[1]["kind"], "fact");
        assert_eq!(nodes[2]["kind"], "failure");
        assert_eq!(nodes[3]["kind"], "conclusion");
        assert!(!data.to_string().contains("PRIVATE_BODY"));
        for n in &nodes[1..] {
            assert_eq!(n["parents"][0], nodes[0]["id"]);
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
