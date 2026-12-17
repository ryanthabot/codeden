import { describe, expect, it } from "vitest";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

/**
 * #199: git global options that take a value, `-c` aliases and long-option prefixes must not
 * hide the command git really runs from the risk classifier.
 */

const posix: RiskContext = {
  cwd: "/work/repo",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
};
const own = "codeden/fix-login-ab12";
const mine: RiskContext = {
  ...posix,
  ownBranch: own,
  currentBranch: () => own,
  upstreamBranch: () => own,
};

const action = (command: string, ctx: RiskContext = posix) => {
  const r = classifyCommand(command, ctx);
  return r.risky ? r.action : null;
};

describe("git global options that take a value", () => {
  it("skips the value of --namespace and --exec-path, like -C and -c", () => {
    expect(action("git --namespace ns push --force origin main")).toBe("git_destructive");
    expect(action("git --exec-path /tmp/x push --force origin main")).toBe("git_destructive");
    expect(action('git --namespace ns config --global core.pager "less"')).toBe("outside_worktree");
    expect(action("git --exec-path /tmp/x config --global user.name x")).toBe("outside_worktree");
  });

  it("skips the value of --config-env and --super-prefix too", () => {
    expect(action("git --config-env a=b push --force origin main")).toBe("git_destructive");
    expect(action("git --super-prefix x/ push --force origin main")).toBe("git_destructive");
    expect(action("git --config-env a=b -c 'alias.x=branch -D' x foo")).toBe("git_destructive");
  });

  it("reads a glued -C as another directory", () => {
    // /tmp is a writable root, so no folder check catches this: only reading the glued -C as
    // elsewhere keeps a lease force-push from passing as the session's own branch.
    expect(action("git -C /tmp/x push --force-with-lease", mine)).toBe("git_destructive");
    expect(action("git -C/tmp/x push --force-with-lease", mine)).toBe("git_destructive");
  });
});

describe("git -c aliases", () => {
  it("judges a plain alias as the git command it expands to", () => {
    expect(action("git -c 'alias.x=branch -D' x foo")).toBe("git_destructive");
    expect(action("git -c alias.p=push p --force origin main")).toBe("git_destructive");
  });

  it("keeps a reading alias safe and ! aliases running as a shell", () => {
    expect(action("git -c alias.s=status s")).toBeNull();
    expect(action("git -c 'alias.rm=!rm -rf /' rm")).toBe("outside_worktree");
  });

  it("judges an alias value as git's words, not as a shell line", () => {
    // git splits the alias into words: `#` is an ordinary argument there (verified: `git -c
    // "alias.x=rebase # -x 'touch marker'" x` runs the exec), and a quoted argument stays one word.
    expect(action(`git -c "alias.x=rebase # -x 'rm -rf /other'" x`)).toBe("outside_worktree");
    expect(action(`git -c "alias.x=rebase" x "-x rm -rf /other"`)).toBe("outside_worktree");
  });

  it("does not read a # in an alias argument as a comment", () => {
    expect(action(`git -c "alias.x=rebase" x "#" -x "rm -rf /other"`)).toBe("outside_worktree");
  });

  it("follows an alias that expands to another alias, as git does", () => {
    // #254: git expands aliases recursively; judging only one level sees `git b`, an unknown
    // subcommand, and misses `git branch -D` (or `rebase -x`).
    expect(action("git -c alias.a=b -c 'alias.b=branch -D' a foo")).toBe("git_destructive");
    expect(action("git -c 'alias.a=b -D' -c alias.b=branch a foo")).toBe("git_destructive");
    expect(action(`git -c alias.a=b -c 'alias.b=rebase' a -x "rm -rf /other"`)).toBe(
      "outside_worktree",
    );
    expect(action("git -c alias.a=b -c alias.b=status a")).toBeNull();
    expect(action("git -c alias.a=b -c 'alias.b=!rm -rf /' a")).toBe("outside_worktree");
  });

  it("stops at an alias loop, which git refuses to run", () => {
    expect(action("git -c alias.a=b -c alias.b=a a")).toBeNull();
  });
});

describe("git push --exec and --receive-pack", () => {
  /**
   * #263: both name the program git runs as push's receive-pack side (on this machine for a
   * local-path remote), so its value is judged like a command, not skipped as an option value.
   */
  it("judges the program they name, in both forms and their abbreviations", () => {
    for (const command of [
      "git push --exec='rm -rf /other' origin HEAD",
      "git push --exec 'rm -rf /other' origin HEAD",
      "git push --receive-pack='rm -rf /other' origin HEAD",
      "git push --receive-pack 'rm -rf /other' origin HEAD",
      "git push --ex='rm -rf /other' origin HEAD",
      "git push --rece='rm -rf /other' origin HEAD",
    ]) {
      expect(action(command, mine), command).toBe("outside_worktree");
    }
    expect(action('git push --exec "$CMD" origin HEAD', mine)).not.toBeNull();
  });

  it("keeps a push of the session's own branch safe with a harmless program", () => {
    expect(action("git push origin HEAD", mine)).toBeNull();
    expect(action("git push --exec=git-receive-pack origin HEAD", mine)).toBeNull();
  });
});

describe("git settings that name a command", () => {
  it("judges the command of an ext:: URL", () => {
    expect(action("git -c protocol.ext.allow=always ls-remote 'ext::rm -rf /other'")).toBe(
      "outside_worktree",
    );
    expect(action("git -c protocol.ext.allow=always fetch 'ext::rm -rf /other'")).toBe(
      "outside_worktree",
    );
    // A command that only reads inside the worktree stays safe.
    expect(action("git -c protocol.ext.allow=always ls-remote 'ext::cat README.md'")).toBeNull();
    // An ordinary remote, and a plain ls-remote, are unchanged.
    expect(action("git -c protocol.ext.allow=never ls-remote origin")).toBeNull();
    expect(action("git ls-remote origin")).toBeNull();
  });

  it("judges an ext:: URL set as a remote URL via -c or GIT_CONFIG_*", () => {
    // #290: the ext:: URL is the value of a config key, not a rest arg.
    expect(action("git -c remote.origin.url='ext::rm -rf /other' fetch")).toBe("outside_worktree");
    expect(action("git -c remote.origin.url='ext::rm -rf /other' ls-remote")).toBe(
      "outside_worktree",
    );
    expect(
      action(
        "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url GIT_CONFIG_VALUE_0='ext::rm -rf /other' git fetch",
      ),
    ).toBe("outside_worktree");
    expect(action("GIT_CONFIG_PARAMETERS='remote.origin.url=ext::rm -rf /other' git fetch")).toBe(
      "outside_worktree",
    );
    // A safe ext:: command stays safe when set through config.
    expect(action("git -c remote.origin.url='ext::cat README.md' fetch")).toBeNull();
  });

  it("judges GIT_SSH like GIT_SSH_COMMAND", () => {
    expect(action("GIT_SSH='rm -rf /other' git ls-remote ssh://h/r")).toBe("outside_worktree");
    expect(action("GIT_SSH_COMMAND='rm -rf /other' git fetch")).toBe("outside_worktree");
    expect(action("GIT_SSH=./x git ls-remote ssh://h/r")).toBeNull();
  });
});

describe("git long-option prefixes", () => {
  it("reads the unambiguous prefixes git accepts", () => {
    expect(action("git branch --del --forc b")).toBe("git_destructive");
    expect(action("git tag --del v1")).toBe("git_destructive");
    expect(action("git config --glob user.name x")).toBe("outside_worktree");
    expect(action("git config --sys core.autocrlf true")).toBe("outside_worktree");
  });

  it("keeps plain deletes and reads safe", () => {
    expect(action("git branch --del tmp/spike")).toBeNull();
    expect(action("git tag --lis v1")).toBeNull();
    expect(action("git config --glob --get user.name")).toBeNull();
  });
});
