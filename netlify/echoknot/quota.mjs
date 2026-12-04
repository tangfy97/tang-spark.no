// enrich: quick fills (meaning, example). full: full entries (grammar, phrases, origin).
// practice: recall exercises. check: sentence checks. Both are Premium only.
// speak: natural-voice readings that weren't cached yet; free gets a few for the paywall's preview.
// Keep in step with the app's AILimits.
export const LIMITS = {
  free: { enrich: 30, full: 5, echo: 10, practice: 0, check: 0, speak: 5 },
  premium: { enrich: 200, full: 200, echo: 30, practice: 30, check: 100, speak: 400 },
};

export const QUOTA_KINDS = ["enrich", "full", "echo", "practice", "check", "speak"];

/**
 * The user's local calendar day. An unknown time zone falls back to UTC. Because every
 * zone is within a day of UTC, a client lying about its zone gains at most one extra day.
 */
export const localDay = (nowMs, timeZone) => {
  const format = (zone) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" })
      .format(new Date(nowMs));
  if (typeof timeZone === "string" && timeZone.length > 0 && timeZone.length <= 64) {
    try {
      return format(timeZone);
    } catch {
      // fall through
    }
  }
  return format("UTC");
};

const quotaKey = (uid, day) => `quota/${uid}/${day}`;

const usageFrom = (data) =>
  Object.fromEntries(QUOTA_KINDS.map((kind) => [kind, Math.max(0, Number(data?.[kind]) || 0)]));

export const describeQuota = (usage, tier) => {
  const limits = LIMITS[tier];
  const bucket = (kind) => ({ used: usage[kind], limit: limits[kind], remaining: Math.max(0, limits[kind] - usage[kind]) });
  return Object.fromEntries([["tier", tier], ...QUOTA_KINDS.map((kind) => [kind, bucket(kind)])]);
};

export const readUsage = async (store, uid, day) => {
  const existing = await store.getWithMetadata(quotaKey(uid, day), { type: "json", consistency: "strong" });
  return usageFrom(existing?.data);
};

/**
 * Compare-and-swap update of one day's usage. `change` returns the next usage, or null to
 * leave it as it is. Returns { applied, usage }.
 */
const updateUsage = async (store, uid, day, change, attempts = 6) => {
  const key = quotaKey(uid, day);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const existing = await store.getWithMetadata(key, { type: "json", consistency: "strong" });
    const usage = usageFrom(existing?.data);
    const next = change(usage);
    if (next === null) return { applied: false, usage };
    const write = existing
      ? await store.setJSON(key, next, { onlyIfMatch: existing.etag })
      : await store.setJSON(key, next, { onlyIfNew: true });
    if (write.modified) return { applied: true, usage: next };
  }
  throw new Error("quota_contention");
};

/** Takes one credit if any are left. */
export const reserveCredit = async (store, uid, day, kind, tier) => {
  const limit = LIMITS[tier][kind];
  const { applied, usage } = await updateUsage(store, uid, day, (usage) =>
    usage[kind] >= limit ? null : { ...usage, [kind]: usage[kind] + 1 },
  );
  return { ok: applied, usage };
};

/** Gives a credit back after the AI call failed. */
export const refundCredit = async (store, uid, day, kind) => {
  const { usage } = await updateUsage(store, uid, day, (usage) =>
    usage[kind] === 0 ? null : { ...usage, [kind]: usage[kind] - 1 },
  );
  return usage;
};
