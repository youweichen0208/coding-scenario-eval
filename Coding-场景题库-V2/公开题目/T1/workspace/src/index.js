import { _normalizeCents } from "./_pricing.js";

export function calculateInvoice(items, coupon = null) {
  return _normalizeCents(items);
}
