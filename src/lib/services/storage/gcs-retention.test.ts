import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assessGcsRetention,
  noncurrentExpiryDays,
  readMaxRetentionDays,
} from "./gcs-retention.ts";

const SEVEN_DAYS = String(7 * 24 * 60 * 60);

test("without versioning, only soft delete keeps a deleted document", () => {
  const retention = assessGcsRetention({
    softDeletePolicy: { retentionDurationSeconds: SEVEN_DAYS },
  });

  assert.equal(retention.noncurrentDays, 0);
  assert.equal(retention.softDeleteDays, 7);
  assert.equal(retention.policyRetentionDays, 7);
  assert.ok(retention.checks.every((check) => check.passed));
});

test("versioning without a rule for noncurrent versions keeps deleted documents forever", () => {
  const retention = assessGcsRetention({ versioning: { enabled: true } });

  assert.equal(retention.noncurrentDays, null);
  assert.equal(retention.policyRetentionDays, null);
  assert.deepEqual(
    retention.checks.map((check) => check.passed),
    [false, false],
  );
  assert.match(retention.checks[0]!.detail, /kept forever/);
});

test("versioning with a noncurrent expiry adds it to soft delete", () => {
  const retention = assessGcsRetention(
    {
      lifecycle: {
        rule: [
          {
            action: { type: "Delete" },
            condition: { daysSinceNoncurrentTime: 30 },
          },
        ],
      },
      softDeletePolicy: { retentionDurationSeconds: SEVEN_DAYS },
      versioning: { enabled: true },
    },
    40,
  );

  assert.equal(retention.policyRetentionDays, 37);
  assert.ok(retention.checks.every((check) => check.passed));
});

test("a retention longer than allowed fails", () => {
  const retention = assessGcsRetention(
    {
      lifecycle: {
        rule: [
          {
            action: { type: "Delete" },
            condition: { daysSinceNoncurrentTime: 30 },
          },
        ],
      },
      softDeletePolicy: { retentionDurationSeconds: SEVEN_DAYS },
      versioning: { enabled: true },
    },
    30,
  );

  assert.equal(retention.checks[1]!.passed, false);
  assert.match(retention.checks[1]!.detail, /37 days/);
});

test("soft delete alone can exceed the limit", () => {
  const retention = assessGcsRetention(
    { softDeletePolicy: { retentionDurationSeconds: SEVEN_DAYS } },
    0,
  );

  assert.equal(retention.checks[1]!.passed, false);
});

test("soft delete turned off counts as none", () => {
  assert.equal(
    assessGcsRetention({ softDeletePolicy: { retentionDurationSeconds: 0 } }, 0)
      .policyRetentionDays,
    0,
  );
});

test("only Delete rules that reach every noncurrent version count", () => {
  // A rule for live objects, a SetStorageClass rule and a rule narrowed by
  // a prefix do not delete deleted documents.
  assert.equal(
    noncurrentExpiryDays({
      lifecycle: {
        rule: [
          { action: { type: "Delete" }, condition: { age: 5 } },
          {
            action: { type: "SetStorageClass" },
            condition: { daysSinceNoncurrentTime: 1 },
          },
          {
            action: { type: "Delete" },
            condition: { daysSinceNoncurrentTime: 2, isLive: true },
          },
          {
            action: { type: "Delete" },
            condition: {
              daysSinceNoncurrentTime: 3,
              matchesPrefix: ["envelopes/"],
            } as never,
          },
        ],
      },
    }),
    null,
  );
});

test("the shortest of several noncurrent rules wins, and isLive: false with age counts", () => {
  assert.equal(
    noncurrentExpiryDays({
      lifecycle: {
        rule: [
          {
            action: { type: "Delete" },
            condition: { daysSinceNoncurrentTime: 30 },
          },
          { action: { type: "Delete" }, condition: { age: 14, isLive: false } },
        ],
      },
    }),
    14,
  );
});

test("a rule is counted by the largest of its conditions, since GCS needs all of them", () => {
  // The case from review: deleted the day it was made, this document is
  // only deleted once it is 365 days old, not after 1 day noncurrent.
  const metadata = {
    lifecycle: {
      rule: [
        {
          action: { type: "Delete" },
          condition: { age: 365, daysSinceNoncurrentTime: 1 },
        },
      ],
    },
    versioning: { enabled: true },
  };

  assert.equal(noncurrentExpiryDays(metadata), 365);

  const retention = assessGcsRetention(metadata, 7);

  assert.equal(retention.checks[1]!.passed, false);
  assert.match(retention.checks[1]!.detail, /365 days/);
});

test("of several rules, the one that deletes soonest in every case wins", () => {
  assert.equal(
    noncurrentExpiryDays({
      lifecycle: {
        rule: [
          {
            action: { type: "Delete" },
            condition: { age: 365, daysSinceNoncurrentTime: 1 },
          },
          {
            action: { type: "Delete" },
            condition: { daysSinceNoncurrentTime: 30 },
          },
        ],
      },
    }),
    30,
  );
});

test("isLive: false alone deletes noncurrent versions without waiting", () => {
  assert.equal(
    noncurrentExpiryDays({
      lifecycle: {
        rule: [{ action: { type: "Delete" }, condition: { isLive: false } }],
      },
    }),
    0,
  );
});

test("a rule with a day count that is not a whole number is not counted", () => {
  assert.equal(
    noncurrentExpiryDays({
      lifecycle: {
        rule: [
          {
            action: { type: "Delete" },
            condition: { daysSinceNoncurrentTime: -1 },
          },
          {
            action: { type: "Delete" },
            condition: { daysSinceNoncurrentTime: "7" as never },
          },
        ],
      },
    }),
    null,
  );
});

test("GCS_MAX_RETENTION_DAYS is a whole number of days", () => {
  assert.equal(readMaxRetentionDays(undefined), undefined);
  assert.equal(readMaxRetentionDays(" "), undefined);
  assert.equal(readMaxRetentionDays("30"), 30);
  assert.throws(() => readMaxRetentionDays("30d"), /whole number/);
  assert.throws(() => readMaxRetentionDays("-1"), /whole number/);
});
