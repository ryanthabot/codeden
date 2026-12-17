import type { RiskAssessment } from "./assessment";

/**
 * Actions that leave this machine or destroy stored data (#11): publishing a package,
 * deploying to a live system, signing in to an account, sending data elsewhere, and database
 * commands that drop or rewrite data. None of them is ordinary workspace work, so they ask at
 * every level, Full included, like secrets and force pushes. Each rule errs on the side of
 * asking: a subcommand that only reads (`kubectl get`, `terraform plan`, `vercel ls`) is not
 * listed.
 */

const gated = (reason: string): RiskAssessment => ({
  risky: true,
  action: "other",
  reason,
  always: true,
});

/** Package managers with a subcommand that uploads a package: `npm publish`, `gem push`. */
const PUBLISHES: Record<string, readonly string[]> = {
  npm: ["publish"],
  pnpm: ["publish"],
  yarn: ["publish"],
  bun: ["publish"],
  cargo: ["publish"],
  gem: ["push"],
  poetry: ["publish"],
  twine: ["upload"],
};

/** Deploy and cluster tools with subcommands that change a live system. */
const DEPLOYS: Record<string, readonly string[]> = {
  vercel: ["deploy", "alias", "promote", "rollback", "remove", "rm"],
  netlify: ["deploy", "rm", "remove"],
  firebase: ["deploy"],
  fly: ["deploy", "destroy", "scale"],
  flyctl: ["deploy", "destroy", "scale"],
  heroku: ["deploy", "destroy"],
  wrangler: ["deploy", "publish", "delete", "rollback"],
  serverless: ["deploy", "remove"],
  sls: ["deploy", "remove"],
  kubectl: [
    "apply",
    "create",
    "delete",
    "replace",
    "patch",
    "rollout",
    "scale",
    "set",
    "annotate",
    "label",
    "drain",
    "cordon",
    "exec",
    "cp",
  ],
  helm: ["install", "upgrade", "uninstall", "rollback", "delete"],
  terraform: ["apply", "destroy", "import", "taint", "untaint"],
  pulumi: ["up", "destroy", "cancel", "refresh"],
  docker: ["push"],
  "docker-compose": ["push"],
};

/**
 * Tools that sign in to an account, with the subcommand that does (an empty list: any use).
 * A sign-in hands over the user's account, so it asks at every level.
 */
const LOGINS: Record<string, readonly string[]> = {
  npm: ["login", "adduser"],
  pnpm: ["login", "adduser"],
  yarn: ["login"],
  docker: ["login"],
  podman: ["login"],
  aws: ["configure", "sso"],
  az: ["login"],
  gcloud: ["auth", "init"],
  firebase: ["login"],
  vercel: ["login"],
  netlify: ["login"],
  fly: ["auth"],
  flyctl: ["auth"],
  heroku: ["login"],
  wrangler: ["login"],
  supabase: ["login"],
  op: ["signin"],
  vault: ["login"],
};

/** Programs that run a database command, and the statements that destroy data. */
const DATABASES = new Set([
  "psql",
  "mysql",
  "mariadb",
  "sqlite3",
  "sqlite",
  "sqlcmd",
  "mongosh",
  "mongo",
  "redis-cli",
  "clickhouse-client",
  "duckdb",
]);

/** Statements that drop, truncate or rewrite stored data. */
const DESTRUCTIVE_SQL =
  /(?:^|["';\s(])(?:drop\s+(?:table|database|schema|index|user|view)|truncate\s|delete\s+from|alter\s+table|update\s+\w+\s+set|insert\s+into|create\s+(?:table|database|user)|grant\s|revoke\s|flushall|flushdb|shutdown|dropdatabase|drop\s*\(|deletemany|removeman)/i;

/** Database admin programs that drop something. */
const DB_ADMINS = new Set(["dropdb", "mysqladmin", "pg_dropcluster"]);

/** `redis-cli` commands that destroy data. */
const REDIS_WRITES = new Set(["del", "flushall", "flushdb", "shutdown", "config"]);

/** HTTP methods that change something on the other end. */
const WRITING_METHOD = /^(post|put|patch|delete)$/i;

/** Options that take the next word, so it is a value and not the subcommand. */
const VALUED = new Set([
  "-n",
  "--namespace",
  "-c",
  "--context",
  "-f",
  "--file",
  "-o",
  "--output",
  "-l",
  "--selector",
  "--kubeconfig",
  "--profile",
  "--region",
  "-C",
  "--prefix",
  "--dir",
  "--cwd",
  "-p",
  "--project",
  "--workspace",
  "-r",
  "--repo",
  "--hostname",
  "-chdir",
]);

/** The first word that isn't an option or an option's value: the subcommand. */
function subcommand(lower: string[]): string {
  for (let i = 0; i < lower.length; i += 1) {
    const word = lower[i] as string;
    if (word.startsWith("-")) {
      if (VALUED.has(word)) i += 1;
      continue;
    }
    return word;
  }
  return "";
}

/**
 * The risk of an action that leaves the machine, signs in, or destroys data, or undefined.
 * `bin` is the command's program and `args` its words after it, with their case.
 */
export function externalAction(bin: string, args: string[]): RiskAssessment | undefined {
  const lower = args.map((a) => a.toLowerCase());
  const sub = subcommand(lower);
  const publishes = PUBLISHES[bin];
  if (publishes?.includes(sub)) {
    return gated(`${bin} ${sub} publishes, which can't be undone`);
  }
  if (bin === "dotnet" && lower[0] === "nuget" && lower[1] === "push") {
    return gated("Publishes a NuGet package, which can't be undone");
  }
  if (bin === "yarn" && lower[0] === "npm" && lower.includes("publish")) {
    return gated("Publishes a package, which can't be undone");
  }
  if (bin === "docker" && lower[0] === "compose" && lower.includes("push")) {
    return gated("Pushes images, which can't be undone");
  }
  const logins = LOGINS[bin];
  if (logins && (logins.length === 0 || logins.includes(sub))) {
    return gated(`Signs in to an account with ${bin}, which acts as you`);
  }
  const deploys = DEPLOYS[bin];
  if (deploys?.includes(sub)) {
    return gated(`${bin} ${sub} changes a live system`);
  }
  // `curl -d`, `wget --post-data`, PowerShell's `-Method Post`: data sent elsewhere.
  // Short options are case-sensitive: -d is data, -F a form, -T an upload, -f just "fail".
  if (
    bin === "curl" &&
    args.some((a) => /^(-d|-F|-T)/.test(a) || /^--(data|form|upload-file)/i.test(a))
  ) {
    return gated("Sends data to another machine with curl");
  }
  if (bin === "wget" && lower.some((a) => a.startsWith("--post"))) {
    return gated("Sends data to another machine with wget");
  }
  if (
    bin === "invoke-restmethod" ||
    bin === "irm" ||
    bin === "invoke-webrequest" ||
    bin === "iwr"
  ) {
    const at = lower.indexOf("-method");
    const method = at >= 0 ? (lower[at + 1] ?? "") : "";
    if (WRITING_METHOD.test(method)) return gated("Sends a change to another machine");
  }
  if (DB_ADMINS.has(bin) && (bin !== "mysqladmin" || lower.includes("drop"))) {
    return gated(`${bin} can destroy a database`);
  }
  if (DATABASES.has(bin)) {
    // `-readonly` opens SQLite without the ability to change anything.
    const readonly = bin.startsWith("sqlite") && lower.some((a) => /^--?readonly$/.test(a));
    const redis =
      bin === "redis-cli" &&
      REDIS_WRITES.has(lower[0] ?? "") &&
      (lower[0] !== "config" || lower[1] === "set");
    if (!readonly && (redis || DESTRUCTIVE_SQL.test(args.join(" ")))) {
      return gated(`Runs a database command that can destroy data (${bin})`);
    }
  }
  return undefined;
}
