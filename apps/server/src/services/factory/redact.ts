import {
  cutLesson,
  FOLLOW_UP_AREA_MAX,
  FOLLOW_UP_TITLE_MAX,
  type ReviewVerdict,
  redactAndCount,
  truncateReviewSummary,
} from "@codeden/contracts";

/**
 * Factory text that leaves the transcript: merge-check details, failure reasons and the pull
 * request comments built from them. Tokens, keys, passwords, credentials in URLs and
 * `Authorization` headers become `[redacted]`; ordinary text (file paths, line numbers, a
 * verdict) stays as it is. The same redactor as the session export (§13).
 */
export function redactDetail(text: string): string {
  return redactAndCount(text).text;
}

/** `text` cut to `max` characters, ended with "…"; never half of an emoji. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = text.slice(0, max - 1).trimEnd();
  if (/[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1);
  return `${kept}…`;
}

/**
 * A review verdict with every text field redacted, once, before it is stored: the summary,
 * criterion text and notes, vision and tests notes, security concerns, follow-up titles and
 * areas, and lessons. Everything that reads the stored verdict afterwards (the panel, the
 * revise and integration prompts, the follow-up issues) then gets the redacted text.
 *
 * Masking can make text longer (`token: x` becomes `token: [redacted]`), so the fields the stored
 * schema bounds are limited again after redaction: a verdict at its limits always validates.
 */
export function redactVerdict(verdict: ReviewVerdict): ReviewVerdict {
  const redact = redactDetail;
  return {
    ...verdict,
    summary: truncateReviewSummary(redact(verdict.summary)),
    criteria: verdict.criteria.map((c) => ({
      ...c,
      criterion: redact(c.criterion),
      note: c.note === undefined ? undefined : redact(c.note),
    })),
    vision: {
      ...verdict.vision,
      note: verdict.vision.note === undefined ? undefined : redact(verdict.vision.note),
    },
    tests: {
      ...verdict.tests,
      note: verdict.tests.note === undefined ? undefined : redact(verdict.tests.note),
    },
    security: { concerns: verdict.security.concerns.map(redact) },
    followUps: verdict.followUps?.map((f) => ({
      ...f,
      title: cut(redact(f.title), FOLLOW_UP_TITLE_MAX),
      area: f.area === undefined ? undefined : cut(redact(f.area), FOLLOW_UP_AREA_MAX),
    })),
    lessons: verdict.lessons.map((lesson) => cutLesson(redact(lesson))),
  };
}
