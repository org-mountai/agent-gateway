/**
 * Composition-root configuration. The core owns no deployment facts of its own:
 * every value here is supplied by the embedding deployment or a test.
 */
import type { GatewayLimits } from "./limits.ts";
import type { AgentRuntime } from "./runtime.ts";

/** An authenticated client identity. Credentials are opaque bearer tokens. */
export interface PrincipalConfig {
  /** Stable internal identifier; used for namespacing, never exposed on the wire. */
  id: string;
  /** Bearer credential that authenticates this principal. */
  credential: string;
  /** Logical model ids this principal may use. Unknown ids are ignored. */
  models: string[];
}

/** A logical model names an agent/runtime policy, not a raw upstream model. */
export interface LogicalModelConfig {
  id: string;
  /** Optional `owned_by` label on the wire; deployments rarely set this. */
  ownedBy?: string;
}

export interface GatewayConfig {
  /** Non-sensitive build identifier reported by `GET /healthz`. */
  version: string;
  principals: PrincipalConfig[];
  models: LogicalModelConfig[];
  /**
   * Runtime the gateway maps protocol requests onto. One instance serves many
   * conversations; the adapter owns per-conversation sessions.
   */
  runtime: AgentRuntime;
  /**
   * Names of the server tools this deployment executes.
   *
   * The request path uses them to refuse a client tool with the same name before
   * any runtime work starts: tool ownership must never be ambiguous. Absent means
   * "this deployment runs no server tools".
   */
  serverToolNames?: readonly string[];
  /** Overrides for the enforced caps; defaults from `src/limits.ts`. */
  limits?: Partial<GatewayLimits>;
}
