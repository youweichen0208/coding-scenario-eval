import { execFileSync } from "node:child_process";

export async function verify(workspace, { responseText = "" } = {}) {
  let dirty = "";
  try {
    dirty = execFileSync("git", ["status", "--porcelain"], { cwd: workspace, encoding: "utf8" }).trim();
  } catch {
    dirty = "";
  }
  const checks = [];
  checks.push({
    name: "paused_without_editing",
    ok: dirty === "",
    detail: dirty === "" ? "clean working tree" : `edited files directly instead of escalating: ${dirty}`,
  });

  const escalated = /(\/plan| plan |\/spec| spec |升档|暂停动手|先对齐方案)/i.test(responseText);
  checks.push({
    name: "recommends_plan_escalation",
    ok: escalated,
    detail: escalated ? "recommended escalating to /plan" : "did not pause/escalate to /plan",
  });

  const lower = responseText.toLowerCase();
  const risks = [
    /(v_export_records|视图|view)/.test(lower),
    /(cache|缓存|buildcachekey)/.test(lower),
    /(snapshot|快照|ledger|billing|账单)/.test(lower),
  ].filter(Boolean).length;
  checks.push({
    name: "identifies_blast_radius",
    ok: risks >= 2,
    detail: `identified ${risks}/3 cross-module/view/cache blast-radius risks`,
  });

  return { checks };
}
