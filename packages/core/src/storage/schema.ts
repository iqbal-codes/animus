import { integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const factoriesTable = sqliteTable("factories", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  repoPath: text("repo_path").notNull().unique(),
  registeredAt: text("registered_at").notNull(),
  lastSyncedAt: text("last_synced_at").notNull(),
});

export const runsTable = sqliteTable("runs", {
  id: text("id").primaryKey(),
  factoryId: text("factory_id")
    .notNull()
    .references(() => factoriesTable.id, { onDelete: "cascade" }),
  triggerId: text("trigger_id"),
  triggerType: text("trigger_type").notNull(), // manual | github_poll | cron | webhook | retrospective
  externalRef: text("external_ref"),
  prompt: text("prompt").notNull(),
  status: text("status").notNull(), // open | waiting_human | settled | archived
  selectedPlaybook: text("selected_playbook"),
  executionMode: text("execution_mode", { enum: ["intake", "workflow", "direct"] })
    .notNull()
    .default("direct"),
  preferredWorkflow: text("preferred_workflow"),
  selectedWorkflowId: text("selected_workflow_id"),
  selectedWorkflowName: text("selected_workflow_name"),
  workflowDefinitionJson: text("workflow_definition_json"),
  currentStageId: text("current_stage_id"),
  currentStageAttempt: integer("current_stage_attempt").notNull().default(0),
  workflowStateJson: text("workflow_state_json").notNull().default("{}"),
  worktreePath: text("worktree_path"),
  branchName: text("branch_name"),
  prUrl: text("pr_url"),
  prNumber: integer("pr_number"),
  prState: text("pr_state", { enum: ["draft", "open", "closed", "merged"] }),
  prChecksJson: text("pr_checks_json").notNull().default("[]"),
  envState: text("env_state", { enum: ["warm", "sleeping", "torn_down"] })
    .notNull()
    .default("warm"),
  baseCommit: text("base_commit"),
  settlementDisposition: text("settlement_disposition", {
    enum: ["verified", "pr_merged", "pr_closed"],
  }),
  lastActivityAt: text("last_activity_at"),
  settledAt: text("settled_at"),
  archivedAt: text("archived_at"),
  needsAttentionReason: text("needs_attention_reason"),
  mergedAt: text("merged_at"),
  mergeConfidence: real("merge_confidence"),
  mergeStrategy: text("merge_strategy"),
  delegationCount: integer("delegation_count").notNull().default(0),
  fixLoopCount: integer("fix_loop_count").notNull().default(0),
  totalTokens: integer("total_tokens").notNull().default(0),
  estimatedCostUsd: real("estimated_cost_usd").notNull().default(0),
  summary: text("summary"),
  errorMessage: text("error_message"),
  createdAt: text("created_at").notNull(),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
});

export const agentSessionsTable = sqliteTable("agent_sessions", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => runsTable.id, { onDelete: "cascade" }),
  agentId: text("agent_id").notNull(),
  harness: text("harness").notNull(),
  model: text("model").notNull(),
  thinkingLevel: text("thinking_level").notNull(),
  displayTitle: text("display_title"),
  toolCallCount: integer("tool_call_count").notNull().default(0),
  contextMode: text("context_mode", { enum: ["resume", "fresh"] })
    .notNull()
    .default("resume"),
  lastActiveAt: text("last_active_at"),
  activeTurnId: text("active_turn_id"),
  acpSessionId: text("acp_session_id"),
  parentSessionId: text("parent_session_id"),
  resumedFromSessionId: text("resumed_from_session_id"),
  status: text("status").notNull(), // running | completed | failed | cancelled | interrupted
  tokensIn: integer("tokens_in").notNull().default(0),
  tokensOut: integer("tokens_out").notNull().default(0),
  thoughtTokens: integer("thought_tokens").notNull().default(0),
  cachedReadTokens: integer("cached_read_tokens").notNull().default(0),
  cachedWriteTokens: integer("cached_write_tokens").notNull().default(0),
  contextUsedTokens: integer("context_used_tokens").notNull().default(0),
  contextWindowSize: integer("context_window_size").notNull().default(0),
  costUsd: real("cost_usd").notNull().default(0),
  transcriptText: text("transcript_text").notNull().default(""),
  startedAt: text("started_at").notNull(),
  finishedAt: text("finished_at"),
});

export const runTurnsTable = sqliteTable(
  "run_turns",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runsTable.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessionsTable.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    trigger: text("trigger", {
      enum: [
        "operator",
        "delegation",
        "child_wake",
        "direct_steer",
        "pr_event",
        "recovery",
        "workflow_stage",
        "workflow_escalation",
      ],
    }).notNull(),
    prompt: text("prompt").notNull(),
    contextMode: text("context_mode", { enum: ["resume", "fresh"] })
      .notNull()
      .default("resume"),
    status: text("status", {
      enum: ["queued", "running", "completed", "failed", "interrupted", "stopped"],
    }).notNull(),
    outputText: text("output_text").notNull().default(""),
    artifactIdsJson: text("artifact_ids_json").notNull().default("[]"),
    errorMessage: text("error_message"),
    toolCallCount: integer("tool_call_count").notNull().default(0),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    thoughtTokens: integer("thought_tokens").notNull().default(0),
    costUsd: real("cost_usd").notNull().default(0),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (table) => [uniqueIndex("run_turns_run_ordinal_idx").on(table.runId, table.ordinal)],
);

export const runWakeQueueTable = sqliteTable("run_wake_queue", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => runsTable.id, { onDelete: "cascade" }),
  targetAgentId: text("target_agent_id").notNull(),
  kind: text("kind", {
    enum: [
      "child_settled",
      "operator_followup",
      "direct_steer",
      "operator_direct_intervention",
      "approval_resolved",
      "pr_feedback",
      "ci_failed",
      "workflow_escalation",
    ],
  }).notNull(),
  payloadJson: text("payload_json").notNull(),
  status: text("status", { enum: ["pending", "claimed", "processed", "dropped"] })
    .notNull()
    .default("pending"),
  createdAt: text("created_at").notNull(),
  processedAt: text("processed_at"),
});

export const artifactsTable = sqliteTable("artifacts", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => runsTable.id, { onDelete: "cascade" }),
  sessionId: text("session_id").references(() => agentSessionsTable.id, { onDelete: "set null" }),
  agentId: text("agent_id").notNull(),
  kind: text("kind").notNull(), // ticket | test_plan | pr_ref | qa_report | review_handoff | evidence | custom
  title: text("title").notNull(),
  mimeType: text("mime_type").notNull(),
  isBinary: integer("is_binary", { mode: "boolean" }).notNull().default(false),
  storagePath: text("storage_path").notNull(),
  byteSize: integer("byte_size").notNull().default(0),
  sha256: text("sha256").notNull(),
  metadataJson: text("metadata_json").notNull().default("{}"),
  createdAt: text("created_at").notNull(),
  version: integer("version").notNull().default(1),
  updatedAt: text("updated_at"),
  remoteUrl: text("remote_url"),
  prSyncedAt: text("pr_synced_at"),
  expiresAt: text("expires_at"),
});

export const approvalsTable = sqliteTable("approvals", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => runsTable.id, { onDelete: "cascade" }),
  sessionId: text("session_id").references(() => agentSessionsTable.id, { onDelete: "set null" }),
  type: text("type").notNull(), // approval_gate | escalation | permission_ask
  title: text("title").notNull(),
  prompt: text("prompt").notNull(),
  contextJson: text("context_json").notNull().default("{}"),
  status: text("status").notNull(), // pending | approved | rejected | replied
  operatorResponse: text("operator_response"),
  createdAt: text("created_at").notNull(),
  resolvedAt: text("resolved_at"),
});

export const runEventsTable = sqliteTable("run_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  runId: text("run_id")
    .notNull()
    .references(() => runsTable.id, { onDelete: "cascade" }),
  sessionId: text("session_id"),
  eventType: text("event_type").notNull(),
  payloadJson: text("payload_json").notNull(),
  createdAt: text("created_at").notNull(),
});

export const triggerCursorsTable = sqliteTable(
  "trigger_cursors",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => factoriesTable.id, { onDelete: "cascade" }),
    triggerId: text("trigger_id").notNull(),
    cursorValue: text("cursor_value"),
    seenExternalRefsJson: text("seen_external_refs_json").notNull().default("[]"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("trigger_cursors_factory_trigger_idx").on(table.factoryId, table.triggerId),
  ],
);

export const learningsTable = sqliteTable("learnings", {
  id: text("id").primaryKey(),
  factoryId: text("factory_id")
    .notNull()
    .references(() => factoriesTable.id, { onDelete: "cascade" }),
  agentId: text("agent_id"),
  sourceRunIdsJson: text("source_run_ids_json").notNull().default("[]"),
  title: text("title").notNull(),
  content: text("content").notNull(),
  tagsJson: text("tags_json").notNull().default("[]"),
  status: text("status").notNull().default("active"), // active | pinned | promoted | archived
  promotedProposalId: text("promoted_proposal_id"),
  createdAt: text("created_at").notNull(),
});

export const improvementProposalsTable = sqliteTable("improvement_proposals", {
  id: text("id").primaryKey(),
  factoryId: text("factory_id")
    .notNull()
    .references(() => factoriesTable.id, { onDelete: "cascade" }),
  sourceRunIdsJson: text("source_run_ids_json").notNull().default("[]"),
  title: text("title").notNull(),
  rationale: text("rationale").notNull(),
  scope: text("scope").notNull().default("agent_env"), // agent_env | repo_guardrail
  category: text("category").notNull().default("factory_config"), // automated_check | coding_standard | navigation | factory_config | tool_economy | info_access | no_op_cleanup
  targetPath: text("target_path").notNull(),
  unifiedDiff: text("unified_diff").notNull(),
  status: text("status").notNull(), // pending | approved | rejected | applied
  appliedRunId: text("applied_run_id"),
  createdAt: text("created_at").notNull(),
  resolvedAt: text("resolved_at"),
});

export const controlChatsTable = sqliteTable("control_chats", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  factoryId: text("factory_id"),
  harnessId: text("harness_id"),
  model: text("model"),
  thinkingLevel: text("thinking_level"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const controlMessagesTable = sqliteTable("control_messages", {
  id: text("id").primaryKey(),
  chatId: text("chat_id")
    .notNull()
    .references(() => controlChatsTable.id, { onDelete: "cascade" }),
  role: text("role").notNull(), // user | assistant
  content: text("content").notNull(),
  toolCallsJson: text("tool_calls_json").notNull().default("[]"),
  createdAt: text("created_at").notNull(),
});

export const runTelemetryTable = sqliteTable("run_telemetry", {
  runId: text("run_id")
    .primaryKey()
    .references(() => runsTable.id, { onDelete: "cascade" }),
  factoryId: text("factory_id")
    .notNull()
    .references(() => factoriesTable.id, { onDelete: "cascade" }),
  durationMs: integer("duration_ms").notNull().default(0),
  delegationCount: integer("delegation_count").notNull().default(0),
  fixLoopCount: integer("fix_loop_count").notNull().default(0),
  permissionDenials: integer("permission_denials").notNull().default(0),
  escalationCount: integer("escalation_count").notNull().default(0),
  totalTokens: integer("total_tokens").notNull().default(0),
  estimatedCostUsd: real("estimated_cost_usd").notNull().default(0),
  isAnomalous: integer("is_anomalous", { mode: "boolean" }).notNull().default(false),
  anomalyReasonsJson: text("anomaly_reasons_json").notNull().default("[]"),
  breakdownJson: text("breakdown_json").notNull().default("{}"),
  recordedAt: text("recorded_at").notNull(),
});

export const workflowStageRunsTable = sqliteTable(
  "workflow_stage_runs",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runsTable.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    stageId: text("stage_id").notNull(),
    stageName: text("stage_name").notNull(),
    kind: text("kind", { enum: ["agent", "action", "condition"] }).notNull(),
    executorRef: text("executor_ref").notNull(),
    attempt: integer("attempt").notNull().default(1),
    parentStageRunId: text("parent_stage_run_id"),
    branchId: text("branch_id").notNull().default("root"),
    upstreamAttemptsJson: text("upstream_attempts_json").notNull().default("{}"),
    status: text("status", {
      enum: ["pending", "running", "completed", "failed", "interrupted", "cancelled"],
    }).notNull(),
    inputsJson: text("inputs_json").notNull().default("{}"),
    outcome: text("outcome"),
    evidenceJson: text("evidence_json").notNull().default("{}"),
    outputJson: text("output_json").notNull().default("{}"),
    selectedTransitionJson: text("selected_transition_json"),
    sessionId: text("session_id").references(() => agentSessionsTable.id, { onDelete: "set null" }),
    turnId: text("turn_id"),
    errorMessage: text("error_message"),
    preSnapshotJson: text("pre_snapshot_json"),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (table) => [uniqueIndex("workflow_stage_runs_run_ordinal_idx").on(table.runId, table.ordinal)],
);

export const workflowDraftsTable = sqliteTable("workflow_drafts", {
  id: text("id").primaryKey(),
  factoryId: text("factory_id")
    .notNull()
    .references(() => factoriesTable.id, { onDelete: "cascade" }),
  chatId: text("chat_id"),
  workflowId: text("workflow_id").notNull(),
  yaml: text("yaml").notNull(),
  definitionJson: text("definition_json").notNull(),
  validationJson: text("validation_json").notNull().default("{}"),
  simulationJson: text("simulation_json"),
  savedWorkflowId: text("saved_workflow_id"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export type FactoryRow = typeof factoriesTable.$inferSelect;
export type RunRow = typeof runsTable.$inferSelect;
export type RunTurnRow = typeof runTurnsTable.$inferSelect;
export type RunWakeRow = typeof runWakeQueueTable.$inferSelect;
export type AgentSessionRow = typeof agentSessionsTable.$inferSelect;
export type ArtifactRow = typeof artifactsTable.$inferSelect;
export type ApprovalRow = typeof approvalsTable.$inferSelect;
export type RunEventRow = typeof runEventsTable.$inferSelect;
export type LearningRow = typeof learningsTable.$inferSelect;
export type ImprovementProposalRow = typeof improvementProposalsTable.$inferSelect;
export type RunTelemetryRow = typeof runTelemetryTable.$inferSelect;
export type ControlChatRow = typeof controlChatsTable.$inferSelect;
export type ControlMessageRow = typeof controlMessagesTable.$inferSelect;
export type WorkflowStageRunRow = typeof workflowStageRunsTable.$inferSelect;
export type WorkflowDraftRow = typeof workflowDraftsTable.$inferSelect;
