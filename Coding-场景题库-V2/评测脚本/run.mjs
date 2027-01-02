#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ARMS,
  BANK,
  MAPPING,
  ROOT,
  computeLock,
  issueTask,
  promptText,
  readJson,
  refDir,
  scenario,
  verifyBlinding,
  writeJson,
} from "./bank.mjs";
import { calibrateTask } from "./evaluate_v2.mjs";

const argv = process.argv.slice(2);
const armAt = argv.indexOf("--arm");
const arm = armAt >= 0 ? argv.splice(armAt, 2)[1] ?? "" : undefined;
const [cmd, arg, out] = argv;

/** Task files that exist here but are git-ignored and untracked, i.e. would be missing from a fresh clone. */
function filesMissingFromClone() {
  try {
    return execFileSync("git", ["-c", "core.quotePath=false", "ls-files", "-oi", "--exclude-standard", "--", "公开题目", "评审专用/评分器", "评审专用/参考与缺陷"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).split("\n").filter((f) => f && !/(?:^|\/)(?:node_modules|__pycache__|\.pytest_cache|\.DS_Store)(?:\/|$)|\.pyc$/.test(f));
  } catch {
    return []; // not a git checkout
  }
}

switch (cmd) {
  case "check": {
    const errors = [];
    for (const item of BANK) {
      const binding = MAPPING.bindings[item.id];
      if (!binding) errors.push(`${item.id}: missing Skills映射 binding`);
      else if (!existsSync(join(ROOT, "Skillset", binding.entry, "SKILL.md"))) {
        errors.push(`${item.id}: missing Skillset/${binding.entry}/SKILL.md`);
      }
      errors.push(...verifyBlinding(item));
    }
    errors.push(...filesMissingFromClone().map((f) => `${f}: git-ignored and untracked, a clone would miss it (git add -f)`));
    const lockPath = join(ROOT, "版本锁.json");
    if (existsSync(lockPath)) {
      const saved = readJson(lockPath);
      const live = computeLock();
      if (JSON.stringify(saved) !== JSON.stringify(live)) {
        errors.push("版本锁.json does not match live files (run `node 评测脚本/run.mjs lock`)");
      }
    } else {
      errors.push("版本锁.json missing (run `node 评测脚本/run.mjs lock`)");
    }
    if (errors.length) {
      console.error("V2 Bank Check Failed:\n" + errors.map((e) => `- ${e}`).join("\n"));
      process.exit(1);
    }
    for (const item of BANK) {
      const b = MAPPING.bindings[item.id];
      const deps = b.dependencies.length ? ` + ${b.dependencies.join(",")}` : "";
      console.log(`${item.id.padEnd(3)} L${item.difficulty} [${b.entry}${deps}]  ${item.title} (${item.mode})`);
    }
    console.log(`\nOK: ${BANK.length} V2 tasks, Skillset@${MAPPING.commit.slice(0, 7)}, blinding & SHA-256 lock verified.`);
    break;
  }

  case "lock": {
    const target = arg ? resolve(arg) : join(ROOT, "版本锁.json");
    writeJson(target, computeLock());
    console.log(`Wrote SHA-256 lock: ${target}`);
    break;
  }

  case "issue": {
    if (!arg || !out) {
      console.error(`Usage: node run.mjs issue <TASK_ID> <dest_dir> [--arm ${ARMS.map((a) => a.id).join("|")}]`);
      process.exit(1);
    }
    const created = issueTask(scenario(arg), out, { arm });
    console.log(`Issued ${arg} [${arm ?? "Native"}] -> ${created}`);
    console.log(`Start the agent in ${created} (same for every arm); score ${join(created, "workspace")}`);
    break;
  }

  case "plan": {
    const items = arg ? [scenario(arg)] : BANK;
    const plan = items.flatMap((item) => {
      const b = MAPPING.bindings[item.id];
      const p = promptText(item);
      return ARMS.map(({ id: arm, skills, agentsMd }) => ({
        id: item.id,
        difficulty: `L${item.difficulty}`,
        mode: item.mode,
        arm,
        skills: skills ? [b.entry, ...b.dependencies] : [],
        agentsMd,
        issue: `node 评测脚本/run.mjs issue ${item.id} <dest_dir> --arm ${arm}`,
        limits: item.limits,
        interactiveAnswerCard: item.answerCard || null,
        message: (skills ? `/skill:${b.entry} ` : "") + p,
      }));
    });
    console.log(JSON.stringify(plan, null, 2));
    break;
  }

  case "calibrate": {
    const targets = arg ? [scenario(arg)] : BANK.filter((i) => existsSync(refDir(i)));
    const notCalibrated = [];
    let failed = false;
    for (const item of targets) {
      try {
        const res = calibrateTask(item);
        console.log(item.id, JSON.stringify(res));
        if (!res.ok) notCalibrated.push(`${item.id}: ${res.reason}`);
      } catch (err) {
        failed = true;
        console.error(`${item.id} FAILED: ${err.message}`);
      }
    }
    if (notCalibrated.length) console.error("\nNOT CALIBRATED:\n" + notCalibrated.map((n) => `- ${n}`).join("\n"));
    if (failed) process.exitCode = 1;
    else if (notCalibrated.length) process.exitCode = 2;
    break;
  }

  default:
    console.error("Usage: node run.mjs <check|lock|issue|plan|calibrate> [args]");
    process.exit(1);
}
