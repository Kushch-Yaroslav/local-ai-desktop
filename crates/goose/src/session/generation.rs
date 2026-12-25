// Modified for Local AI Desktop: session inference settings.
// Local AI Desktop: request-scoped generation options for interactive inference.
use super::{Session, SessionManager};
use anyhow::{ensure, Result};
use goose_providers::{base::SamplingBackend, model::ModelConfig};
use serde::{Deserialize, Serialize};
use serde_json::{json, Number, Value};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Default)]
#[serde(deny_unknown_fields)]
pub(crate) struct Generation {
    pub preset: String,
    pub values: BTreeMap<String, Number>,
}

#[derive(Clone, Default)]
pub(crate) struct TurnInference {
    pub native: bool,
    pub sampling: Generation,
}

impl TurnInference {
    pub fn start(session: &Session) -> Result<Self> {
        Ok(Self {
            native: session.native_mode(),
            sampling: Generation::read(session)?,
        })
    }

    pub fn resume(
        session: &Session,
        conversation: &crate::conversation::Conversation,
    ) -> Result<Self> {
        let saved = goose_agent::operation::messages_since_kickoff(conversation)?
            .first()
            .and_then(|m| m.metadata.operation_note("llm", "generation"));
        let Some(value) = saved else {
            return Self::start(session);
        };
        let sampling: Generation = serde_json::from_value(value.clone())?;
        sampling.validate(SamplingBackend::LlamaServer)?;
        Ok(Self {
            native: session.native_mode(),
            sampling,
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Request {
    pub session_id: String,
    pub apply: Option<Generation>,
}

impl Generation {
    pub fn read(session: &Session) -> Result<Self> {
        let Some(data) = session
            .extension_data
            .get_extension_state("generation", "v1")
        else {
            return Ok(Self {
                preset: "default".into(),
                ..Default::default()
            });
        };
        let settings: Self = serde_json::from_value(data.clone())?;
        settings.validate(SamplingBackend::LlamaServer)?;
        Ok(settings)
    }

    fn validate(&self, backend: SamplingBackend) -> Result<()> {
        ensure!(
            !self.preset.trim().is_empty()
                && self.preset.len() <= 256
                && !self.preset.chars().any(char::is_control),
            "Invalid preset"
        );
        ensure!(
            self.preset != "default" || self.values.is_empty(),
            "Default cannot contain overrides"
        );
        for (key, value) in &self.values {
            let (min, max, integer) = range(backend, key)
                .ok_or_else(|| anyhow::anyhow!("Unsupported parameter: {key}"))?;
            ensure!(
                value.as_f64().is_some_and(|v| (min..=max).contains(&v))
                    && (!integer || value.is_i64()),
                "Invalid {key}"
            );
        }
        Ok(())
    }

    pub fn configure(
        &self,
        model: &ModelConfig,
        backend: SamplingBackend,
        remaining: usize,
    ) -> ModelConfig {
        let mut config = model.clone();
        let mut params = std::collections::HashMap::new();
        for (key, value) in &self.values {
            let Some((min, max, _)) = range(backend, key) else {
                tracing::warn!(
                    ?backend,
                    key,
                    "Unsupported generation parameter after provider change"
                );
                continue;
            };
            let number = value.as_f64().unwrap_or_default();
            if !(min..=max).contains(&number) {
                tracing::warn!(?backend, key, "Parameter outside new provider range");
                continue;
            }
            match key.as_str() {
                "max_tokens" => {
                    let requested = number as i32;
                    config.max_tokens = Some(
                        requested
                            .min(remaining.clamp(1, i32::MAX as usize) as i32)
                            .min(model.max_tokens.filter(|v| *v > 0).unwrap_or(i32::MAX)),
                    );
                }
                "temperature" => {
                    config.temperature = Some(number as f32);
                    if let Some(p) = config.request_params.as_mut() {
                        p.remove("temperature");
                    }
                }
                _ => {
                    params.insert(key.clone(), Value::Number(value.clone()));
                }
            }
        }
        if !self.values.is_empty() {
            tracing::debug!(?backend,preset=%self.preset,temperature=?config.temperature,max_tokens=?config.max_tokens,?params,"Generation request");
        }
        if params.is_empty() {
            config
        } else {
            config.with_merged_request_params(params)
        }
    }
}

fn range(backend: SamplingBackend, key: &str) -> Option<(f64, f64, bool)> {
    use SamplingBackend::*;
    let llama = matches!(backend, LlamaServer | Strata | Embedded);
    let standard = matches!(backend, Chat | Ollama | Gemini | GeminiFixed);
    Some(match key {
        "max_tokens" if backend != Unsupported => (1., 1048576., true),
        "temperature" if backend == Anthropic => (0., 1., false),
        "temperature" if !matches!(backend, Unsupported | OutputOnly | GeminiFixed) => {
            (0., 2., false)
        }
        "top_p" if llama || standard => (0., 1., false),
        "top_k" if llama || matches!(backend, Gemini | GeminiFixed) => {
            (1., if backend == Strata { 64. } else { 1024. }, true)
        }
        "min_p" if llama => (0., 1., false),
        "repeat_penalty" if llama => (0.01, 2., false),
        "repeat_last_n" if llama => (if backend == Strata { 1. } else { -1. }, 1048576., true),
        "frequency_penalty" | "presence_penalty" if llama || standard => (-2., 2., false),
        "dry_multiplier" if backend == LlamaServer => (0., 10., false),
        "dry_base" if backend == LlamaServer => (1., 10., false),
        "dry_allowed_length" if backend == LlamaServer => (0., 4096., true),
        "dry_penalty_last_n" if backend == LlamaServer => (-1., 1048576., true),
        "seed" if llama || standard => (if backend == Strata { 1. } else { 0. }, 2147483647., true),
        _ => return None,
    })
}

pub(crate) async fn manage(
    manager: &SessionManager,
    req: Request,
    backend: SamplingBackend,
) -> Result<Value> {
    let session = manager.get_session(&req.session_id, false).await?;
    let applied = if let Some(next) = req.apply {
        next.validate(backend)?;
        manager
            .set_extension_value(
                &session.id,
                "generation",
                "v1",
                serde_json::to_value(&next)?,
            )
            .await?;
        next
    } else {
        Generation::read(&session)?
    };
    let keys = [
        "temperature",
        "top_k",
        "top_p",
        "min_p",
        "repeat_penalty",
        "repeat_last_n",
        "frequency_penalty",
        "presence_penalty",
        "dry_multiplier",
        "dry_base",
        "dry_allowed_length",
        "dry_penalty_last_n",
        "seed",
        "max_tokens",
    ];
    let ranges: BTreeMap<_, _> = keys
        .iter()
        .filter_map(|key| range(backend, key).map(|r| (*key, r)))
        .collect();
    Ok(json!({"applied":applied,"ranges":ranges,"native":session.native_mode()}))
}

#[cfg(test)]
mod generation_settings {
    use super::*;
    use crate::{agents::PromptManager, config::GooseMode, session::SessionType};
    use SamplingBackend::*;

    #[test]
    fn native_prompt_keeps_only_explicit_instructions_in_every_mode() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut session = Session {
            working_dir: dir.path().into(),
            session_type: SessionType::User,
            ..Default::default()
        };
        assert!(!session.native_mode());
        session
            .extension_data
            .set_extension_state("native_mode", "v1", json!(true));
        for mode in [
            GooseMode::Auto,
            GooseMode::Approve,
            GooseMode::SmartApprove,
            GooseMode::Chat,
        ] {
            let parts = vec![
                ("extensions".into(), "Goose".into()),
                ("skills".into(), "environment".into()),
            ];
            assert_eq!(
                PromptManager::new().build_system_prompt(&session, parts, mode)?,
                ""
            );
        }
        session.system_prompt_override = Some("custom".into());
        assert_eq!(
            PromptManager::new().build_system_prompt(
                &session,
                vec![("recipe".into(), "instruction".into())],
                GooseMode::Chat
            )?,
            "custom\n\ninstruction"
        );
        Ok(())
    }

    #[tokio::test]
    async fn session_defaults_survive_reopening() -> Result<()> {
        // Run environment overrides in an isolated process, even under a parallel test runner.
        if std::env::var_os("LAD_TEST_NATIVE_CHILD").is_none() {
            let status = std::process::Command::new(std::env::current_exe()?)
                .arg("generation_settings::session_defaults_survive_reopening")
                .env("LAD_TEST_NATIVE_CHILD", "1")
                .status()?;
            ensure!(status.success());
            return Ok(());
        }
        let dir = tempfile::tempdir()?;
        let sm = SessionManager::new(dir.path().into());
        let mut ids = vec![];
        for native in [false, true, false] {
            let _guard = env_lock::lock_env([(
                "GOOSE_NATIVE_MODEL_MODE",
                Some(if native { "true" } else { "false" }),
            )]);
            let s = sm
                .create_session(
                    dir.path().into(),
                    "test".into(),
                    SessionType::User,
                    GooseMode::Chat,
                )
                .await?;
            assert_eq!(s.native_mode(), native);
            assert_eq!(Generation::read(&s)?.preset, "default");
            ids.push(s.id);
        }
        let config: Generation = serde_json::from_value(
            json!({"preset":"user:test","values":{"temperature":0.3,"top_k":20,"max_tokens":100}}),
        )?;
        manage(
            &sm,
            Request {
                session_id: ids[1].clone(),
                apply: Some(config.clone()),
            },
            LlamaServer,
        )
        .await?;
        let _ordinary = env_lock::lock_env([("GOOSE_NATIVE_MODEL_MODE", Some("false"))]);
        let fork = sm.copy_session(&ids[1], "fork".into()).await?;
        assert_eq!(Generation::read(&fork)?.preset, "default");
        assert!(!fork.native_mode());
        drop(sm);
        let sm = SessionManager::new(dir.path().into());
        for (i, id) in ids.iter().enumerate() {
            let s = sm.get_session(id, false).await?;
            assert_eq!(s.native_mode(), i == 1);
            assert_eq!(Generation::read(&s)? == config, i == 1);
        }
        Ok(())
    }

    #[test]
    fn validates_wire_parameters_and_caps_only_output() -> Result<()> {
        let model = ModelConfig::new("test");
        let default = Generation::read(&Session::default())?.configure(&model, LlamaServer, 500);
        assert_eq!(default.temperature, None);
        assert_eq!(default.request_params, None);
        let mut config: Generation = serde_json::from_value(
            json!({"preset":"creative","values":{"top_k":80,"max_tokens":200,"dry_multiplier":0.8}}),
        )?;
        config.validate(LlamaServer)?;
        assert!(config.validate(Strata).is_err());
        assert!(config.validate(Unsupported).is_err());
        let applied = config.configure(&model, LlamaServer, 42);
        assert_eq!(applied.max_tokens, Some(42));
        assert_eq!(applied.context_limit, model.context_limit);
        assert_eq!(applied.request_param::<i32>("top_k"), Some(80));
        assert!(model.request_params.is_none());
        for (key, num) in [
            ("temperature", 3.),
            ("top_k", 1.2),
            ("messages", 1.),
            ("seed", -1.),
        ] {
            config.values = BTreeMap::from([(key.into(), Number::from_f64(num).unwrap())]);
            assert!(config.validate(LlamaServer).is_err());
        }
        Ok(())
    }
}
