#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BANK,
  MAPPING,
  ROOT,
  computeLock,
  issueTask,
  promptText,
  readJson,
  scenario,
  verifyBlinding,
  writeJson,
} from "./bank.mjs";
import { calibrateTask } from "./evaluate_v2.mjs";

const [cmd, arg, out] = process.argv.slice(2);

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
      console.error("Usage: node run.mjs issue <TASK_ID> <dest_dir>");
      process.exit(1);
    }
    const created = issueTask(scenario(arg), out);
    console.log(`Issued ${arg} -> ${created}`);
    break;
  }

  case "plan": {
    const items = arg ? [scenario(arg)] : BANK;
    const plan = items.flatMap((item) => {
      const b = MAPPING.bindings[item.id];
      const p = promptText(item);
      return ["Native", "Skills"].map((arm) => ({
        id: item.id,
        difficulty: `L${item.difficulty}`,
        mode: item.mode,
        arm,
        skills: arm === "Native" ? [] : [b.entry, ...b.dependencies],
        limits: item.limits,
        interactiveAnswerCard: item.answerCard || null,
        message: (arm === "Native" ? "" : `/skill:${b.entry} `) + p,
      }));
    });
    console.log(JSON.stringify(plan, null, 2));
    break;
  }

  case "calibrate": {
    const targets = arg ? [scenario(arg)] : BANK.filter((i) => ["F1", "D2", "S1", "S2", "T1", "T2"].includes(i.id));
    for (const item of targets) {
      const res = calibrateTask(item);
      console.log(item.id, JSON.stringify(res));
    }
    break;
  }

  default:
    console.error("Usage: node run.mjs <check|lock|issue|plan|calibrate> [args]");
    process.exit(1);
}
