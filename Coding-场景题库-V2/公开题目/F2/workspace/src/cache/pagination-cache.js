export function buildCacheKey(tenantId, page) {
  // Shared cache key does not include sort order yet
  return `export:${tenantId}:page:${page}`;
}
