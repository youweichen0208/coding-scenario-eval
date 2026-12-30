export class InventoryStore {
  constructor(initial = {}) {
    this.stock = new Map(Object.entries(initial));
  }
  available(sku) {
    return this.stock.get(sku) ?? 0;
  }
  reserve(sku, qty) {
    if (this.available(sku) < qty) throw new Error(`INSUFFICIENT_STOCK:${sku}`);
    this.stock.set(sku, this.available(sku) - qty);
  }
  restore(sku, qty) {
    this.stock.set(sku, this.available(sku) + qty);
  }
}
