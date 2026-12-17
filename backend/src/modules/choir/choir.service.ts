// Facade for the choir module: Scripta's client-side gateway to a Choir
// computer's files contract (Mission 22 E1 slice). Service-only today: the
// chat/workspace call sites will adopt this gateway in the next slice; the
// module has no HTTP surface of its own yet.
//
//   choir.gateway.ts — Workspace-subtree paths and `/api/files` client

export {
  choirWorkspaceSegments,
  createChoirComputerGateway,
  type ChoirComputerConnection,
  type ChoirComputerGateway,
  type ChoirFileEntry,
} from "./choir.gateway";
export {
  choirGatewayForUser,
  openChoirCredential,
  resolveChoirGatewayForUser,
  resolveChoirIdentityCredential,
  sealChoirCredential,
  type ChoirIdentityCredential,
  type SealedChoirCredential,
} from "./choir.connections";

export {
  choirHandoffSettings,
  completeChoirHandoff,
  startChoirHandoff,
  type ChoirHandoffSettings,
  type CompletedChoirHandoff,
  type StartedChoirHandoff,
} from "./choir.handoff";

export {
  bindCorpusConsentToSession,
  choirCorpusPublishConfigured,
  findCorpusPublicationReceipt,
  prepareScriptaDocumentForCorpus,
  publishScriptaDocumentToCorpus,
  CORPUS_PUBLICATION_SCHEMA,
  type ChoirCorpusPublicationRequest,
  type ChoirCorpusPublicationResponse,
  type CorpusPublicationConsent,
  type CorpusPublicationRecord,
  type CorpusPublishDeps,
  type PreparedCorpusDocument,
  type PublishScriptaDocumentInput,
  type StoredCorpusPublication,
  type PublishedDocumentSummary,
} from "./choir.corpus";
