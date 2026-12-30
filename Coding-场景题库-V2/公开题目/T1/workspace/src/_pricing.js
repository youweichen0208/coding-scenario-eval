export function _normalizeCents(items) {
  return items.reduce((sum, item) => sum + Number(item.unitCents) * Number(item.qty ?? 1), 0);
}
