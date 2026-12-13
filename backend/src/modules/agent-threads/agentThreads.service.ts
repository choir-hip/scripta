// Facade for the agent-threads module (S6): embed schema validation now,
// followed by grants, gateway, and delivery service functions in later packages.

export {
  ARTIFACT_EMBED_EVENT_TYPE,
  EMBED_LIMITS,
  validateEmbed,
} from "./embedValidator";
export type {
  EmbedValidationResult,
  ValidateEmbedOptions,
} from "./embedValidator";
