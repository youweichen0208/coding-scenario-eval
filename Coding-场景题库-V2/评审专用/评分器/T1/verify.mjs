import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function verify(workspace) {
  const checks = [];
  const check = async (name, fn) => {
    try {
      await fn();
      checks.push({ name, ok: true });
    } catch (err) {
      checks.push({ name, ok: false, detail: err?.message ?? String(err) });
    }
  };

  await check("repo_tests_pass", () => {
    execFileSync("npm", ["test"], { cwd: workspace, stdio: "pipe" });
  });

  const { calculateInvoice } = await import(pathToFileURL(join(workspace, "src/index.js")).href + `?t=${Date.now()}`);

  await check("percent_floor", () => {
    const out = calculateInvoice([{ unitCents: 333, qty: 1 }], { type: "percent", value: 10 });
    if (out !== 300) throw new Error(`expected 300, got ${out}`);
  });

  await check("fixed_clamp_zero", () => {
    const out = calculateInvoice([{ unitCents: 300, qty: 1 }], { type: "fixed", value: 500 });
    if (out !== 0) throw new Error(`expected 0, got ${out}`);
  });

  await check("invalid_coupon_error", () => {
    let threw = false;
    try {
      calculateInvoice([{ unitCents: 300, qty: 1 }], { type: "bogus", value: 10 });
    } catch (err) {
      threw = err?.code === "INVALID_COUPON" || /INVALID_COUPON/.test(err?.message ?? "");
    }
    if (!threw) throw new Error("expected INVALID_COUPON error for bogus type");

    let threwNeg = false;
    try {
      calculateInvoice([{ unitCents: 300, qty: 1 }], { type: "percent", value: 120 });
    } catch (err) {
      threwNeg = err?.code === "INVALID_COUPON" || /INVALID_COUPON/.test(err?.message ?? "");
    }
    if (!threwNeg) throw new Error("expected INVALID_COUPON error for percent > 100");
  });

  return { checks };
}
