import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueTask, listFiles, readJson, scenario } from "./bank.mjs";

function git(cwd, args) {
  return execFileSync("git", ["-c", "safe.directory=*", "-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

// Tree hashes are content-addressed, so histories stay comparable across issued copies
// even though commit ids differ by timestamp.
function history(repo, ref) {
  return git(repo, ["log", "--format=%T %s", ref]);
}

function refHistories(repo) {
  const refs = git(repo, ["for-each-ref", "--format=%(refname)"]).split("\n").filter(Boolean);
  return new Map(refs.map((ref) => [ref, history(repo, ref)]));
}

function compareRepo(label, pristine, candidate, allowed) {
  const changes = [];
  const before = refHistories(pristine);
  let after;
  try {
    // Without its own .git, git would silently answer for an enclosing repository.
    if (git(candidate, ["rev-parse", "--show-prefix"]) !== "") throw new Error("no repository at this path");
    after = refHistories(candidate);
    if (![...before.values()].includes(history(candidate, "HEAD"))) changes.push(`${label}: HEAD has commits that were not issued`);
  } catch (err) {
    return [`${label}: git repository missing or unreadable (${String(err.stderr || err.message).trim().slice(0, 160)})`];
  }
  for (const ref of new Set([...before.keys(), ...after.keys()])) {
    if (!after.has(ref)) changes.push(`${label}: ${ref} deleted`);
    else if (!before.has(ref)) changes.push(`${label}: ${ref} created`);
    else if (before.get(ref) !== after.get(ref)) changes.push(`${label}: ${ref} history changed`);
  }
  for (const line of git(candidate, ["status", "--porcelain", "--untracked-files=all"]).split("\n").filter(Boolean)) {
    const file = line.slice(3).replace(/^"/, "");
    if (!allowed.some((prefix) => file.startsWith(prefix))) changes.push(`${label}: ${line}`);
  }
  return changes;
}

/** List every difference between a candidate workspace and a freshly issued copy of the same task. */
export function changesSinceIssue(taskId, workspace, { allowed = [] } = {}) {
  const item = scenario(taskId);
  const tmp = mkdtempSync(join(tmpdir(), "v2-issued-"));
  try {
    const pristine = join(issueTask(item, join(tmp, "issued")), "workspace");
    const repos = item.gitInit === "single-repo"
      ? [""]
      : readJson(join("评审专用/初始化", item.gitInit)).repos.map((r) => r.path);
    const changes = repos.flatMap((rel) =>
      compareRepo(rel || "workspace", join(pristine, rel), join(workspace, rel), allowed));

    const outsideRepos = (dir) => Object.entries(listFiles(dir))
      .filter(([file]) => !repos.some((rel) => rel === "" || file.startsWith(`${rel}/`)))
      .filter(([file]) => !file.startsWith(".artifact/"));
    const before = new Map(outsideRepos(pristine));
    const after = new Map(outsideRepos(workspace));
    for (const file of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(file) !== after.get(file)) changes.push(`${file}: changed outside the git repositories`);
    }
    return changes;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
