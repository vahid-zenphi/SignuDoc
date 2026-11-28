// How long a GCS bucket keeps a document after the app deletes it.
//
// When the app deletes a file (a deleted envelope, a signer data erasure,
// the retention job), the driver deletes the live object. Two bucket
// settings can still keep a copy:
//
// - Object Versioning turns the deleted object into a noncurrent version,
//   kept until a lifecycle rule deletes it, or forever without one.
// - Soft delete keeps any deleted object, a noncurrent version included,
//   restorable for its retention duration (7 days on a new bucket unless
//   set otherwise).
//
// This module reads the bucket's configured policy. It works out when a
// deleted document becomes eligible for permanent deletion under that
// policy: the noncurrent-version expiry plus the soft-delete duration.
// That is a policy figure, not an erasure date. GCS runs lifecycle actions
// asynchronously and gives no deadline for them, so a version can outlive
// the day it became eligible. Nothing here proves when a document is
// actually gone. Used by scripts/check-gcs-bucket.ts.

const SECONDS_PER_DAY = 24 * 60 * 60;

/** The parts of a bucket's metadata that decide retention. */
export type GcsRetentionMetadata = {
  lifecycle?: {
    rule?: Array<{
      action?: { type?: string };
      condition?: {
        age?: number;
        daysSinceNoncurrentTime?: number;
        isLive?: boolean;
      };
    }>;
  };
  softDeletePolicy?: { retentionDurationSeconds?: number | string };
  versioning?: { enabled?: boolean };
};

export type GcsRetentionCheck = {
  detail: string;
  name: string;
  passed: boolean;
};

export type GcsRetention = {
  checks: GcsRetentionCheck[];
  /**
   * Days after its deletion that the configured policy makes a document
   * eligible for permanent deletion, or null when the policy never does.
   * Not a guaranteed erasure date: lifecycle deletion is asynchronous.
   */
  policyRetentionDays: number | null;
  /** Days until a noncurrent version is eligible for deletion, 0 without versioning, null for never. */
  noncurrentDays: number | null;
  softDeleteDays: number;
};

function isDayCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The days after which a lifecycle rule deletes noncurrent versions, or
 * null when no rule does. Only Delete rules whose conditions are among
 * `age`, `daysSinceNoncurrentTime` and `isLive` are counted, and only when
 * they are limited to noncurrent versions (`isLive: false`, or a
 * `daysSinceNoncurrentTime`, which only a noncurrent version has).
 *
 * GCS acts on a rule only once **all** its conditions hold, so a rule's
 * days are the largest of its time conditions, not the smallest. `age`
 * counts from when the object was made, which is never after it became
 * noncurrent, so `age: 365` with `daysSinceNoncurrentTime: 1` can keep a
 * document made and deleted on the same day for 365 days. Taking the
 * largest is an upper bound for every version. Between rules, the
 * shortest wins, since any one of them deletes the version.
 */
export function noncurrentExpiryDays(
  metadata: GcsRetentionMetadata,
): number | null {
  let shortest: number | null = null;

  for (const rule of metadata.lifecycle?.rule ?? []) {
    if (rule.action?.type !== "Delete" || !rule.condition) {
      continue;
    }

    const { age, daysSinceNoncurrentTime, isLive } = rule.condition;
    const otherConditions = Object.keys(rule.condition).filter(
      (name) => !["age", "daysSinceNoncurrentTime", "isLive"].includes(name),
    );

    // A rule narrowed by anything else (a prefix, a storage class, a
    // date, a number of newer versions) does not reach every deleted
    // document in a bounded time, so it is not counted.
    if (otherConditions.length > 0 || isLive === true) {
      continue;
    }

    // A rule that could also match live objects is not a rule for
    // deleted documents (an `age`-only rule would delete live ones).
    if (daysSinceNoncurrentTime === undefined && isLive !== false) {
      continue;
    }

    if (
      (age !== undefined && !isDayCount(age)) ||
      (daysSinceNoncurrentTime !== undefined &&
        !isDayCount(daysSinceNoncurrentTime))
    ) {
      continue;
    }

    const days = Math.max(age ?? 0, daysSinceNoncurrentTime ?? 0);

    if (shortest === null || days < shortest) {
      shortest = days;
    }
  }

  return shortest;
}

function softDeleteDays(metadata: GcsRetentionMetadata): number {
  const seconds = Number(metadata.softDeletePolicy?.retentionDurationSeconds);

  return Number.isFinite(seconds) && seconds > 0
    ? Math.ceil(seconds / SECONDS_PER_DAY)
    : 0;
}

function days(value: number): string {
  return `${String(value)} day${value === 1 ? "" : "s"}`;
}

/**
 * Checks the bucket's configured policy against `maxDays`, the longest the
 * policy may keep a deleted document before it is eligible for permanent
 * deletion. Without `maxDays`, only a policy that never deletes fails; the
 * figures are reported for the operator to compare with the chosen backup
 * retention. Passing checks the configuration, not actual erasure times.
 */
export function assessGcsRetention(
  metadata: GcsRetentionMetadata,
  maxDays?: number,
): GcsRetention {
  const versioned = metadata.versioning?.enabled === true;
  const noncurrentDays = versioned ? noncurrentExpiryDays(metadata) : 0;
  const softDays = softDeleteDays(metadata);
  const policyRetentionDays =
    noncurrentDays === null ? null : noncurrentDays + softDays;
  const checks: GcsRetentionCheck[] = [];

  checks.push(
    versioned
      ? {
          detail:
            noncurrentDays === null
              ? "Object Versioning is on and no lifecycle rule deletes noncurrent versions, so deleted documents are kept forever"
              : `noncurrent versions become eligible for deletion after ${days(noncurrentDays)}`,
          name: "deleted documents do not stay as versions forever",
          passed: noncurrentDays !== null,
        }
      : {
          detail: "Object Versioning is off",
          name: "deleted documents do not stay as versions forever",
          passed: true,
        },
  );

  if (maxDays === undefined) {
    checks.push({
      detail:
        policyRetentionDays === null
          ? "the policy never deletes them"
          : `eligible after ${days(policyRetentionDays)} (soft delete ${days(softDays)}); actual deletion is asynchronous. Set GCS_MAX_RETENTION_DAYS to check the policy against a limit`,
      name: "the policy makes deleted documents eligible for permanent deletion",
      passed: policyRetentionDays !== null,
    });
  } else {
    checks.push({
      detail:
        policyRetentionDays === null
          ? `the policy never deletes them, over the ${days(maxDays)} allowed`
          : `eligible after ${days(policyRetentionDays)} (versions ${days(noncurrentDays ?? 0)}, soft delete ${days(softDays)}), at most ${days(maxDays)} allowed by the policy limit; actual deletion is asynchronous`,
      name: "the configured policy is within GCS_MAX_RETENTION_DAYS",
      passed: policyRetentionDays !== null && policyRetentionDays <= maxDays,
    });
  }

  return {
    checks,
    policyRetentionDays,
    noncurrentDays,
    softDeleteDays: softDays,
  };
}

/** GCS_MAX_RETENTION_DAYS, checked: a whole number of days, or undefined when unset. */
export function readMaxRetentionDays(
  value: string | undefined,
): number | undefined {
  const trimmed = value?.trim();

  if (!trimmed) {
    return undefined;
  }

  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `GCS_MAX_RETENTION_DAYS must be a whole number of days, not "${trimmed}".`,
    );
  }

  return Number(trimmed);
}
