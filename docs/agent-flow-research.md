# Personal-agent interaction flow

Researched 15 October 2026. This compares documented product behavior, not inferred internals. “Instict” is treated as Instinct at instinct.com.

## What to borrow

| Reference | Documented behavior | Decision for this assistant |
| --- | --- | --- |
| [Grok Bot: messaging](https://docs.x.ai/grok-bot/chat-and-collaboration) | Users can send instructions during work, reply to individual messages, redirect a turn, or stop it. Stopping does not undo completed actions. | Preserve quoted context and provide immediate status/stop controls without waiting behind the current request. |
| [Grok Bot: skills and routines](https://docs.x.ai/grok-bot/skills-routines-and-automations) | A completed workflow can become a skill. Routines have an owner, schedule, timezone, inputs, result, and failure behavior. Narrow event triggers avoid unnecessary work. | Prove a workflow interactively before scheduling it. A saved routine needs concrete inputs and a notification rule. |
| [Instinct](https://instinct.com/) | Presents a personal assistant reached through text or calls, with computer/phone actions for everyday arrangements. | Keep the user's interaction in the existing conversation and return outcomes rather than internal task-management chatter. Its public site does not document its queue, memory implementation, or recovery mechanics. |
| [OpenClaw: command queue](https://docs.openclaw.ai/concepts/queue) | Compatible queued messages can be collected; authorization and execution settings must remain compatible. Stop cancels authorized pending work and active work separately. | Combine only adjacent fragments from the same requester, role, and quoted-message context. Preserve order and prevent one group participant stopping another's work. |
| [OpenClaw: heartbeat](https://docs.openclaw.ai/gateway/heartbeat) | Proactive checks are opt-in; quiet results can be suppressed. Active hours and narrow monitor instructions constrain notifications. | Stay quiet unless the user requested monitoring or a result needs attention. Do not turn an idle conversation into a task trigger. |

## Implemented in this pass

```text
Authenticated message
  -> immediate status or stop, when applicable
  -> collect compatible fragments for a short quiet window
  -> one ordered conversation turn, including quoted context
  -> scoped preferences, existing knowledge, current time, and account context
  -> accepted private background job, short acknowledgement
  -> conversation stays available while a separate worker uses tools
  -> verified result and private attachments to the original conversation
```

The inbox waits 600 ms after the last compatible fragment, with a two-second maximum quiet-window wait and eight messages per batch. The window does not wait for a quiet group: messages from different requesters remain separate. Commands and reminders are ordered barriers. Independent chats can progress concurrently.

A status request reports active elapsed time and waiting follow-ups from runtime state, without another model request. Plain `stop`, `stop now`, `!stop`, `never mind`, `rehne do`, and `bas karo` stop the requester's active turn and discard their waiting messages. `cancel that` is treated as a turn control only while that requester has work; otherwise it reaches the agent so an appointment or reminder can be resolved normally.

Cancellation calls the server abort endpoint and holds the next turn until that request settles. It does not reverse external actions. A failure to confirm cancellation is reported as uncertain. Stale final output from a stopped turn is suppressed. A new request keeps its own cancellation identity.

Quoted text and captions accompany “this one” replies, with bounded length and explicit context-only labeling. Voice, images, and documents retain the existing input path. Fast status/stop controls are text controls; voice-based interruption is not implemented.

Standing style preferences persist by conversation. Private preferences never enter a group or another user's context. Only an admin can change group-wide standing preferences. The latest repeated preference takes precedence; forgetting one scope does not clear another. In a private chat, “forget my preferences” clears that scope without a model request. Existing global preferences migrate into the original admin's private chat.

The foreground dispatch tool now starts separate worker sessions inside per-user Linux namespaces. Owner, role, destination and original attachments come from the controller, not model arguments. Workers have isolated home/files/account/browser state and cannot reach other users or host services. The foreground cannot execute ordinary tool work. Two tasks can run per requester; additional tasks wait within a bounded queue. This keeps normal chat independent of tool latency.

Private job journals track execution separately from delivery. Fast completion waits for the originating chat reply. Status/stop include this requester's background work. Users can resume the same worker conversation after supplying missing details. A restart interrupts unfinished work and reports it on reconnect, without repeating external actions or uncertain sends. The launcher preserves private state while restarting engines.

Message diagnostics retain metadata rather than raw message content, so new diagnostic records do not store chat credentials. Existing logs are not rewritten by this change.

## What comes next

These are design priorities, not implemented capabilities or active schedules:

1. **Structured waiting and reconciliation.** Queued/running/completed/failed/cancelled/interrupted states and delivery uncertainty are implemented. A missing-information response currently finishes a worker attempt; the user can explicitly resume it. Add a structured waiting-for-input state and source-specific external-effect reconciliation before offering safe retries.
2. **Inspectable routines.** Let users list, pause, edit, test, and cancel requested routines through conversation. Store requester, source account, schedule/timezone, next run, notification condition, and last outcome. The current scheduler supports task files and daily recurrence, but does not provide this full management flow.
3. **Useful alerts.** For requested monitoring, compare source data rather than generated prose, deduplicate unchanged observations, and respect the user's timezone and quiet hours. A deadline change or source failure is an event; “still here” is not.
4. **Memory retrieval.** Retrieve the relevant confirmed fact or proven procedure instead of only the latest entries. Keep preferences, personal facts, procedures, and unfinished tasks distinguishable; provide scoped forgetting and provenance.
5. **Live quality evaluation.** Run the same everyday conversations against authorized model configurations. Measure useful outcomes, tool accuracy, needless questions, duplicate actions, latency, and notification noise. Witty phrasing alone is not a success metric.

## Acceptance scenarios

| Input | Expected behavior |
| --- | --- |
| “get assignments” then “only overdue” | One request with both constraints, one answer. |
| Reply “this one” to an old course message | Use the quoted course reference. |
| “still working?” during a slow tool call | Immediate truthful status; no duplicate job. |
| “stop” during work, followed by a new task | Cancel only that requester's active/waiting work; retain the new task. |
| Another participant says “stop” | Leave the original requester's active work alone. |
| “cancel that” after discussing an appointment | Resolve the appointment rather than claiming no turn is running. |
| “reply in Urdu” in a private chat | Persist only for that conversation. |
| Restart after saving a preference | Recall it in the same scope. |
| No incoming activity | Stay quiet; do not infer a monitoring request. |

Automated tests verify queue, context, scope, cancellation, dispatch ownership, recovery, and immutable file delivery using temporary state and a simulated brain server. Real bubblewrap tests verify file/process/network separation and the execution plugin. A local free-model check produced a file through an actual isolated worker and answered a subsequent chat turn. Private Chromium also launched locally. This does not establish broad model quality or live WhatsApp reliability; no live WhatsApp rollout was performed.
