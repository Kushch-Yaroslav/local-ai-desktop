// Local AI Desktop. One authenticated CPU worker per desktop backend, shared across graphs.
use super::{vectors, Result};
use anyhow::{ensure, Context};
use sqlx::SqlitePool;
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    process::{Child, Command},
    sync::Mutex,
};

const MODEL: &str = "Qwen3-Embedding-0.6B";
struct Worker {
    child: Child,
    port: u16,
    key: String,
}
static WORKER: Mutex<Option<Worker>> = Mutex::const_new(None);

pub(super) fn bundled(c: &vectors::Config) -> bool {
    !c.external
        && c.model == MODEL
        && c.port == 18947
        && c.revision == "Q8_0-v1"
        && std::env::var_os("LAD_GRAPH_SERVER").is_some()
}

async fn launch() -> Result<Worker> {
    let binary =
        PathBuf::from(std::env::var_os("LAD_GRAPH_SERVER").context("Missing embedding runtime")?);
    let model =
        PathBuf::from(std::env::var_os("LAD_GRAPH_MODEL").context("Missing embedding model")?);
    ensure!(
        binary.is_absolute() && binary.is_file() && model.is_absolute() && model.is_file(),
        "Missing bundled embedding runtime or weights"
    );
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))?
        .local_addr()?
        .port();
    let key = uuid::Uuid::new_v4().to_string();
    let mut cmd = Command::new(binary);
    crate::subprocess::configure_subprocess(&mut cmd);
    cmd.env_clear()
        .env("CUDA_VISIBLE_DEVICES", "")
        .env("GGML_VK_VISIBLE_DEVICES", "")
        .env("LLAMA_API_KEY", &key)
        .args(["--host", "127.0.0.1", "--port", &port.to_string(), "-m"])
        .arg(model)
        .args([
            "--alias",
            MODEL,
            "--embedding",
            "--pooling",
            "last",
            "--device",
            "none",
            "-ngl",
            "0",
            "--no-kv-offload",
            "--no-op-offload",
            "-t",
            "3",
            "-tb",
            "3",
            "-c",
            "8192",
            "-b",
            "2048",
            "-ub",
            "2048",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = cmd.spawn()?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(500))
        .build()?;
    let url = format!("http://127.0.0.1:{port}/v1/models");
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            ensure!(
                child.try_wait()?.is_none(),
                "Embedding server exited during startup"
            );
            if let Ok(response) = client.get(&url).bearer_auth(&key).send().await {
                if response.status().is_success() {
                    let info: serde_json::Value = response.json().await?;
                    ensure!(
                        info["data"][0]["id"] == MODEL && child.try_wait()?.is_none(),
                        "Unexpected embedding server"
                    );
                    return Ok::<_, anyhow::Error>(());
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await??;
    Ok(Worker { child, port, key })
}

async fn ensure_running(slot: &mut Option<Worker>) -> Result<()> {
    if let Some(worker) = slot {
        if worker.child.try_wait()?.is_none() {
            return Ok(());
        }
    }
    *slot = Some(launch().await?);
    Ok(())
}

pub(super) async fn endpoint() -> Result<(u16, String)> {
    let mut slot = WORKER.lock().await;
    // Only a committed setting may start the worker. An old in-flight request
    // must never restart a server after the last graph has disabled it.
    ensure!(slot.is_some(), "Embedding server is not enabled");
    ensure_running(&mut slot).await?;
    let worker = slot.as_ref().context("Embedding worker missing")?;
    Ok((worker.port, worker.key.clone()))
}

pub(crate) fn refresh(pool: &SqlitePool) {
    if std::env::var_os("LAD_GRAPH_SERVER").is_none() {
        return;
    }
    let pool = pool.clone();
    tokio::spawn(async move {
        if let Err(error) = reconcile(&pool).await {
            tracing::warn!("Could not update graph embedding service: {error}");
        }
    });
}

async fn reconcile(pool: &SqlitePool) -> Result<()> {
    let mut slot = WORKER.lock().await;
    let rows: Vec<(i64, i64, sqlx::types::Json<vectors::Config>)> = sqlx::query_as(
        "SELECT graph,generation,config FROM graph_memory WHERE json_extract(config,'$.enabled')=1",
    )
    .fetch_all(pool)
    .await?;
    let graphs: Vec<_> = rows.into_iter().filter(|(_, _, c)| bundled(c)).collect();
    if graphs.is_empty() {
        if let Some(mut worker) = slot.take() {
            worker.child.kill().await?;
        }
        return Ok(());
    }
    let result = ensure_running(&mut slot).await;
    drop(slot);
    for (id, generation, _) in graphs {
        sqlx::query("UPDATE graph_memory SET error=? WHERE graph=? AND generation=?")
            .bind(result.is_err().then_some("startup"))
            .bind(id)
            .bind(generation)
            .execute(pool)
            .await?;
        if result.is_ok() {
            vectors::wake(pool, id)
        }
    }
    result
}
