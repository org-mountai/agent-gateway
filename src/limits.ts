/** Hard caps that are enforced before a runtime is started. */
export interface GatewayLimits {
  /** Maximum request body size in bytes. */
  maxBodyBytes: number;
  /** Maximum number of messages in one request transcript. */
  maxMessages: number;
  /** Maximum number of client tools offered in one request. */
  maxClientTools: number;
  /** Maximum wall-clock time for one turn; cancellation is not dependent on it. */
  requestTimeoutMs: number;
  /** Maximum length of a client-supplied conversation or device identifier. */
  maxHeaderIdLength: number;
}

export const DEFAULT_LIMITS: GatewayLimits = {
  maxBodyBytes: 1_000_000,
  maxMessages: 400,
  maxClientTools: 64,
  requestTimeoutMs: 120_000,
  maxHeaderIdLength: 200,
};
