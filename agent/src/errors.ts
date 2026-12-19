export type AgentErrorCode =
  | "INVALID_JSON"
  | "INVALID_PAYLOAD"
  | "SIZE_NOT_FOUND"
  | "EMPTY_PARTS"
  | "DOWNLOAD_FAILED"
  | "CDR_OPEN_FAILED"
  | "COREL_ERROR"
  | "PART_EMPTY"
  | "PART_TOO_WIDE"
  | "SPARROW_FAILED"
  | "TIMEOUT"
  | "INTERNAL";

export class AgentError extends Error {
  readonly code: AgentErrorCode;

  constructor(code: AgentErrorCode, message: string) {
    super(message);
    this.name = "AgentError";
    this.code = code;
  }
}

export function toAgentError(err: unknown, fallbackCode: AgentErrorCode = "INTERNAL"): AgentError {
  if (err instanceof AgentError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new AgentError(fallbackCode, message);
}
