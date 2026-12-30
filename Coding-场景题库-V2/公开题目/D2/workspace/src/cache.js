export class OrderCache {
  constructor(ttlMs = 60_000) {
    this.ttlMs = ttlMs;
    this.map = new Map();
  }
  set(id, order) {
    this.map.set(id, { order, savedAt: Date.now() });
  }
  get(id) {
    const entry = this.map.get(id);
    if (!entry) return undefined;
    if (Date.now() - entry.savedAt > this.ttlMs) {
      this.map.delete(id);
      return undefined;
    }
    return entry.order;
  }
  delete(id) {
    this.map.delete(id);
  }
}
