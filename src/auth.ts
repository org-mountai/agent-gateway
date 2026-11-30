import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { GatewayConfig, PrincipalConfig } from "./config.ts";
import { unauthenticated } from "./errors.ts";

/** The authenticated identity behind a request, never taken from a header. */
export interface Principal {
  id: string;
  models: string[];
}

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

function sameCredential(candidate: string, expected: string): boolean {
  // Constant-time comparison over fixed-length digests, so length is not a signal.
  return timingSafeEqual(digest(candidate), digest(expected));
}

function presentedCredential(request: IncomingMessage): string {
  const header = request.headers.authorization;
  if (typeof header !== "string") throw unauthenticated();
  const match = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
  if (!match?.[1]) throw unauthenticated();
  return match[1];
}

export function authenticate(request: IncomingMessage, config: GatewayConfig): Principal {
  const credential = presentedCredential(request);
  let matched: PrincipalConfig | undefined;
  // Do not return early on a match: keep the comparison count independent of position.
  for (const principal of config.principals) {
    if (sameCredential(credential, principal.credential) && !matched) matched = principal;
  }
  if (!matched) throw unauthenticated();
  return { id: matched.id, models: [...matched.models] };
}
