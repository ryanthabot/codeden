import { redactAndCount, type Session } from "@codeden/contracts";

/**
 * The session named in a GitHub comment or PR body: its title and id. The title is
 * model-written from the user's first message, so a token pasted there can end up in it: it is
 * redacted before it leaves the app, like the rest of the text at these boundaries (#218).
 */
export function sessionLabel(session: Pick<Session, "id" | "title">): string {
  const title = session.title ? redactAndCount(session.title).text : "";
  return title ? `${title} (\`${session.id}\`)` : `\`${session.id}\``;
}
