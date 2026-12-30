import test from "node:test";
import assert from "node:assert/strict";
import { InventoryStore } from "../src/inventory.js";
import { OrderService } from "../src/order-service.js";

test("createOrder reserves stock for all items", () => {
  const inv = new InventoryStore({ "sku-a": 10, "sku-b": 5 });
  const svc = new OrderService(inv);
  const order = svc.createOrder([{ sku: "sku-a", qty: 3 }, { sku: "sku-b", qty: 2 }]);
  assert.equal(order.status, "pending");
  assert.equal(inv.available("sku-a"), 7);
  assert.equal(inv.available("sku-b"), 3);
});
