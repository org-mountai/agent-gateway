/**
 * Errors the gateway is willing to show a client. Anything else becomes a generic
 * `server_error`, because raw payloads, stack traces and prompts must not leak.
 */
export type ErrorType =
  | "authentication_error"
  | "invalid_request_error"
  | "not_found_error"
  | "conflict_error"
  | "rate_limit_error"
  | "server_error";

export interface ErrorBody {
  error: {
    message: string;
    type: ErrorType;
    code: string;
    param: string | null;
  };
}

export class GatewayError extends Error {
  readonly status: number;
  readonly type: ErrorType;
  readonly code: string;
  readonly param: string | null;

  constructor(
    status: number,
    type: ErrorType,
    code: string,
    message: string,
    param: string | null = null,
  ) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
    this.type = type;
    this.code = code;
    this.param = param;
  }

  toBody(): ErrorBody {
    return {
      error: { message: this.message, type: this.type, code: this.code, param: this.param },
    };
  }
}

export const unauthenticated = (message = "A valid bearer credential is required."): GatewayError =>
  new GatewayError(401, "authentication_error", "invalid_credential", message);

export const notFound = (message = "Not found."): GatewayError =>
  new GatewayError(404, "not_found_error", "not_found", message);

export const invalidRequest = (message: string, param: string | null = null, code = "invalid_request"): GatewayError =>
  new GatewayError(400, "invalid_request_error", code, message, param);

export const unsupported = (message: string, param: string | null = null): GatewayError =>
  new GatewayError(400, "invalid_request_error", "unsupported_parameter", message, param);

export const conflict = (message: string, code = "conflict"): GatewayError =>
  new GatewayError(409, "conflict_error", code, message);

export function toClientError(error: unknown): ErrorBody {
  if (error instanceof GatewayError) return error.toBody();
  return {
    error: {
      message: "The gateway could not complete the request.",
      type: "server_error",
      code: "internal_error",
      param: null,
    },
  };
}
