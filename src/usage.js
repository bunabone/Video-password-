// Free-plan usage math (pure, so it can be tested on its own).

export const GiB = 1024 ** 3;
const R2_CLASS_B = new Set([
  "GetObject", "HeadObject", "HeadBucket", "UsageSummary",
  "GetBucketEncryption", "GetBucketLocation", "GetBucketCors", "GetBucketLifecycleConfiguration",
]);
const R2_FREE_OPS = new Set(["DeleteObject", "DeleteObjects", "DeleteBucket", "AbortMultipartUpload"]);

// Turns the analytics response into "used / free limit" items (account-wide, as Cloudflare bills them).
export function buildUsageItems(a) {
  const sum = (rows, f) => (rows || []).reduce((t, r) => t + (f(r) || 0), 0);
  const latestPer = (rows, key) => {
    const seen = new Map();
    for (const r of rows || []) if (!seen.has(r.dimensions[key])) seen.set(r.dimensions[key], r); // rows are newest first
    return [...seen.values()];
  };
  const r2Ops = { a: 0, b: 0 };
  for (const r of a.r2o || []) {
    const t = r.dimensions.actionType;
    if (R2_FREE_OPS.has(t)) continue;
    r2Ops[R2_CLASS_B.has(t) ? "b" : "a"] += r.sum.requests;
  }
  const kv = {};
  for (const r of a.kv || []) kv[r.dimensions.actionType] = (kv[r.dimensions.actionType] || 0) + r.sum.requests;
  return [
    { id: "workers", used: sum(a.workers, (r) => r.sum.requests), limit: 100000, unit: "count", period: "day", over: "stops" },
    { id: "r2Storage", used: sum(latestPer(a.r2s, "bucketName"), (r) => r.max.payloadSize + r.max.metadataSize), limit: 10 * GiB, unit: "bytes", period: "now", over: "charges" },
    { id: "r2B", used: r2Ops.b, limit: 10000000, unit: "count", period: "month", over: "charges" },
    { id: "r2A", used: r2Ops.a, limit: 1000000, unit: "count", period: "month", over: "charges" },
    { id: "kvWrite", used: kv.write || 0, limit: 1000, unit: "count", period: "day", over: "stops" },
    { id: "d1Write", used: sum(a.d1, (r) => r.sum.rowsWritten), limit: 100000, unit: "count", period: "day", over: "stops" },
    { id: "kvRead", used: kv.read || 0, limit: 100000, unit: "count", period: "day", over: "stops" },
    { id: "kvList", used: kv.list || 0, limit: 1000, unit: "count", period: "day", over: "stops" },
    { id: "d1Read", used: sum(a.d1, (r) => r.sum.rowsRead), limit: 5000000, unit: "count", period: "day", over: "stops" },
    { id: "d1Storage", used: sum(latestPer(a.d1s, "databaseId"), (r) => r.max.databaseSizeBytes), limit: 5 * GiB, unit: "bytes", period: "now", over: "stops" },
  ];
}

