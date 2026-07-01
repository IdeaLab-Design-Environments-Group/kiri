/** App error types tagged by domain so callers can branch on kind */

export type ErrorDomain = "parse" | "pipeline" | "sim" | "io" | "create";

export class AppError extends Error {
  readonly domain: ErrorDomain;
  readonly details?: unknown;

  constructor(domain: ErrorDomain, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.domain = domain;
    this.details = details;
  }
}

/** Wrap any thrown value as an AppError. AppErrors pass through, others get the fallback domain. */
export function toAppError(err: unknown, fallbackDomain: ErrorDomain, prefix?: string): AppError {
  if (err instanceof AppError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new AppError(fallbackDomain, prefix ? `${prefix}: ${message}` : message, err);
}

/** The single bridge from a thrown value into the AppStore status line. */
export function statusFromError(err: unknown, fallbackDomain: ErrorDomain = "io", prefix?: string): { msg: string; kind: "bad" } {
  return { msg: toAppError(err, fallbackDomain, prefix).message, kind: "bad" };
}
