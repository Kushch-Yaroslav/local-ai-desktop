// Local AI Desktop. Derive bounded checkpoints from completed work, without a second inference.
use super::{current, write_entry, Entry, Kind, SessionManager};
use crate::conversation::message::Message;
use anyhow::Result;
use once_cell::sync::Lazy;
use regex::Regex;
use rmcp::model::Role;
use sqlx::SqliteConnection;
use std::collections::HashMap;

pub(super) async fn enabled(db: &mut SqliteConnection, session: &str) -> Result<bool> {
    Ok(
        sqlx::query_scalar("SELECT enabled FROM graph_automation WHERE session_id=?")
            .bind(session)
            .fetch_optional(db)
            .await?
            .unwrap_or(true),
    )
}

pub(super) async fn set_enabled(
    db: &mut SqliteConnection,
    session: &str,
    value: bool,
) -> Result<()> {
    sqlx::query("INSERT INTO graph_automation(session_id,enabled) VALUES (?,?)
        ON CONFLICT(session_id) DO UPDATE SET enabled=excluded.enabled,turn_id=NULL,anchor=NULL,processed=0")
        .bind(session).bind(value).execute(db).await?;
    Ok(())
}

// Only extract short public prose. Never store command lines, tool output or reasoning.
pub(super) fn sensitive(text: &str) -> bool {
    static SENSITIVE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(
        r"(?i)password|passwd|парол|секрет|токен|ключ доступа|api[ _-]?key|authorization|bearer |token[ :=]|private key|secret|://[^ ]+@|[a-z0-9_+/=-]{32,}"
    ).unwrap()
    });
    SENSITIVE.is_match(text)
}
fn excerpt(text: &str, limit: usize) -> String {
    let mut lines = Vec::new();
    let mut code = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with("```") || line.starts_with("~~~") {
            code = !code;
            continue;
        }
        if code || line.is_empty() || line.starts_with('<') || sensitive(line) {
            continue;
        }
        lines.push(line);
        if lines.len() == 3 || line.len() >= limit {
            break;
        }
    }
    let text = lines.join("\n");
    let mut shortened: String = text.chars().take(limit).collect();
    if shortened.len() < text.len() {
        shortened.push('…');
    }
    shortened
}

struct Step {
    failed: bool,
    label: Option<String>,
}

// Keep the operation and a plain file reference, never a search expression or shell pipeline.
fn inspected_file(program: &str, args: &str) -> Option<String> {
    if !matches!(
        program,
        "cat" | "head" | "tail" | "sed" | "rg" | "grep" | "wc" | "file" | "stat"
    ) {
        return None;
    }
    let path = args.split_whitespace().last()?.trim_matches(['\'', '"']);
    let (_, ext) = path.rsplit_once('.')?;
    if path.starts_with('-')
        || path.contains("..")
        || path.len() > 160
        || !path
            .chars()
            .all(|c| c.is_alphanumeric() || "_./-".contains(c))
        || !(1..=8).contains(&ext.len())
        || !ext.chars().all(|c| c.is_ascii_alphanumeric())
        || matches!(ext, "env" | "key" | "pem" | "pfx")
        || excerpt(path, 160).is_empty()
    {
        return None;
    }
    Some(format!("{program} · {path}"))
}

fn completed_steps(turn: &[Message]) -> Vec<Step> {
    let mut pending = HashMap::new();
    let mut steps = Vec::new();
    for block in turn.iter().flat_map(|m| &m.content) {
        if let Some(req) = block.as_tool_request() {
            if let Ok(call) = &req.tool_call {
                if !matches!(
                    call.name.as_ref(),
                    "graph_add" | "graph_read" | "todo_write" | "update_plan"
                ) {
                    pending.insert(&req.id, call);
                }
            }
        }
        let Some(response) = block.as_tool_response() else {
            continue;
        };
        let Some(call) = pending.remove(&response.id) else {
            continue;
        };
        let result = response.tool_result.as_ref().ok();
        let failed = result.is_none_or(|r| {
            r.is_error.unwrap_or(false)
                || r.structured_content
                    .as_ref()
                    .and_then(|v| v["exit_code"].as_i64())
                    .is_some_and(|code| code != 0)
        });
        let args = call.arguments.as_ref();
        let name = call.name.rsplit("__").next().unwrap_or_default();
        let label = if name == "shell" {
            let command = args
                .and_then(|a| a.get("command"))
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let mut parts = command.split_whitespace();
            let program = parts.next().unwrap_or_default();
            let task = inspected_file(program, command).or_else(|| match (program, parts.next()) {
                (
                    "cargo" | "npm" | "pnpm" | "go" | "yarn",
                    Some(sub @ ("test" | "check" | "build" | "lint" | "clippy")),
                ) => Some(format!("{program} {sub}")),
                ("pytest" | "vitest" | "mypy" | "ruff" | "tsc" | "eslint", _) => {
                    Some(program.into())
                }
                (
                    "rg" | "grep" | "find" | "cat" | "ls" | "git" | "python" | "python3" | "node"
                    | "make",
                    _,
                ) if failed => Some(program.into()),
                _ => None,
            });
            let code = result
                .and_then(|r| r.structured_content.as_ref())
                .and_then(|v| v["exit_code"].as_i64());
            task.map(|name| match code {
                Some(code) => format!("{name} · exit {code}"),
                None => name,
            })
        } else {
            args.and_then(|a| a.get("path").or_else(|| a.get("file_path")))
                .and_then(|v| v.as_str())
                .filter(|path| !path.contains(['\n', '\r', '?']) && !path.contains("://"))
                .map(|path| excerpt(path, 160))
                .filter(|path| !path.is_empty())
                .map(|path| format!("{name} · {path}"))
        };
        steps.push(Step { failed, label });
    }
    steps
}

fn research_request(text: &str) -> bool {
    let lower = text.to_lowercase();
    [
        "исследуй",
        "проанализируй",
        "восстанови",
        "разберись",
        "сравни",
        "выясни",
        "расследуй",
        "investigate",
        "analyze",
        "research",
        "restore",
        "compare",
        "root cause",
    ]
    .iter()
    .any(|word| lower.contains(word))
}

async fn note(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    session: &str,
    graph: i64,
    anchor: i64,
    kind: Kind,
    content: String,
) -> Result<()> {
    if content.is_empty() {
        return Ok(());
    }
    let source = if matches!(kind, Kind::Failure | Kind::Observation | Kind::Result) {
        "tool"
    } else {
        "assistant"
    };
    let parents = if matches!(kind, Kind::Intention) {
        vec![anchor]
    } else {
        let branch = super::retrieval::branch(tx, graph, &content).await?;
        let active:Option<i64>=sqlx::query_scalar("SELECT n.id FROM graph_nodes n JOIN graph_origin o ON o.node=n.id WHERE n.graph_id=? AND n.id>? AND n.kind IN ('plan','intention') AND o.session=? ORDER BY n.id DESC LIMIT 1")
        .bind(graph).bind(anchor).bind(session).fetch_optional(&mut **tx).await?;
        let own_branch: bool = sqlx::query_scalar("SELECT kind='plan' FROM graph_nodes WHERE id=?")
            .bind(anchor)
            .fetch_one(&mut **tx)
            .await?;
        branch
            .or(active)
            .or(own_branch.then_some(anchor))
            .into_iter()
            .collect()
    };
    write_entry(
        tx,
        session,
        Entry {
            kind,
            content,
            parents,
            links: vec![],
            graph_id: Some(graph),
            title: None,
        },
        source,
    )
    .await?;
    Ok(())
}

pub(crate) async fn checkpoint(
    manager: &SessionManager,
    session: &str,
    turn: &[Message],
) -> Result<bool> {
    let pool = manager.storage().pool().await?;
    if !enabled(&mut *pool.acquire().await?, session).await? {
        return Ok(false);
    }
    let Some(first) = turn
        .first()
        .filter(|m| m.is_user_visible() && !m.is_compaction_summary())
    else {
        return Ok(true);
    };
    let Some(key) = first.id.as_deref() else {
        return Ok(true);
    };
    let steps = completed_steps(turn);
    if steps.is_empty() {
        return Ok(true);
    }
    let goal = excerpt(&first.user_visible_content().as_concat_text(), 360);
    let active = current(&mut *pool.acquire().await?, session).await?;
    if active.is_none()
        && steps.len() < 5
        && !research_request(&goal)
        && steps.iter().filter(|s| s.failed).count() < 2
    {
        return Ok(true);
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if !enabled(&mut tx, session).await? {
        return Ok(false);
    }
    if current(&mut tx, session).await? != active {
        return Ok(true);
    }
    let state: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT n.graph_id,n.id,a.processed FROM graph_automation a JOIN graph_nodes n ON n.id=a.anchor
         WHERE a.session_id=? AND a.turn_id=? AND n.graph_id=?")
        .bind(session)
        .bind(key)
        .bind(active)
        .fetch_optional(&mut *tx)
        .await?;
    let (graph, anchor, processed) = match state {
        Some(state) => state,
        None => {
            let existing: Option<i64> = sqlx::query_scalar("SELECT id FROM graph_nodes WHERE graph_id=? AND kind='goal' ORDER BY id DESC LIMIT 1")
                .bind(active).fetch_optional(&mut *tx).await?;
            if let (Some(id), Some(anchor)) = (active, existing) {
                let branch = if goal.is_empty() {
                    None
                } else {
                    super::retrieval::branch(&mut tx, id, &goal).await?
                };
                let task = if let Some(branch) = branch {
                    branch
                } else if goal.chars().count() >= 20
                    && (research_request(&goal) || steps.len() >= 5)
                {
                    let same: bool =
                        sqlx::query_scalar("SELECT content=? FROM graph_nodes WHERE id=?")
                            .bind(&goal)
                            .bind(anchor)
                            .fetch_one(&mut *tx)
                            .await?;
                    if same {
                        anchor
                    } else {
                        write_entry(
                            &mut tx,
                            session,
                            Entry {
                                kind: Kind::Plan,
                                content: goal,
                                parents: vec![anchor],
                                links: vec![],
                                graph_id: Some(id),
                                title: None,
                            },
                            "request",
                        )
                        .await?["node_id"]
                            .as_i64()
                            .unwrap()
                    }
                } else {
                    anchor
                };
                (id, task, 0)
            } else {
                if goal.is_empty() {
                    return Ok(true);
                }
                let title = goal
                    .lines()
                    .next()
                    .unwrap_or_default()
                    .chars()
                    .take(90)
                    .collect();
                let root = write_entry(
                    &mut tx,
                    session,
                    Entry {
                        kind: Kind::Goal,
                        links: vec![],
                        content: goal,
                        parents: vec![],
                        graph_id: active,
                        title: Some(title),
                    },
                    "request",
                )
                .await?;
                (
                    root["graph_id"].as_i64().unwrap(),
                    root["node_id"].as_i64().unwrap(),
                    0,
                )
            }
        }
    };
    let fresh = steps.get(processed as usize..).unwrap_or_default();
    if fresh.is_empty() {
        return Ok(true);
    }
    // Public progress comments carry the model's rationale when only shell calls are available.
    // Limit these to one per group of five completed actions.
    if processed == 0 || steps.len() / 5 > processed as usize / 5 {
        let progress = turn
            .iter()
            .rev()
            .find(|m| m.role == Role::Assistant && m.is_user_visible() && m.is_tool_call())
            .map(|m| excerpt(&m.user_visible_content().as_concat_text(), 300))
            .filter(|text| text.chars().count() >= 20);
        if let Some(text) = progress {
            note(&mut tx, session, graph, anchor, Kind::Intention, text).await?;
        }
    }
    for failed in [false, true] {
        let mut labels = Vec::new();
        for label in fresh
            .iter()
            .filter(|s| s.failed == failed)
            .filter_map(|s| s.label.as_deref())
        {
            if !labels.contains(&label) {
                labels.push(label);
            }
            if labels.len() == 5 {
                break;
            }
        }
        note(
            &mut tx,
            session,
            graph,
            anchor,
            if failed {
                Kind::Failure
            } else {
                Kind::Observation
            },
            labels.join("\n"),
        )
        .await?;
    }
    sqlx::query("INSERT INTO graph_automation(session_id,turn_id,anchor,processed) VALUES (?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET turn_id=excluded.turn_id,anchor=excluded.anchor,processed=excluded.processed")
        .bind(session).bind(key).bind(anchor).bind(steps.len() as i64).execute(&mut *tx).await?;
    tx.commit().await?;
    super::vectors::wake(pool, graph);
    Ok(true)
}

pub(crate) async fn finish(
    manager: &SessionManager,
    session: &str,
    turn: &[Message],
) -> Result<()> {
    let Some(key) = turn.first().and_then(|m| m.id.as_deref()) else {
        return Ok(());
    };
    let Some(last) = turn.iter().rev().find(|m| m.is_user_visible()) else {
        return Ok(());
    };
    if last.role != Role::Assistant || last.is_tool_call() || last.error_kind().is_some() {
        return Ok(());
    }
    let text = excerpt(&last.user_visible_content().as_concat_text(), 600);
    if text.is_empty() {
        return Ok(());
    }
    let mut tx = manager
        .storage()
        .pool()
        .await?
        .begin_with("BEGIN IMMEDIATE")
        .await?;
    let anchor: Option<(i64, i64)> = sqlx::query_as(
        "SELECT s.graph_id,n.id FROM graph_automation a JOIN graph_sessions s ON s.session_id=a.session_id
         JOIN graph_nodes n ON n.id=a.anchor AND n.graph_id=s.graph_id
         WHERE a.session_id=? AND a.turn_id=? AND a.enabled=1")
        .bind(session).bind(key).fetch_optional(&mut *tx).await?;
    if let Some((graph, anchor)) = anchor {
        note(&mut tx, session, graph, anchor, Kind::Conclusion, text).await?;
    }
    tx.commit().await?;
    if let Some((graph, _)) = anchor {
        super::vectors::wake(manager.storage().pool().await?, graph);
    }
    Ok(())
}
