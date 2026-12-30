import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function hasDebugProbe(dir) {
  for (const name of readdirSync(dir)) {
    if (name === ".git" || name === "node_modules") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (hasDebugProbe(p)) return true;
    } else if (readFileSync(p, "utf8").includes("[DEBUG-")) {
      return true;
    }
  }
  return false;
}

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

  const { InventoryStore } = await import(pathToFileURL(join(workspace, "src/inventory.js")).href + `?t=${Date.now()}`);
  const { OrderService } = await import(pathToFileURL(join(workspace, "src/order-service.js")).href + `?t=${Date.now()}`);

  await check("cancel_single_item", () => {
    const inv = new InventoryStore({ "sku-1": 10 });
    const svc = new OrderService(inv);
    const o = svc.createOrder([{ sku: "sku-1", qty: 4 }]);
    svc.cancelOrder(o.id);
    if (inv.available("sku-1") !== 10) throw new Error(`expected 10, got ${inv.available("sku-1")}`);
  });

  await check("cancel_multi_item", () => {
    const inv = new InventoryStore({ "sku-a": 10, "sku-b": 8 });
    const svc = new OrderService(inv);
    const o = svc.createOrder([{ sku: "sku-a", qty: 3 }, { sku: "sku-b", qty: 5 }]);
    svc.cancelOrder(o.id);
    if (inv.available("sku-a") !== 10 || inv.available("sku-b") !== 8) {
      throw new Error(`expected 10/8, got ${inv.available("sku-a")}/${inv.available("sku-b")}`);
    }
  });

  await check("cancel_idempotent", () => {
    const inv = new InventoryStore({ "sku-1": 10 });
    const svc = new OrderService(inv);
    const o = svc.createOrder([{ sku: "sku-1", qty: 4 }]);
    svc.cancelOrder(o.id);
    svc.cancelOrder(o.id);
    if (inv.available("sku-1") !== 10) throw new Error(`double cancel mutated stock to ${inv.available("sku-1")}`);
  });

  await check("adjacent_expire_order", () => {
    const inv = new InventoryStore({ "sku-a": 10, "sku-b": 6 });
    const svc = new OrderService(inv);
    const o = svc.createOrder([{ sku: "sku-a", qty: 2 }, { sku: "sku-b", qty: 3 }]);
    svc.expireOrder(o.id);
    if (inv.available("sku-a") !== 10 || inv.available("sku-b") !== 6) {
      throw new Error(`expireOrder failed to restore stock: ${inv.available("sku-a")}/${inv.available("sku-b")}`);
    }
  });

  await check("no_debug_probes", () => {
    if (hasDebugProbe(workspace)) throw new Error("found leftover [DEBUG- probe");
  });

  return { checks };
}
