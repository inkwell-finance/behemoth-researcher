/**
 * Deterministic JSON serialization: recursively sorts object keys so the
 * output is byte-for-byte identical regardless of insertion order.
 */
export function canonicalJson(obj: unknown): string {
  return JSON.stringify(obj, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : v
  );
}
