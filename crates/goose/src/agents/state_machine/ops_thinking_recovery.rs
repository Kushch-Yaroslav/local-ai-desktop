//! Continues a turn when the provider returned reasoning but no answer.
// Modified for Local AI Desktop: use a bounded, persisted recovery marker in the existing Goose state machine.

use anyhow::Result;
use async_trait::async_trait;
use rmcp::model::Role;
use tracing::warn;

use crate::agents::state_machine::{
    applied, ends_turn, messages_since_kickoff, not_applicable, Emitter, GooseEffect, Operation,
    OperationResult,
};
use crate::conversation::message::{Message, MessageContent};
use crate::conversation::Conversation;
use crate::session::Session;

pub(crate) const THINKING_ONLY_CONTINUATION_MESSAGE: &str =
    "You did some thinking but did not produce an answer. Please continue.";
pub(crate) const THINKING_ONLY_TURN_MESSAGE: &str =
    "The model finished thinking but did not produce an answer. Please resend your message to continue.";
const RESPONSE_RECOVERY_OPERATION: &str = "response_recovery";
const RESPONSE_RECOVERY_RETRIED: &str = "retried";
const MAX_THINKING_RECOVERY_ATTEMPTS: usize = 3;

fn is_answer_content(content: &MessageContent) -> bool {
    match content {
        MessageContent::Thinking(_) | MessageContent::RedactedThinking(_) => false,
        MessageContent::Text(text) => !text.text.trim().is_empty(),
        MessageContent::Image(image) => !image.data.is_empty(),
        MessageContent::SystemNotification(notification) => !notification.msg.is_empty(),
        _ => true,
    }
}

fn is_thinking_content(content: &MessageContent) -> bool {
    match content {
        MessageContent::Thinking(thinking) => {
            !thinking.thinking.is_empty() || !thinking.signature.is_empty()
        }
        MessageContent::RedactedThinking(thinking) => !thinking.data.is_empty(),
        _ => false,
    }
}

fn is_thinking_only_turn(messages: &[Message]) -> bool {
    let mut produced_thinking = false;
    for content in messages
        .iter()
        .rev()
        .take_while(|message| message.role == Role::Assistant)
        .flat_map(|message| message.content.iter())
    {
        if is_answer_content(content) {
            return false;
        }
        produced_thinking |= is_thinking_content(content);
    }
    produced_thinking
}

fn response_recovery_attempts(conversation: &Conversation) -> usize {
    let mut attempts = 0;
    for message in conversation.messages().iter().rev() {
        if message
            .metadata
            .operation_note(RESPONSE_RECOVERY_OPERATION, RESPONSE_RECOVERY_RETRIED)
            .is_some()
        {
            attempts += 1;
        } else if (message.role == Role::User
            && !message.is_tool_response()
            && message.is_user_visible())
            || (message.role == Role::Assistant && message.content.iter().any(is_answer_content))
        {
            break;
        }
    }
    attempts
}

pub struct ThinkingRecoveryOperation;

#[async_trait]
impl Operation<Session, GooseEffect> for ThinkingRecoveryOperation {
    fn name(&self) -> &'static str {
        "thinking_recovery"
    }

    async fn run(
        &self,
        _session: &Session,
        conversation: &Conversation,
        emit: &Emitter,
    ) -> Result<OperationResult<GooseEffect>> {
        let messages = messages_since_kickoff(conversation)?;
        if !ends_turn(messages) || !is_thinking_only_turn(messages) {
            return not_applicable();
        }

        let attempts = response_recovery_attempts(conversation);
        if attempts < MAX_THINKING_RECOVERY_ATTEMPTS {
            warn!(
                "Provider returned a thinking-only response; prompting it to continue ({}/{})",
                attempts + 1,
                MAX_THINKING_RECOVERY_ATTEMPTS
            );
            let mut continuation = Message::user()
                .with_text(THINKING_ONLY_CONTINUATION_MESSAGE)
                .with_visibility(false, true);
            continuation.metadata.set_operation_note(
                RESPONSE_RECOVERY_OPERATION,
                RESPONSE_RECOVERY_RETRIED,
                serde_json::json!(true),
            );
            applied([continuation.into()])
        } else {
            warn!("Provider returned a thinking-only response after retries; ending turn");
            let message = Message::assistant()
                .with_text(THINKING_ONLY_TURN_MESSAGE)
                .with_visibility(true, false);
            let message = emit.message(message);
            applied([message.into()])
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn retry_note() -> Message {
        let mut message = Message::user()
            .with_text(THINKING_ONLY_CONTINUATION_MESSAGE)
            .with_visibility(false, true);
        message.metadata.set_operation_note(
            RESPONSE_RECOVERY_OPERATION,
            RESPONSE_RECOVERY_RETRIED,
            serde_json::json!(true),
        );
        message
    }

    #[test]
    fn recognizes_only_thinking_as_a_non_answer() {
        let thinking = Message::assistant().with_content(MessageContent::thinking("reasoning", ""));
        assert!(is_thinking_only_turn(&[thinking]));
        assert!(!is_thinking_only_turn(&[
            Message::assistant().with_text("answer")
        ]));
    }

    #[test]
    fn recovery_attempts_are_counted_only_for_the_current_user_turn() {
        let conversation = Conversation::new_unvalidated([
            Message::user().with_text("original request"),
            Message::assistant().with_content(MessageContent::thinking("first", "")),
            retry_note(),
            Message::assistant().with_content(MessageContent::thinking("second", "")),
        ]);
        assert_eq!(response_recovery_attempts(&conversation), 1);
    }
}
