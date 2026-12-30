import test from "node:test";
import assert from "node:assert/strict";
import { calculateInvoice } from "../src/index.js";

test("sums line items without coupon", () => {
  const total = calculateInvoice([{ unitCents: 1200, qty: 2 }, { unitCents: 500 }]);
  assert.equal(total, 2900);
});
