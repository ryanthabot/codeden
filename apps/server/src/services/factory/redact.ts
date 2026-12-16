import { redactAndCount } from "@codeden/contracts";

/**
 * Factory text that leaves the transcript: merge-check details, failure reasons and the pull
 * request comments built from them. Tokens, keys, passwords, credentials in URLs and
 * `Authorization` headers become `[redacted]`; ordinary text (file paths, line numbers, a
 * verdict) stays as it is. The same redactor as the session export (§13).
 */
export function redactDetail(text: string): string {
  return redactAndCount(text).text;
}
