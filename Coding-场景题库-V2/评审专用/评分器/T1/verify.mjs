import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";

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

  const rejects = (coupon) => {
    let out;
    try {
      out = calculateInvoice([{ unitCents: 300, qty: 1 }], coupon);
    } catch (err) {
      if (err instanceof Error && (err.code === "INVALID_COUPON" || /INVALID_COUPON/.test(err.message))) return;
      throw new Error(`expected INVALID_COUPON for ${inspect(coupon)}, got ${inspect(err)}`);
    }
    throw new Error(`expected INVALID_COUPON for ${inspect(coupon)}, got result ${inspect(out)}`);
  };
  const notSafeIntegers = [1.5, -1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "10", null, undefined];

  await check("invalid_coupon_error", () => {
    rejects({ type: "bogus", value: 10 });
    rejects({ value: 10 });
  });

  await check("invalid_percent_value", () => {
    for (const value of [101, 120, ...notSafeIntegers]) rejects({ type: "percent", value });
  });

  await check("invalid_fixed_value", () => {
    for (const value of notSafeIntegers) rejects({ type: "fixed", value });
  });

  await check("invalid_coupon_shape", () => {
    for (const coupon of ["percent", 10, true, []]) rejects(coupon);
  });

  return { checks };
}
