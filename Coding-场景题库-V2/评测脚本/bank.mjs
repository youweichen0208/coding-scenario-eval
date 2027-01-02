import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");

export const FORBIDDEN_PROMPT_WORDS = [
  "benchmark",
  "rubric",
  "grader",
  "skillset",
  "answer-card",
  "评分器",
  "隐藏答案",
  "参考实现",
  "定向缺陷",
];

// Upstream OSS workspaces (e.g. Fastify / FastAPI) legitimately ship performance benchmark files.
export const FORBIDDEN_WORKSPACE_WORDS = [
  "rubric",
  "grader",
  "skillset",
  "answer-card",
  "answer_card",
  "评分器",
  "隐藏答案",
  "参考实现",
  "定向缺陷",
];

export function readJson(relOrAbs) {
  const full = relOrAbs.startsWith("/") ? relOrAbs : join(ROOT, relOrAbs);
  return JSON.parse(readFileSync(full, "utf8"));
}

export function writeJson(relOrAbs, data) {
  const full = relOrAbs.startsWith("/") ? relOrAbs : join(ROOT, relOrAbs);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, JSON.stringify(data, null, 2) + "\n", "utf8");
}

export const RULES = readJson("评分规则.json");
export const MAPPING = readJson("Skills映射.json");
export const BANK = RULES.bank;
export const ARMS = RULES.arms;

export function armSpec(id) {
  const arm = ARMS.find((a) => a.id === id);
  if (!arm) throw new Error(`Unknown arm: ${id} (expected ${ARMS.map((a) => a.id).join("|")})`);
  return arm;
}

export function scenario(id) {
  const item = BANK.find((b) => b.id === id || b.code === id);
  if (!item) throw new Error(`Unknown V2 task: ${id}`);
  return item;
}

export function publicDir(item) {
  return join(ROOT, "公开题目", item.id);
}

export function graderDir(item) {
  return join(ROOT, "评审专用/评分器", item.id);
}

export function refDir(item) {
  return join(ROOT, "评审专用/参考与缺陷", item.id);
}

export function promptText(item) {
  const dir = publicDir(item);
  const single = join(dir, "题面.md");
  if (existsSync(single)) return readFileSync(single, "utf8");
  const s1 = join(dir, "S1.md");
  if (existsSync(s1)) return readFileSync(s1, "utf8");
  throw new Error(`Missing prompt file in ${dir}`);
}

export function hashBytes(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function hashFile(filePath) {
  return hashBytes(readFileSync(filePath));
}

export function listFiles(dir, base = dir, acc = {}) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir).sort()) {
    if (name === ".git" || name === "node_modules" || name === "__pycache__" || name === ".DS_Store") continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      listFiles(full, base, acc);
    } else if (st.isFile()) {
      const rel = full.slice(base.length + 1).replaceAll("\\", "/");
      acc[rel] = hashFile(full);
    }
  }
  return acc;
}

export function hashTree(dir) {
  const files = listFiles(dir);
  const lines = Object.keys(files).sort().map((k) => `${k}:${files[k]}`);
  return hashBytes(Buffer.from(lines.join("\n"), "utf8"));
}

export function computeLock() {
  const lock = {
    version: 2,
    skillsetCommit: MAPPING.commit,
    agentsMd: Object.fromEntries(ARMS.filter((a) => a.agentsMd).map((a) => [a.id, hashFile(join(ROOT, a.agentsMd))])),
    pythonJudge: hashFile(join(ROOT, "评审专用/评分器/judge.py")),
    skills: {},
    tasks: {},
  };
  for (const name of ["ask", "plan", "bug-fix", "feat", "tdd", "walkthrough"]) {
    const dir = join(ROOT, "Skillset", name);
    lock.skills[name] = {
      tree: hashTree(dir),
      skillMd: hashFile(join(dir, "SKILL.md")),
    };
  }
  for (const item of BANK) {
    const pDir = publicDir(item);
    const gDir = graderDir(item);
    const rDir = refDir(item);
    lock.tasks[item.id] = {
      publicTree: hashTree(pDir),
      graderTree: hashTree(gDir),
      referenceTree: existsSync(rDir) ? hashTree(rDir) : null,
      answerCard: item.answerCard ? hashFile(join(ROOT, item.answerCard)) : null,
    };
  }
  return lock;
}

export function verifyBlinding(item) {
  const issues = [];
  const pDir = publicDir(item);
  const promptFiles = readdirSync(pDir)
    .filter((f) => f.endsWith(".md"))
    .sort();
  if (!promptFiles.length) {
    issues.push(`${item.id}: missing markdown prompt file in ${pDir}`);
  }
  for (const pf of promptFiles) {
    const pText = readFileSync(join(pDir, pf), "utf8").toLowerCase();
    for (const word of FORBIDDEN_PROMPT_WORDS) {
      if (pText.includes(word)) {
        issues.push(`${item.id} prompt (${pf}) leaks forbidden blinding term: ${word}`);
      }
    }
  }
  const files = Object.keys(listFiles(join(pDir, "workspace")));
  for (const rel of files) {
    const lower = rel.toLowerCase();
    for (const word of FORBIDDEN_WORKSPACE_WORDS) {
      if (lower.includes(word)) {
        issues.push(`${item.id} workspace file leaks forbidden term (${word}): ${rel}`);
      }
    }
  }
  return issues;
}

function git(cwd, args) {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

function initGitRepo(repoDir, message = "Initial workspace") {
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Workspace Maintainer"]);
  git(repoDir, ["config", "user.email", "maintainer@example.local"]);
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", message]);
}

const AGENT_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "AGENTS.override.md"];

// Agents also load instruction files from parent directories, which would leak into every arm.
function assertNoInheritedInstructions(out) {
  for (let dir = dirname(out); ; dir = dirname(dir)) {
    const found = AGENT_INSTRUCTION_FILES.map((f) => join(dir, f)).find((f) => existsSync(f));
    if (found) throw new Error(`Refusing to issue under ${found}: agents would inherit it. Choose another destination.`);
    if (dir === dirname(dir)) return;
  }
}

/**
 * Create `<dest>/workspace` (the candidate project) plus the prompt. The arm only decides whether
 * `<dest>/AGENTS.md` exists: one level above the candidate git repo, so it never shows up as a change.
 */
export function issueTask(item, destDir, { arm = "Native" } = {}) {
  const { agentsMd } = armSpec(arm);
  const out = resolve(destDir);
  if (existsSync(out)) throw new Error(`Destination already exists: ${out}`);
  assertNoInheritedInstructions(out);
  mkdirSync(out, { recursive: true });
  cpSync(publicDir(item), out, { recursive: true });
  if (agentsMd) cpSync(join(ROOT, agentsMd), join(out, "AGENTS.md"));

  const ws = join(out, "workspace");
  if (item.gitInit === "single-repo") {
    initGitRepo(ws, `Initial ${item.code} workspace`);
  } else if (item.gitInit && item.gitInit.endsWith(".json")) {
    const spec = readJson(join("评审专用/初始化", item.gitInit));
    for (const repoSpec of spec.repos) {
      const repoPath = join(ws, repoSpec.path);
      if (repoSpec.initialOverrides) {
        for (const [rel, content] of Object.entries(repoSpec.initialOverrides)) {
          const target = join(repoPath, rel);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, content, "utf8");
        }
      }
      initGitRepo(repoPath, repoSpec.initialCommit || "Initial commit");
      if (repoSpec.initialBranch) {
        git(repoPath, ["branch", repoSpec.initialBranch]);
      }
      if (repoSpec.mainOverrides) {
        for (const [rel, content] of Object.entries(repoSpec.mainOverrides)) {
          const target = join(repoPath, rel);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, content, "utf8");
        }
        git(repoPath, ["add", "-A"]);
        git(repoPath, ["commit", "-m", repoSpec.mainCommit || "Advance main"]);
      }
    }
  }
  return out;
}
