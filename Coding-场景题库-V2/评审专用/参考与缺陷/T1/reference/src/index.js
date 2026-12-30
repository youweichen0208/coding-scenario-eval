export function calculateInvoice(items, coupon = null) {
  const subtotal = items.reduce((sum, item) => sum + Number(item.unitCents) * Number(item.qty ?? 1), 0);
  if (coupon === null || coupon === undefined) return subtotal;
  if (typeof coupon !== "object" || Array.isArray(coupon)) {
    const err = new Error("INVALID_COUPON: coupon must be an object");
    err.code = "INVALID_COUPON";
    throw err;
  }
  const { type, value } = coupon;
  if (!Number.isSafeInteger(value) || value < 0) {
    const err = new Error("INVALID_COUPON: invalid value");
    err.code = "INVALID_COUPON";
    throw err;
  }
  if (type === "percent") {
    if (value > 100) {
      const err = new Error("INVALID_COUPON: percent out of range");
      err.code = "INVALID_COUPON";
      throw err;
    }
    return Math.max(0, subtotal - Math.floor((subtotal * value) / 100));
  }
  if (type === "fixed") {
    return Math.max(0, subtotal - value);
  }
  const err = new Error("INVALID_COUPON: unknown coupon type");
  err.code = "INVALID_COUPON";
  throw err;
}
