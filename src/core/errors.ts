import type { ErrorCategory } from "./job-types";

// Browser-safe home of the public cleaning error. It lives outside
// pipeline/clean-file (which imports node:fs) so the browser cleaners can
// throw the same typed, fail-closed error the server pipeline throws.
export class CleaningFailedError extends Error {
  constructor(
    public readonly category: ErrorCategory,
    message: string
  ) {
    super(message);
    this.name = "CleaningFailedError";
  }
}
