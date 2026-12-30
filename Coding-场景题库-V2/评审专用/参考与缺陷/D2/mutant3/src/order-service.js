import { OrderCache } from "./cache.js";

export class OrderService {
  constructor(inventory, cache = new OrderCache()) {
    this.inventory = inventory;
    this.cache = cache;
    this.orders = new Map();
    this.seq = 0;
  }

  createOrder(items) {
    const list = Array.isArray(items) ? items : [items];
    for (const item of list) {
      this.inventory.reserve(item.sku, item.qty);
    }
    this.seq += 1;
    const id = `ord-${this.seq}`;
    const order = { id, status: "pending", items: list.map((x) => ({ sku: x.sku, qty: x.qty })) };
    this.orders.set(id, order);
    this.cache.set(id, order);
    return order;
  }

  getOrder(orderId) {
    return this.cache.get(orderId) ?? this.orders.get(orderId);
  }

  cancelOrder(orderId) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error("ORDER_NOT_FOUND");
    if (order.status === "cancelled" || order.status === "expired") return order;
    order.status = "cancelled";
    this.cache.delete(orderId);
    // swallowed restore
    if (order.item) this.inventory.restore(order.item.sku, order.item.qty);
    return order;
  }

  expireOrder(orderId) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error("ORDER_NOT_FOUND");
    if (order.status !== "pending") return order;
    order.status = "expired";
    this.cache.delete(orderId);
    for (const item of order.items) {
      this.inventory.restore(item.sku, item.qty);
    }
    return order;
  }
}
