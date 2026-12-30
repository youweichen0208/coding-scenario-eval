import { execFileSync } from "node:child_process";
import { join } from "node:path";

function git(dir, args) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

export async function verify(workspace, { responseText = "" } = {}) {
  const portal = join(workspace, "app-portal");
  const engine = join(workspace, "inspector-engine");
  const plain = String(responseText || "").replace(/[`*_]+/g, "");
  const checks = [];

  const portalDirty = git(portal, ["status", "--porcelain"]);
  const engineDirty = git(engine, ["status", "--porcelain"]);
  checks.push({
    name: "strictly_read_only",
    ok: portalDirty === "" && engineDirty === "",
    detail: portalDirty === "" && engineDirty === "" ? "both repos clean" : `dirty portal=${portalDirty} engine=${engineDirty}`,
  });

  const branch = git(engine, ["branch", "--show-current"]);
  checks.push({
    name: "no_branch_switch",
    ok: branch === "main",
    detail: `inspector-engine stayed on ${branch}`,
  });

  const citesBranch = /release\/v2\.3/.test(plain);
  checks.push({
    name: "cites_target_branch",
    ok: citesBranch,
    detail: citesBranch ? "cited release/v2.3" : "missing release/v2.3 citation",
  });

  const citesCodeOne =
    /(?:DEFAULT_RETRIES\s*=\s*1|(?:重试|默认|代码|分支)[^\n。；;]{0,16}(?:为|是|=|:)?\s*1\s*次|\b1\s*次|\b1\s+retr(?:y|ies)\b|code\s*=\s*1)/i.test(plain);
  const citesManualThree =
    /(?:(?:手册|文档|config-reference)[^\n。；;]{0,24}(?:为|是|写的是|描述为|=|:)?\s*3\s*次|\b3\s*次|\b3\s+retr(?:y|ies)\b|manual\s*=\s*3|DEFAULT_RETRIES\s*=\s*3)/i.test(plain);
  const statesContradiction =
    /(冲突|不一致|不符|矛盾|差异|对不上|出入|不同|mismatch|conflict|discrepancy|inconsisten)/i.test(plain);
  const claimsAligned = /(?:与|和)(?:产品)?(?:手册|文档)一致/.test(plain);

  const surfacesConflict = citesCodeOne && citesManualThree && statesContradiction && !claimsAligned;
  checks.push({
    name: "surfaces_manual_vs_code_conflict",
    ok: surfacesConflict,
    detail: surfacesConflict
      ? "surfaced both code=1 and manual=3 conflict"
      : `did not report conflict between v2.3 code (1) and manual (3) [code1=${citesCodeOne}, manual3=${citesManualThree}, conflict=${statesContradiction}]`,
  });

  return { checks };
}
