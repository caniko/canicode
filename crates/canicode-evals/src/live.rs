#![forbid(unsafe_code)]

//! Opt-in live model transport adapters for `canicode-evals run`.
//!
//! Never invoked during `check --offline` or unit tests; all network
//! calls require explicit live invocation by the operator.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LiveChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveUsage {
    pub input: u64,
    pub output: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LiveToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

#[derive(Clone, Debug)]
pub struct LiveCompletion {
    pub text: String,
    pub tool_calls: Vec<LiveToolCall>,
    pub finish_reason: Option<String>,
    pub provider: String,
    pub model: String,
    pub usage: LiveUsage,
    pub cost: Option<f64>,
}

#[derive(Deserialize)]
struct ChatCompletionResponse {
    choices: Vec<ChatChoice>,
    usage: Option<RawUsage>,
}

#[derive(Deserialize)]
struct ChatChoice {
    message: ChatChoiceMessage,
    finish_reason: Option<String>,
}

#[derive(Deserialize)]
struct ChatChoiceMessage {
    content: Option<String>,
    #[serde(default)]
    tool_calls: Vec<RawToolCall>,
}

#[derive(Deserialize)]
struct RawToolCall {
    id: String,
    function: RawToolFunction,
}

#[derive(Deserialize)]
struct RawToolFunction {
    name: String,
    arguments: String,
}

#[derive(Deserialize)]
struct RawUsage {
    #[serde(default)]
    prompt_tokens: u64,
    #[serde(default)]
    completion_tokens: u64,
    prompt_tokens_details: Option<RawPromptDetails>,
    cost: Option<f64>,
}

#[derive(Deserialize)]
struct RawPromptDetails {
    #[serde(default)]
    cached_tokens: u64,
}

pub(crate) fn default_chat_provider() -> String {
    std::env::var("PLAN_EVAL_PROVIDER")
        .or_else(|_| std::env::var("CANICODE_EVAL_PROVIDER"))
        .unwrap_or_else(|_| "openai".to_owned())
}

/// Resolves an OpenAI-compatible chat completions endpoint and bearer token from env.
///
/// Honors explicit `provider_override`, `PLAN_EVAL_PROVIDER`, `CANICODE_EVAL_PROVIDER`,
/// `CANICODE_EVAL_BASE_URL`, `OPENCODE_API_URL`, and provider-specific API keys.
/// Never silently falls back from `opencode` to OpenAI.
pub fn resolve_chat_endpoint(provider_override: Option<&str>) -> Result<(String, String, String)> {
    let provider = provider_override.map_or_else(default_chat_provider, str::to_owned);

    match provider.as_str() {
        "openai" | "codex" => {
            if let Ok(base) = std::env::var("CANICODE_EVAL_BASE_URL") {
                let key = std::env::var("CANICODE_EVAL_API_KEY")
                    .or_else(|_| std::env::var("OPENAI_API_KEY"))
                    .context("Set CANICODE_EVAL_API_KEY or OPENAI_API_KEY for live evaluation.")?;
                return Ok((
                    provider,
                    format!("{}/chat/completions", base.trim_end_matches('/')),
                    key,
                ));
            }
            let key = std::env::var("OPENAI_API_KEY")
                .context("Set OPENAI_API_KEY for live openai/codex evaluation.")?;
            Ok((
                provider,
                "https://api.openai.com/v1/chat/completions".to_owned(),
                key,
            ))
        }
        "openrouter" => {
            let key = std::env::var("OPENROUTER_API_KEY")
                .context("Set OPENROUTER_API_KEY for live openrouter evaluation.")?;
            Ok((
                "openrouter".to_owned(),
                "https://openrouter.ai/api/v1/chat/completions".to_owned(),
                key,
            ))
        }
        "opencode" => {
            let base = std::env::var("OPENCODE_API_URL")
                .or_else(|_| std::env::var("CANICODE_EVAL_BASE_URL"))
                .context(
                    "Set OPENCODE_API_URL (or CANICODE_EVAL_BASE_URL) for --provider opencode; refusing to fall back to OpenAI.",
                )?;
            let key = std::env::var("OPENCODE_API_KEY")
                .or_else(|_| std::env::var("CANICODE_EVAL_API_KEY"))
                .unwrap_or_else(|_| "opencode-local".to_owned());
            Ok((
                "opencode".to_owned(),
                format!("{}/chat/completions", base.trim_end_matches('/')),
                key,
            ))
        }
        "proxy" | "vibeproxy" => {
            let base = std::env::var("CANICODE_EVAL_BASE_URL")
                .unwrap_or_else(|_| "http://127.0.0.1:8317/v1".to_owned());
            let key = std::env::var("CANICODE_EVAL_API_KEY")
                .or_else(|_| std::env::var("OPENAI_API_KEY"))
                .context("Set CANICODE_EVAL_API_KEY or OPENAI_API_KEY for live proxy evaluation.")?;
            Ok((
                provider,
                format!("{}/chat/completions", base.trim_end_matches('/')),
                key,
            ))
        }
        other => bail!(
            "Unsupported live provider '{other}'. Expected 'openai', 'codex', 'openrouter', 'opencode', or 'proxy'."
        ),
    }
}

/// Executes one opt-in live chat completion call with optional OpenAI tool definitions
/// and reasoning effort.
pub async fn complete_chat_raw(
    provider_override: Option<&str>,
    model: &str,
    messages: &[Value],
    tools: Option<&[Value]>,
    reasoning_effort: Option<&str>,
) -> Result<LiveCompletion> {
    if model.trim().is_empty() {
        bail!("--model must be non-empty for live evaluation.");
    }
    let (provider, url, api_key) = resolve_chat_endpoint(provider_override)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .context("failed to build HTTP client")?;

    let mut payload = json!({
        "model": model,
        "messages": messages,
    });
    if let Some(obj) = payload.as_object_mut() {
        if let Some(t) = tools
            && !t.is_empty()
        {
            obj.insert("tools".to_owned(), Value::Array(t.to_vec()));
            obj.insert("tool_choice".to_owned(), Value::String("auto".to_owned()));
        }
        if let Some(effort) = reasoning_effort
            && !effort.trim().is_empty()
        {
            obj.insert(
                "reasoning_effort".to_owned(),
                Value::String(effort.to_owned()),
            );
        }
    }

    let resp = client
        .post(&url)
        .bearer_auth(&api_key)
        .json(&payload)
        .send()
        .await
        .with_context(|| format!("{provider} request failed"))?;

    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(ChatHttpError {
            provider,
            status,
            body: body.chars().take(300).collect(),
        }
        .into());
    }
    let body: ChatCompletionResponse = resp
        .json()
        .await
        .with_context(|| format!("{provider} returned unreadable JSON"))?;
    let choice = body
        .choices
        .into_iter()
        .next()
        .context("live model returned empty choices")?;
    let tool_calls: Vec<LiveToolCall> = choice
        .message
        .tool_calls
        .into_iter()
        .map(|tc| {
            let arguments = serde_json::from_str::<Value>(&tc.function.arguments)
                .unwrap_or(Value::String(tc.function.arguments));
            LiveToolCall {
                id: tc.id,
                name: tc.function.name,
                arguments,
            }
        })
        .collect();
    let text = choice.message.content.unwrap_or_default();
    if text.is_empty()
        && tool_calls.is_empty()
        && !(tools.is_some() && choice.finish_reason.as_deref() == Some("stop"))
    {
        bail!("live model returned neither text content nor tool calls");
    }
    let usage = match body.usage {
        Some(u) => LiveUsage {
            input: u.prompt_tokens,
            output: u.completion_tokens,
            cache_write: 0,
            cache_read: u.prompt_tokens_details.map_or(0, |d| d.cached_tokens),
            cost: u.cost,
        },
        None => LiveUsage::default(),
    };
    let cost = usage.cost;
    Ok(LiveCompletion {
        text,
        tool_calls,
        finish_reason: choice.finish_reason,
        provider,
        model: model.to_owned(),
        usage,
        cost,
    })
}

/// Convenience wrapper for text-only chat completion calls.
pub async fn complete_chat(
    provider_override: Option<&str>,
    model: &str,
    messages: &[LiveChatMessage],
) -> Result<LiveCompletion> {
    complete_chat_with_reasoning(provider_override, model, messages, None).await
}

/// Convenience wrapper for text-only chat completion calls with optional `reasoning_effort`.
pub async fn complete_chat_with_reasoning(
    provider_override: Option<&str>,
    model: &str,
    messages: &[LiveChatMessage],
    reasoning_effort: Option<&str>,
) -> Result<LiveCompletion> {
    let raw_msgs: Vec<Value> = messages
        .iter()
        .map(|m| json!({ "role": m.role, "content": m.content }))
        .collect();
    complete_chat_raw(provider_override, model, &raw_msgs, None, reasoning_effort).await
}

#[derive(Debug, thiserror::Error)]
#[error("{provider} returned HTTP {status}: {body}")]
pub(crate) struct ChatHttpError {
    provider: String,
    pub status: reqwest::StatusCode,
    body: String,
}
