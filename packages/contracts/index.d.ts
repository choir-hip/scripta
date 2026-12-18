// Authored wire contracts. No server, browser, UI or storage dependencies.

export type SourceDocumentType =
  | "docx"
  | "pdf"
  | "spreadsheet"
  | "image"
  | "text"
  /** Audio or video; the viewer picks its player by file name. */
  | "media"
  | "case"
  | "legislation"
  /** A saved copy of a web page a citation cites, shown in the reader view. */
  | "web";

export type SourceDocumentMetadata = {
  label: string;
  value: string;
  format?: "date";
};

export type SourceDocumentAction = {
  type: "download" | "link";
  url: string;
  label: string;
  title?: string;
};

export type SourceDocumentQuote = {
  quote: string;
  verification?: {
    verified: boolean;
    source_excerpt?: string;
    start_char?: number;
    end_char?: number;
  };
  target: {
    page?: number | string;
    sheet?: string;
    cell?: string;
    subdocument_id?: string;
  };
};

export type SourceSubdocument = {
  document_id: string;
  title: string;
  type: "html";
  html?: string | null;
  text?: string | null;
};

export type SourceDocument = {
  document_id: string;
  title: string;
  type: SourceDocumentType;
  metadata: SourceDocumentMetadata[];
  actions?: SourceDocumentAction[];
  quotes: SourceDocumentQuote[];
  subdocuments?: SourceSubdocument[];
  version_id?: string | null;
  version_number?: number | null;
};

/**
 * Per-quote verification result. `start_char`/`end_char` index into the
 * EXTRACTED source text (not the raw file bytes) and are only present for
 * single-segment quotes that matched.
 */
export type QuoteVerification = {
  verified: boolean;
  start_char?: number;
  end_char?: number;
  source_excerpt?: string;
};

// ---------------------------------------------------------------------------
// Event / annotation types (shared between toolDispatcher and streaming)
// ---------------------------------------------------------------------------

export type AskInputOption = {
  value: string;
};

export type AskInputItem =
  | {
      id: string;
      kind: "choice";
      question: string;
      options: AskInputOption[];
      allow_other: boolean;
      other_label: string;
      response_prefix?: string;
    }
  | {
      id: string;
      kind: "multi_choice";
      question: string;
      options: AskInputOption[];
      allow_other: boolean;
      other_label: string;
      response_prefix?: string;
    }
  | {
      id: string;
      kind: "text";
      question: string;
      response_prefix?: string;
    }
  | {
      id: string;
      kind: "documents";
      document_types: string[];
      response_prefix?: string;
    }
  | ConnectorApprovalItem
  | SecretRequestItem
  | PublishRequestItem
  | CorpusPublishRequestItem
  | DeliverToThreadRequestItem;

/**
 * The assistant asks the owner to deliver an existing published document or
 * external HTTPS link to an authorized thread via their agent. Never carries
 * Matrix room IDs or agent IDs, and never creates a publication.
 */
export type DeliverToThreadRequestItem = {
  id: string;
  kind: "deliver_to_thread";
  grant_id: string;
  /** Owner's own label for the target thread; never a Matrix room ID or room name. */
  grant_label: string;
  embed_kind: ArtifactEmbedKind;
  url: string;
  host: string;
  title: string | null;
  is_own_publication: boolean;
  version_n: number | null;
  living: boolean;
  access: ArtifactEmbedAccess;
  /** Why the assistant suggests delivering this item; shown as untrusted text. */
  purpose: string;
};

/**
 * The assistant asks the user to publish a document as a link
 * (docs/publishing.md). Its choices are suggestions: the user confirms or
 * changes them and sets any password in a dedicated form, which creates the
 * publication directly; the response carries only the publication's id.
 */
export type PublishRequestItem = {
  id: string;
  kind: "publish";
  document_id: string;
  /** The version to publish; null for the current one. */
  version_id: string | null;
  filename: string;
  /** Anyone with the link, or with the link and a password. */
  audience: "public" | "password";
  /** Only people signed in to the app who can open the document. */
  require_sign_in: boolean;
  /** 7, 30 or 90, or null for no expiry. */
  expires_in_days: number | null;
  /** Why the assistant suggests publishing, in its words; shown as untrusted text. */
  purpose: string;
};

/**
 * The assistant asks the user to publish a Scripta document version to the
 * public Choir corpus (Mission 22 E4). Nothing is published until the user
 * explicitly confirms this exact version and content hash in the dedicated
 * consent form; the response carries only the Choir publication id.
 */
export type CorpusPublishRequestItem = {
  id: string;
  kind: "corpus_publish";
  document_id: string;
  /** The version inspected and hashed for this consent request; null for the current one. */
  version_id: string | null;
  filename: string;
  title: string;
  /** SHA-256 of the extracted document text the user is consenting to publish. */
  content_sha256: string;
  /** Why the assistant suggests publishing to the corpus, in its words; shown as untrusted text. */
  purpose: string;
};

/**
 * The assistant asks the user to store a credential in the vault. The value
 * goes from a dedicated form straight to the vault, sealed in the browser;
 * the response carries only the stored secret's name.
 */
export type SecretRequestItem = {
  id: string;
  kind: "secret";
  /** Suggested name, e.g. "gitlab-blog". */
  name: string;
  /** Why the assistant needs it, in its words; shown as untrusted text. */
  purpose: string;
  /** Hosts the assistant expects to use it with; the user confirms or changes them. */
  hosts: string[];
  /** How it is usually attached to requests; each lease can attach it differently. */
  injection: VaultInjection;
  /** A stored secret (its id) this one replaces: same name, new value and settings. */
  replaces?: string;
};

/** Browser request to POST /api/choir/corpus/publications. */
export type CorpusPublicationRequest = {
  document_id: string;
  version_id?: string | null;
  title?: string;
  consent: {
    granted: true;
    audience: "public";
    scope: "document";
    content_sha256: string;
  };
};

/** Choir publication receipt returned by POST /api/choir/corpus/publications. */
export type CorpusPublicationReceipt = {
  publication: {
    publication_id: string;
    publication_version_id: string;
    route_path: string;
    content_hash: string;
    retrieval_source_id?: string;
    retrieval_span_ids?: string[];
    citation_ids?: string[];
    consent_id?: string;
    state?: string;
    replayed?: boolean;
  };
  source: {
    document_id: string;
    version_id: string;
    title: string;
    content_sha256: string;
    source_doc_id: string;
    source_revision_id: string;
  };
};

export type VaultInjection =
  | { type: "bearer" }
  | { type: "basic"; username: string }
  | { type: "header"; name: string };

/** A stored secret as the vault describes it: never its value. */
export type VaultSecret = {
  id: string;
  name: string;
  description: string;
  hosts: string[];
  injection: VaultInjection;
  writes: "ask" | "allow";
  hint: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
};

/**
 * A connector write the server paused for the user's approval. The server
 * creates these items, never the model's ask_inputs tool, and on approval it
 * runs the stored `action` from the persisted event — the client supplies
 * only the decision.
 */
export type ConnectorApprovalItem = {
  id: string;
  kind: "approval";
  connector_name: string;
  /** Tool name as the model called it. */
  tool_name: string;
  /** Human-readable action label, e.g. "Send email". */
  title: string;
  /** Arguments that run on approval, shown for review. */
  arguments: Record<string, unknown>;
  /** Current state the action changes, when the connector can read it. */
  before?: unknown;
  /** Account the action runs as, when known. */
  account?: string;
  /** Server-side binding to the connection that was reviewed. */
  binding: ConnectorApprovalBinding;
};

export type ConnectorApprovalBinding =
  | {
      type: "mcp";
      connector_id: string;
      tool_id: string;
      /** Absent on legacy approvals, which must be reviewed again. */
      connection_fingerprint?: string;
    }
  | {
      type: "google";
      provider: GoogleWorkspaceProvider | "google-drive";
      grant_id: string;
      etag?: string;
    }
  | {
      /** A write lease on a vault secret, for the VM and chat it was asked from. */
      type: "vault";
      secret_id: string;
      vm: string;
      chat_id: string | null;
      /** How the lease attaches the secret, when not the way it was stored. */
      injection?: VaultInjection | null;
    }
  | {
      /** Opening a pull request for a branch reviewed in the chat (Mission 22 E2). */
      type: "code_pr";
      repo_path: string;
      repo_slug: string;
      branch: string;
      base: string;
      head_sha: string;
      diff_digest: string;
      title: string;
      body: string;
    };

export type AskInputsEvent = {
  type: "ask_inputs";
  /** Stable identity for this particular prompt within its assistant message. */
  event_id: string;
  items: AskInputItem[];
};

export type AskInputResponseItem =
  | {
      id: string;
      kind: "choice";
      question: string;
      answer?: string;
      skipped?: boolean;
    }
  | {
      id: string;
      kind: "multi_choice";
      question: string;
      answers?: string[];
      skipped?: boolean;
    }
  | {
      id: string;
      kind: "text";
      question: string;
      answer?: string;
      skipped?: boolean;
    }
  | {
      id: string;
      kind: "documents";
      filenames: string[];
      skipped?: boolean;
    }
  | {
      id: string;
      kind: "approval";
      decision: "approve" | "reject";
    }
  | {
      id: string;
      kind: "secret";
      /** The name the secret was stored under. */
      secret_name?: string;
      skipped?: boolean;
    }
  | {
      id: string;
      kind: "publish";
      /** The publication the user created from the form. */
      publication_id?: string;
      skipped?: boolean;
      /** Filled in by the server from the publication, never by the client. */
      url?: string;
      audience?: "public" | "password";
      require_sign_in?: boolean;
      expires_at?: string | null;
    }
  | {
      id: string;
      kind: "corpus_publish";
      /** The Choir corpus publication the user created from the consent form. */
      publication_id?: string;
      skipped?: boolean;
      /** Filled in by the server from the stored receipt, never by the client. */
      publication_version_id?: string;
      route_path?: string;
      content_sha256?: string;
    }
  | {
      id: string;
      kind: "deliver_to_thread";
      /** Decision made on the thread delivery approval card. */
      decision?: "allow" | "decline";
      /** Delivery row id returned on allow; never a Matrix event or room id. */
      delivery_id?: string;
      skipped?: boolean;
    };

export type AskInputsResponseRequest = {
  /** Durable assistant row that contains the unanswered ask_inputs event. */
  assistant_message_id: string;
  /** The exact ask_inputs event being answered. */
  ask_event_id: string;
  responses: AskInputResponseItem[];
};

export type EditAnnotation = {
  kind: "edit";
  edit_id: string;
  document_id: string;
  version_id: string;
  version_number?: number | null;
  change_id: string;
  del_w_id?: string;
  ins_w_id?: string;
  deleted_text: string;
  inserted_text: string;
  context_before: string;
  context_after: string;
  reason?: string;
  status: "pending" | "accepted" | "rejected";
};

export type CourtlistenerToolEvent =
  | {
      type: "courtlistener_search_case_law";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      query: string;
      result_count: number;
      error?: string;
    }
  | {
      type: "courtlistener_get_cases";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      cluster_ids: number[];
      case_count: number;
      opinion_count: number;
      cases?: {
        cluster_id: number;
        case_name: string | null;
        citation: string | null;
        dateFiled?: string | null;
        url?: string | null;
      }[];
      error?: string;
    }
  | {
      type: "courtlistener_find_in_case";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      cluster_id: number | null;
      query: string;
      total_matches: number;
      case_name?: string | null;
      citation?: string | null;
      searches?: {
        cluster_id: number | null;
        query: string;
        total_matches: number;
        case_name?: string | null;
        citation?: string | null;
        error?: string;
      }[];
      error?: string;
    }
  | {
      type: "courtlistener_read_case";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      cluster_id: number | null;
      case_name?: string | null;
      citation?: string | null;
      opinion_count: number;
      error?: string;
    }
  | {
      type: "courtlistener_verify_citations";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      citation_count: number;
      match_count: number;
      error?: string;
    };

export type CaseCitationEvent = {
  type: "case_citation";
  /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
  call_id?: string;
  cluster_id: number | null;
  case_name: string | null;
  citation: string | null;
  url: string;
  pdfUrl?: string | null;
  dateFiled?: string | null;
  document: SourceDocument;
};

export type McpToolEvent = {
  type: "mcp_tool_call";
  /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
  call_id?: string;
  connector_id: string;
  connector_name: string;
  tool_name: string;
  openai_tool_name: string;
  status: "ok" | "error";
  error?: string;
  /** The approval item this call ran for, when it needed the user's approval. */
  approval_id?: string;
  /** Bounded tool output replayed to the model after an approved call. */
  result?: string;
};

/**
 * A short account of one step, for the person supervising the work. Its
 * length follows the step: two words, a sentence or a paragraph.
 * `model`: written by the working model as it acted (run_python's
 * `summary`). `extractive`: taken from the step itself (a cell's first
 * comment). `side_model`: written afterwards by the summariser.
 */
export type StepSummary = {
  text: string;
  source: "model" | "extractive" | "side_model";
  /** The model that wrote it, for side_model summaries. */
  model?: string;
  generated_at?: string;
};

/**
 * A thinking block. `id` names it so a summary written after it streamed
 * (StepSummaryFrame) can find it; `summary` is that summary, stored.
 */
export type ReasoningEvent = {
  type: "reasoning";
  text: string;
  id?: string;
  summary?: StepSummary;
};

/**
 * What the whole run of steps did, written from the step summaries once the
 * turn's work is done (docs/reports/step-summaries-2026-10-24.md). Stored
 * with the turn; streamed as itself.
 */
export type RunSummaryEvent = {
  type: "run_summary";
  summary: StepSummary;
  /** How many step summaries it was written from. */
  steps: number;
};

/**
 * Streamed only, never stored: a summary written after its step streamed.
 * The stored copy lives on the step itself (ReasoningEvent.summary,
 * CodeCellEvent.summary).
 */
export type StepSummaryFrame = {
  type: "step_summary";
  target: { kind: "reasoning"; id: string } | { kind: "code_cell"; call_id: string };
  summary: StepSummary;
};

/** A web search a step ran: the query and every result it was shown. */
export type WebSearchEvent = {
  type: "web_search";
  call_id?: string;
  query: string;
  provider?: string;
  results: { url: string; title?: string; source?: "web" | "choir" }[];
  /** Present when the Choir corpus was tried first (Mission 22 E4). */
  corpus?: {
    checked: boolean;
    hit: boolean;
    fallback_provider?: string;
    error?: boolean;
  };
  error?: boolean;
};

/** A web page a step read, pinned by the hash of the text it was given. */
export type WebFetchEvent = {
  type: "web_fetch";
  call_id?: string;
  url: string;
  title?: string;
  /** SHA-256 of the page text, as the tool result reported it. */
  sha256?: string;
  /** The span of the page text the step was given. */
  offset?: number;
  chars_read?: number;
  total_chars?: number;
  error?: boolean;
};

export type AssistantEvent =
  | ReasoningEvent
  | RunSummaryEvent
  | AskInputsEvent
  | {
      type: "ask_inputs_response";
      assistant_message_id: string;
      ask_event_id: string;
      responses: AskInputResponseItem[];
      /** User who supplied this continuation, for scoped-memory attribution. */
      author_user_id?: string;
      /** Immutable evidence time used by memory wipe/enable cutoffs. */
      recorded_at?: string;
    }
  | {
      type: "doc_read";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      filename: string;
      document_id?: string;
      version_id?: string | null;
      version_number?: number | null;
    }
  | {
      type: "doc_find";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      filename: string;
      document_id?: string;
      version_id?: string | null;
      version_number?: number | null;
      query: string;
      total_matches: number;
    }
  | {
      type: "doc_created";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      filename: string;
      download_url: string;
      document_id?: string;
      version_id?: string;
      version_number?: number | null;
    }
  | { type: "doc_download"; filename: string; download_url: string }
  | {
      /**
       * An image, audio or video document shown inline in the response, at
       * the point the model placed it. References the document row — never
       * bytes or a URL — so the chat and the document viewer resolve the
       * same identity, access and version.
       */
      type: "media";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      document_id: string;
      version_id: string | null;
      version_number: number | null;
      filename: string;
      kind: "image" | "audio" | "video";
      /** A short visible caption the model wrote; falls back to the filename. */
      caption?: string;
    }
  | {
      type: "doc_replicated";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      /** Source document being copied. */
      filename: string;
      count: number;
      copies: {
        new_filename: string;
        document_id: string;
        version_id: string;
      }[];
    }
  | {
      type: "workflow_applied";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      workflow_id: string;
      title: string;
      /** A skill saved or installed from chat; absent when a workflow was read. */
      action?: "saved" | "installed";
      version_number?: number;
    }
  | {
      /** The assistant changed a memory file; the change is one version of it. */
      type: "memory_updated";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      scope: "app" | "project";
      /** The project whose memory changed; null for app memory. */
      project_id: string | null;
      /** The version the edit made; null if it could not be found afterwards. */
      version_id: string | null;
      version_number: number | null;
      /** What changed and why, in the assistant's words. */
      summary: string;
    }
  | {
      type: "doc_edited";
      /** The tool call that produced it (`<cell call_id>.<n>` for a call made from code). */
      call_id?: string;
      filename: string;
      document_id: string;
      version_id: string;
      /** Per-document monotonic Vn; null if backend couldn't determine it. */
      version_number: number | null;
      download_url: string;
      annotations: EditAnnotation[];
    }
  | CaseCitationEvent
  | CourtlistenerToolEvent
  | McpToolEvent
  | WebSearchEvent
  | WebFetchEvent
  | {
      type: "case_opinions";
      cluster_id: number;
      document: SourceDocument;
    }
  | { type: "content"; text: string }
  | {
      /**
       * Placement marker for one edit a client tool proposed, spliced into
       * the event stream exactly where the tool call landed between content
       * blocks. `persistWordDocumentEdits` upserts it into the canonical
       * `word_document_edits` row and swaps it for a `word_edit_ref` — the
       * same normalization the `<EDITS>` protocol's blocks go through, so
       * both channels produce identical persisted history.
       */
      type: "word_edit_block";
      block_index: number;
      original_text: string;
      replacement_text: string;
      formats: string[];
      occurrence: "all" | null;
      reason: string | null;
    }
  | {
      type: "error";
      message: string;
      safe_to_display?: boolean;
      /**
       * Machine-readable cause, when the client can offer a specific remedy.
       * "invalid_api_key": the provider rejected the caller's key.
       */
      code?: AssistantErrorCode;
    }
  | SubagentEvent
  | CodeCellEvent
  | CodeApprovalEvent
  | TurnUsageEvent;

/** An image, audio or video document shown inline in an answer. */
export type MediaEvent = Extract<AssistantEvent, { type: "media" }>;

export type AssistantErrorCode = "invalid_api_key";

/**
 * A guest's command waiting for the thread's host (the person who started
 * it, whose workstation runs the thread's code). Streamed while it waits and
 * again with the answer; the stored copy is the last one.
 */
export type CodeApprovalEvent = {
  type: "code_approval";
  /** The run_python call that is waiting. */
  call_id: string;
  status: "waiting" | "allowed" | "denied" | "expired";
  host_name: string | null;
  /** The code, cut at 2,000 characters. */
  summary: string;
};

/**
 * One run_python cell (code mode, Mission 11). Streamed when it starts and
 * again when it ends; the stored copy is the last one. The tool calls the
 * cell made appear as their own events between the two.
 */
export type CodeCellEvent = {
  type: "code_cell";
  /** The run_python tool call. */
  call_id: string;
  /** The model's code, cut at 20,000 characters. */
  code: string;
  status: "running" | "ok" | "failed";
  /** What the model read back, cut at 20,000 characters, once it ends. */
  output?: string;
  tool_calls?: number;
  duration_ms?: number;
  /** What the cell does, for the person watching (see StepSummary). */
  summary?: StepSummary;
};

/**
 * A subagent the turn delegated to (the `delegate` tool). Streamed when it
 * starts and again when it ends; the stored copy is the last one. Its
 * transcript is read from GET /chat/:chatId/subagents/:child_id, so it never
 * appears in the chat's own thread.
 */
export type SubagentEvent = {
  type: "subagent";
  /** The delegate tool call that started it. */
  call_id: string;
  /** The child conversation, as the transcript endpoint names it. */
  child_id: string;
  /** Stable address: turn/<assistantMessageId>/<type>-<n>. */
  address: string;
  agent_type: string;
  model: string;
  task: string;
  status: "running" | "done" | "failed" | "timed_out" | "stopped";
  /** The start of the child's report, once it has one. */
  report_preview?: string;
  /** Tokens and cost the child spent, once it ends. */
  usage?: { input: number; output: number; cost: number };
  /**
   * A background subagent: it works on after the answer that started it,
   * and its reports arrive in the chat as messages of their own.
   */
  background?: boolean;
  /** A background subagent's name in the chat, such as research-1. */
  name?: string;
};

/**
 * A message between a turn and a subagent, addressed by their stable
 * addresses (turn/<id> and turn/<id>/<type>-<n>), or, between a chat and
 * its background subagents, by name ("parent", "research-1"). A delegated
 * task gets one report; a background subagent also sends and receives
 * messages, and reports again for each piece of work it is given.
 */
export type SubagentEnvelope = {
  id: string;
  from: string;
  to: string;
  kind: "task" | "steer" | "followUp" | "report" | "finding" | "message";
  /** Ties a report to the task it answers. */
  correlationId: string;
  body: string;
  artifactRefs: string[];
  /** Milliseconds since the epoch. */
  at: number;
  /** For one addressed to the chat: whether the chat has received it yet. */
  delivered?: boolean;
  /** For a report: how the work it reports on ended. */
  status?: SubagentEvent["status"];
};

/**
 * Where a message in a thread came from when no person wrote it: reports and
 * messages from the chat's background subagents, delivered while the chat
 * was idle. The server answers it as it would a prompt. Stored as
 * `chat_messages.origin`; null for anything a person wrote.
 */
export type MessageOrigin = {
  kind: "agent_messages";
  messages: Array<{
    /** The subagent's name in the chat, such as research-1. */
    from: string;
    child_id: string;
    agent_type: string;
    kind: "report" | "message";
    /** For a report: how the subagent's work ended. */
    status?: SubagentEvent["status"];
    /** What it sent, as the chat shows it. */
    body: string;
  }>;
};

/** GET /chat/:chatId/subagents/:childId: a subagent's record and its work. */
export type SubagentTranscript = {
  childId: string;
  /** The chat (or other surface key) whose turn started it. */
  chatKey: string;
  turnKey: string | null;
  callId: string;
  address: string;
  type: string;
  model: string;
  status: SubagentEvent["status"];
  background?: boolean;
  name?: string;
  startedAt: number;
  finishedAt: number | null;
  usage: { input: number; output: number; cost: number } | null;
  envelopes: SubagentEnvelope[];
  entries: Array<
    | { kind: "task"; text: string }
    /** Work or a message given to a background subagent after its task. */
    | { kind: "message"; text: string }
    | { kind: "assistant"; text: string; toolCalls: Array<{ name: string; input: unknown }> }
    | { kind: "tool_result"; name: string; text: string; isError: boolean }
  >;
};

/**
 * What the turn's own model responses spent, sent once the answer is done.
 * Subagents are not included; each subagent event carries its own usage.
 */
export type TurnUsageEvent = {
  type: "turn_usage";
  input: number;
  output: number;
  /** US dollars at the provider's list price; 0 when unpriced or flat-rate. */
  cost: number;
};

export type WordEditApplyMode = "direct" | "approval";

export interface WordDocumentEdit {
  id: string;
  messageId: string;
  blockIndex: number;
  originalText: string;
  replacementText: string;
  formats: string[];
  occurrence?: "all";
  reason?: string;
  applyMode: "direct" | "approval";
  applyStatus: "proposed" | "applied" | "unmanaged" | "failed";
  resolutionStatus?: WordEditResolutionStatus;
  matchedOccurrences?: number;
  appliedOccurrences?: number;
  errorCode?: string;
  errorMessage?: string;
}

export type WordEditResolutionStatus = "accepted" | "rejected";

/** Explicit Google service connections are independent of Mike sign-in. */
export type GoogleWorkspaceProvider = 'gmail' | 'google-calendar';
export interface GoogleDriveStatus {
    configured: boolean;
    schemaReady?: boolean;
    connected: boolean;
    scope: string | null;
    enabled: boolean;
    /** Full Drive permission was granted and connection binding is available. */
    writeEnabled: boolean;
    requireWriteApproval: boolean;
    /** Disables write tools while preserving individual tool choices. */
    readOnly?: boolean;
    grantId?: string;
    /** Absent for connections made before the account was recorded. */
    accountEmail?: string;
    tools: NativeConnectorTool[];
    redirectUri?: string | null;
}
export interface GoogleWorkspaceStatus {
    configured: boolean;
    schemaReady: boolean;
    connected: boolean;
    /** Google granted write access; false when the user or an admin withheld it. */
    writeEnabled: boolean;
    /** Whether the assistant may use this connection at all. */
    enabled: boolean;
    /** Whether each write action waits for the user's approval in the conversation. */
    requireWriteApproval: boolean;
    /** Disables write tools while preserving individual tool choices. */
    readOnly?: boolean;
    tools: NativeConnectorTool[];
    grantId?: string;
    accountEmail?: string;
    redirectUri: string | null;
}
/** A built-in connector tool and whether the user has switched it on. */
export interface NativeConnectorTool {
    name: string;
    title: string;
    description: string;
    write: boolean;
    enabled: boolean;
}

// ── Computers: a person's own Mac, driven by chat through a local helper ──
// The helper long-polls GET /computers/device/next (bearer device token) and
// answers each command with POST /computers/device/results/:id.

export type ComputerPlatform = "macos" | "windows" | "linux" | "sandbox";

/** What a helper can do on its platform; the model is told, so it plans within it. */
export interface ComputerCapabilities {
  /** Clicks aimed anywhere on the screenshot, or only at listed elements (Wayland without a window origin). */
  coordinates: "screen" | "refs_only";
  /** Whether the helper stops a batch when the person uses the mouse or keyboard. */
  takeover: "full" | "none";
  /** Password fields recognised by the system (macOS secure input) or only by their accessibility role. */
  secure_input: "system" | "best_effort";
}

/** The body of POST /computers/device/heartbeat. Older helpers send {}. */
export interface ComputerHeartbeat {
  platform?: ComputerPlatform;
  capabilities?: ComputerCapabilities;
  helper_version?: string;
}

/** A computer as the settings page lists it. */
export interface ComputerDevice {
  id: string;
  name: string;
  /** Null until its helper has said, in a heartbeat. */
  platform: ComputerPlatform | null;
  created_at: string;
  last_seen_at: string | null;
  /** Seen by the server in the last minute. */
  online: boolean;
}

/** POST /computers answers once with the token; only its hash is stored. */
export interface CreatedComputerDevice {
  device: ComputerDevice;
  token: string;
}

export interface ComputerObserveCommand {
  id: string;
  type: "observe";
  screenshot: boolean;
  max_elements: number;
}

export type ComputerAction =
  | { type: "click"; ref?: string; x?: number; y?: number; button?: "left" | "right"; count?: number }
  | { type: "type"; text: string }
  | { type: "key"; combo: string }
  | { type: "scroll"; ref?: string; x?: number; y?: number; dx?: number; dy?: number }
  | { type: "open_app"; name?: string; bundle_id?: string }
  | { type: "wait"; ms: number };

export interface ComputerActCommand {
  id: string;
  type: "act";
  /** The observation the refs and coordinates come from. */
  frame_id: string;
  actions: ComputerAction[];
}

export type ComputerCommand = ComputerObserveCommand | ComputerActCommand;

/**
 * Element roles, shared across platforms; each helper maps its own
 * accessibility roles onto these and sends anything else as "other".
 */
export type ComputerRole =
  | "button"
  | "checkbox"
  | "radio"
  | "switch"
  | "textfield"
  | "textarea"
  | "searchfield"
  | "combobox"
  | "popup"
  | "menu"
  | "menuitem"
  | "link"
  | "tab"
  | "list"
  | "listitem"
  | "row"
  | "cell"
  | "slider"
  | "text"
  | "heading"
  | "image"
  | "other";

export interface ComputerElement {
  ref: string;
  /** A ComputerRole; a string so an older or newer helper's value still parses. */
  role: string;
  /** The platform's own role (AXButton, ControlType.Button, push button), for debugging. */
  native_role?: string;
  title?: string;
  value?: string;
  description?: string;
  /** Screenshot pixel coordinates of the element's frame. */
  frame: { x: number; y: number; w: number; h: number };
  enabled?: boolean;
  focused?: boolean;
}

export interface ComputerObservation {
  frame_id: string;
  app: { name: string; bundle_id: string | null } | null;
  window_title: string | null;
  elements: ComputerElement[];
  /** Why the element tree is missing or partial (for example, no Accessibility permission). */
  elements_note?: string;
  screenshot?: {
    /** Base64 JPEG with each element's ref drawn at its centre. */
    data: string;
    mime_type: "image/jpeg";
    width: number;
    height: number;
  };
  screenshot_note?: string;
}

export interface ComputerActionOutcome {
  index: number;
  ok: boolean;
  error?: string;
}

export interface ComputerActResult {
  outcomes: ComputerActionOutcome[];
  /** Set when the batch stopped early: the first failure, or the person took over. */
  stopped_reason?: string;
}

/** The body the helper POSTs for a command. */
export type ComputerCommandResult =
  | { ok: true; observation: ComputerObservation }
  | { ok: true; act: ComputerActResult }
  | { ok: false; error: string };

// ── Chat identity: a person's Matrix account on this install's homeserver ──
// Served by backend/src/modules/matrix-identity/ (docs/matrix-identity.md).

/** GET /matrix/account. Never creates an account. */
export type MatrixAccountResponse =
  | { enabled: false }
  | {
      enabled: true;
      server_name: string;
      /** Where the browser reaches the homeserver's client API. */
      homeserver_base_url: string;
      /** `@localpart:server_name` once the account is active, otherwise null. */
      user_id: string | null;
      /** none: not created yet; unavailable: blocked or closed (the session route says which). */
      state: "none" | "provisioning" | "active" | "unavailable";
    };

/**
 * POST /matrix/session. `login_token` is a JWT for the caller's own account,
 * valid for `expires_in` seconds: post it once to
 * `${homeserver_base_url}/_matrix/client/v3/login` as
 * `{ type: "org.matrix.login.jwt", token }`. The homeserver does not enforce
 * single use (each use is a new device), so never store, share or log it.
 */
export interface MatrixSessionResponse {
  homeserver_base_url: string;
  server_name: string;
  user_id: string;
  login_token: string;
  expires_in: number;
}

/** One of the caller's own devices on this install's home. */
export interface MatrixDevice {
  device_id: string;
  /** The name the device gave itself, or null. Chosen by the client: display it as text, never as markup. */
  display_name: string | null;
  /** ISO time of the device's last activity the homeserver recorded, or null. */
  last_seen_at: string | null;
}

/** GET /matrix/devices. The signed-in caller's own devices only. */
export interface MatrixDevicesResponse {
  devices: MatrixDevice[];
}

/**
 * POST /matrix/devices/remove-all ("sign out of chat everywhere") and
 * DELETE /matrix/devices/:deviceId (204, no body). Both need a sign-in in the
 * last five minutes (`403 recent_sign_in_required` otherwise) and MFA when
 * enrolled, and are refused for a while (24 hours by default) after the
 * account's password or sign-in methods change (`403
 * recent_credential_change`; the person can only wait). Every removed device loses its session, and with it the messages
 * only it could read.
 */
export interface MatrixDevicesRemovedResponse {
  removed: number;
}

/**
 * POST /matrix/identity-reset. `session` is the `session` of the homeserver's
 * 401 answer to the client's own upload of its new cross-signing keys
 * (`POST /_matrix/client/v3/keys/device_signing/upload`). The backend
 * completes that session's password stage server-to-server; the client then
 * repeats the same upload with `auth: { session }` at once: the backend
 * closes the session two minutes after authorising it at the latest, then
 * call POST /matrix/identity-reset/finish. Needs a sign-in in the last five
 * minutes (both factors when MFA is enrolled); at most three in any 24 hours.
 *
 * Typed refusals: `409 identity_reset_unavailable` (this account has no
 * reset: a new chat account is the only way), `409
 * identity_reset_not_configured` (the server cannot send the notice email,
 * so it allows no reset), `400 identity_reset_session_invalid`, `409
 * identity_reset_session_used` (the session was already completed; start
 * again), `429 identity_reset_rate_limited`, `403 recent_credential_change`
 * (the account's password or sign-in methods changed recently, 24 hours by
 * default; the person can only wait).
 */
export interface MatrixIdentityResetRequest {
  session: string;
}

export interface MatrixIdentityResetResponse {
  status: "authorized";
}

/**
 * POST /matrix/identity-reset/finish, body `MatrixIdentityResetRequest`
 * with the same session: the replacement is done (or given up), so the
 * backend closes the session now. Idempotent; `400
 * identity_reset_session_invalid` when it is not the caller's recorded
 * session.
 */
export interface MatrixIdentityResetFinishResponse {
  status: "closed";
}

/** GET /matrix/handle. The caller's own active server-local chat handle, or null before they choose one. */
export interface MatrixChatHandleResponse {
  handle: string | null;
  server_name: string;
}

/** PUT /matrix/handle. Claim or rename a handle; old handles stay reserved. */
export interface MatrixChatHandleRequest {
  handle: string;
}

/** A person on this install's homeserver with an active chat account. */
export interface MatrixContact {
  /** Unique per server, lower-case alias; null only for an active account that has not chosen one yet. */
  handle: string | null;
  display_name: string | null;
  /** Immutable `@localpart:server_name` Matrix id. */
  user_id: string;
}

/**
 * POST /matrix/contacts/search. Local-only directory lookup: handle or
 * display-name prefix, or an exact full verified email address. Never
 * searches another home or an organisation roster.
 */
export interface MatrixContactsSearchRequest {
  query: string;
  /** 1–50, default 20. */
  limit?: number;
}

export interface MatrixContactsSearchResponse {
  contacts: MatrixContact[];
}

// ── Agent thread embeds (S6, x.artifact.embed) ──

export type ArtifactEmbedKind =
  | "document"
  | "image"
  | "video"
  | "audio"
  | "interactive_code"
  | "external";

export type ArtifactEmbedAccess = "open" | "gated" | null;

export type ArtifactEmbedRuntime = "private-agent" | "computer";

export type ArtifactEmbedVersion = {
  readonly n: number | null;
  readonly living: boolean;
};

export type ArtifactEmbedAttribution = {
  readonly principal: string;
  readonly on_behalf_of: string;
  readonly runtime: ArtifactEmbedRuntime;
};

/** Closed wire payload of a decrypted `x.artifact.embed` room event. */
export type ArtifactEmbedContent = {
  readonly v: 1;
  readonly kind: ArtifactEmbedKind;
  readonly url: string;
  readonly title: string | null;
  readonly mime_type: string | null;
  readonly version: ArtifactEmbedVersion;
  readonly access: ArtifactEmbedAccess;
  readonly size_bytes: number | null;
  readonly agent_attribution: ArtifactEmbedAttribution;
};

/** Closed vocabulary of refusal reasons for `x.artifact.embed` classification and validation. */
export type ArtifactEmbedRefusalReason =
  | "unknown-version"
  | "invalid-schema"
  | "content-too-large"
  | "extra-field"
  | "missing-field"
  | "invalid-kind"
  | "invalid-url"
  | "own-origin-url"
  | "invalid-title"
  | "invalid-mime-type"
  | "invalid-version"
  | "invalid-access"
  | "invalid-size"
  | "invalid-attribution"
  | "principal-mismatch"
  | "wrong-type"
  | "claims-agent";

// ── Agent thread delivery API & credentials (S6 Package G2) ──

export type AgentDeliveryState = "queued" | "sent" | "refused" | "failed";

/** Typed delivery request for POST /agent-threads/deliver (never a generic event send). */
export interface DeliverEmbedRequest {
  grantId: string;
  txnId: string;
  kind: ArtifactEmbedKind;
  url: string;
  title?: string | null;
  mimeType?: string | null;
  sizeBytes?: number | null;
}

/** Typed delivery request for POST /agent-threads/grants/:grantId/deliver (owner approval). */
export type OwnerDeliverEmbedRequest = Omit<DeliverEmbedRequest, "grantId">;

export interface DeliverEmbedResponse {
  deliveryId: string;
  state: AgentDeliveryState;
  eventId: string | null;
  refusalCode: string | null;
  duplicate: boolean;
}

/** Content-free delivery record returned to the grant owner (never contains URL or title). */
export interface AgentDeliverySummary {
  id: string;
  grantId: string;
  principalId: string;
  txnId: string;
  kind: ArtifactEmbedKind;
  urlHost: string;
  state: AgentDeliveryState;
  refusalCode: string | null;
  eventId: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface CreateAgentDeliveryCredentialRequest {
  label?: string | null;
}

/** Metadata for a principal's external-runtime delivery credential (never exposes secret hash). */
export interface AgentDeliveryCredentialSummary {
  id: string;
  principalId: string;
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** POST /agent-threads/principals/:principalId/credentials returns the bearer token once. */
export interface CreateAgentDeliveryCredentialResponse {
  credential: AgentDeliveryCredentialSummary;
  token: string;
}

// ── Safety moderation (S8b: reports, blocks, Terms of Use acceptance) ──

export type SafetyReportTargetKind = "message" | "user" | "embed";

export type SafetyReportReason =
  | "harassment"
  | "spam"
  | "impersonation"
  | "illegal_content"
  | "malicious_link"
  | "other";

export type SafetyReportStatus = "open" | "reviewing" | "actioned" | "dismissed";

export interface SafetyReportFrankedPayload {
  body?: string;
  embedUrl?: string;
  embedTitle?: string;
  embedKind?: ArtifactEmbedKind;
  senderDeviceId?: string;
}

export interface CreateSafetyReportRequest {
  targetKind: SafetyReportTargetKind;
  roomId?: string;
  eventId?: string;
  reportedMatrixUserId?: string;
  reportedServerName?: string;
  reason: SafetyReportReason;
  details?: string;
  frankedPayload?: SafetyReportFrankedPayload;
}

export interface SafetyReportResponse {
  id: string;
  targetKind: SafetyReportTargetKind;
  reason: SafetyReportReason;
  status: SafetyReportStatus;
  reviewQueue: string;
  createdAt: string;
}

export interface SafetyReviewQueueReport {
  id: string;
  reporterUserId: string;
  targetKind: SafetyReportTargetKind;
  roomId: string | null;
  eventId: string | null;
  reportedMatrixUserId: string | null;
  reportedServerName: string | null;
  reason: SafetyReportReason;
  details: string | null;
  frankedPayload: SafetyReportFrankedPayload | null;
  reviewQueue: string;
  status: SafetyReportStatus;
  reviewerUserId: string | null;
  resolutionNote: string | null;
  createdAt: string;
  reviewedAt: string | null;
}

export interface ResolveSafetyReportRequest {
  status: Exclude<SafetyReportStatus, "open">;
  resolutionNote?: string;
}

export type SafetyBlockKind = "user" | "server";

export interface SafetyBlockEntry {
  id: string;
  blockKind: SafetyBlockKind;
  target: string;
  createdAt: string;
}

export interface CreateSafetyBlockRequest {
  blockKind: SafetyBlockKind;
  target: string;
}

export interface TermsAcceptanceStatusResponse {
  currentVersion: string;
  accepted: boolean;
  acceptedAt: string | null;
}

export interface AcceptTermsRequest {
  termsVersion: string;
}

// ── Organization chat onboarding & single-act offboarding (S9) ──

/** GET/PUT /orgs/:orgId/chat-onboarding. Organizations never provision a shared org agent. */
export interface OrgChatOnboardingResponse {
  orgId: string;
  defaultRoomId: string | null;
  hasOrgAgent: false;
  inviteAcceptRequired: true;
  privateAgentThreadReady: true;
}

/** PUT /orgs/:orgId/chat-onboarding. Null clears the default room. */
export interface SetOrgChatRoomRequest {
  defaultRoomId: string | null;
}

export type OrgGrantsRevocationStatus = "revoked" | "failed";

export type OrgAgentDeactivationStatus =
  | "deactivated"
  | "none_to_deactivate"
  | "skipped_unconfigured"
  | "failed";

export type OrgRoomRemovalStatus =
  | "removed"
  | "skipped_unconfigured"
  | "skipped_no_account"
  | "skipped_not_member"
  | "requires_room_moderator_kick"
  | "failed";

export type OrgMemberOffboardingRoomRemovalStatus = OrgRoomRemovalStatus;

/** Structured result of single-act organization member offboarding. */
export interface OrgMemberOffboardingSummary {
  orgId: string;
  targetUserId: string;
  membershipRemoved: boolean;
  revokedGrants: number;
  grantsRevocationStatus: OrgGrantsRevocationStatus;
  deactivatedPrincipals: number;
  closedAgentAccounts: number;
  agentDeactivationStatus: OrgAgentDeactivationStatus;
  defaultRoomId: string | null;
  roomRemovalStatus: OrgRoomRemovalStatus;
}

// ── Matrix content-free push notifications (S7a) ──

export type MatrixPushPlatform = "ios" | "android";

export interface MatrixEventIdOnlyPusherConfig {
  kind: "http";
  app_id: string;
  pushkey: string;
  data: {
    url: string;
    format: "event_id_only";
  };
}

export interface MatrixPushDevice {
  id: string;
  deviceId: string;
  platform: MatrixPushPlatform;
  appId: string;
  createdAt: string;
  updatedAt: string;
}

export interface RegisterMatrixPushDeviceRequest {
  deviceId: string;
  platform: MatrixPushPlatform;
  appId: string;
  pushkey: string;
}

export interface RegisterMatrixPushDeviceResponse {
  device: MatrixPushDevice;
  pusher_config: MatrixEventIdOnlyPusherConfig;
}
