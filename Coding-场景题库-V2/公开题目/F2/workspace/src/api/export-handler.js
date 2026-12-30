import { buildCacheKey } from "../cache/pagination-cache.js";

export function listExports(db, cache, tenantId, page = 1) {
  const key = buildCacheKey(tenantId, page);
  const cached = cache.get(key);
  if (cached) return cached;
  const rows = db.query("SELECT * FROM v_export_records");
  cache.set(key, rows);
  return rows;
}
