// Checks a Google Cloud Storage bucket before SignuDoc keeps documents in it,
// and runs the storage driver against it end to end.
//
// Usage (with credentials that may read the bucket's settings, such as an
// operator's `gcloud auth application-default login`):
//
//   GCS_BUCKET=zenphi-sign-files node scripts/check-gcs-bucket.ts
//
// It checks that:
// - uniform bucket-level access is on, so no object can carry its own ACL;
// - public access prevention is enforced;
// - no IAM binding grants anything to allUsers or allAuthenticatedUsers;
// - the configured policy eventually makes deleted documents eligible for
//   permanent deletion: with Object Versioning on, a lifecycle rule must
//   delete noncurrent versions. With GCS_MAX_RETENTION_DAYS set, the
//   policy's noncurrent expiry plus soft delete must fit within it. This
//   checks configuration only: GCS runs lifecycle deletes asynchronously,
//   with no deadline (see src/lib/services/storage/gcs-retention.ts);
// - an object written by the driver cannot be fetched without credentials;
// - the driver's writes, reads, streams, keepExisting and deletes behave.
//
// Test objects go under storage-check/<random id>/ and are deleted at the
// end, noncurrent versions included. Soft delete may keep them restorable
// for its duration. Nothing else in the bucket is read or changed. Exits
// non-zero if any check fails.

import { randomUUID } from "node:crypto";

import { Storage } from "@google-cloud/storage";

import {
  createGcsStorageService,
  readGcsBucketName,
} from "../src/lib/services/storage/gcs.ts";
import {
  assessGcsRetention,
  type GcsRetentionMetadata,
  readMaxRetentionDays,
} from "../src/lib/services/storage/gcs-retention.ts";

const PUBLIC_MEMBERS = new Set(["allUsers", "allAuthenticatedUsers"]);

const failures: string[] = [];

function check(name: string, passed: boolean, detail = "") {
  console.log(
    `${passed ? "ok  " : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`,
  );

  if (!passed) {
    failures.push(name);
  }
}

const bucketName = readGcsBucketName();
const maxRetentionDays = readMaxRetentionDays(
  process.env.GCS_MAX_RETENTION_DAYS,
);
const bucket = new Storage().bucket(bucketName);

const [metadata] = await bucket.getMetadata();

check(
  "uniform bucket-level access is on",
  metadata.iamConfiguration?.uniformBucketLevelAccess?.enabled === true,
);
check(
  "public access prevention is enforced",
  metadata.iamConfiguration?.publicAccessPrevention === "enforced",
  String(metadata.iamConfiguration?.publicAccessPrevention ?? "unset"),
);

const [policy] = await bucket.iam.getPolicy({ requestedPolicyVersion: 3 });
const publicBindings = (policy.bindings ?? []).filter((binding) =>
  (binding.members ?? []).some((member: string) => PUBLIC_MEMBERS.has(member)),
);

check(
  "no IAM binding is public",
  publicBindings.length === 0,
  publicBindings.map((binding) => binding.role).join(", "),
);

const retention = assessGcsRetention(
  metadata as GcsRetentionMetadata,
  maxRetentionDays,
);

for (const item of retention.checks) {
  check(item.name, item.passed, item.detail);
}

const storage = createGcsStorageService();
const prefix = `storage-check/${randomUUID()}`;
const key = `${prefix}/object.pdf`;
const body = new TextEncoder().encode(`%PDF-1.7 storage check ${prefix}`);

try {
  await storage.putObject({ body, contentType: "application/pdf", key });

  const head = await storage.headObject(key);

  check("head finds a written object", head.exists);
  check("head gives its length", head.contentLength === body.byteLength);
  check("head gives its content type", head.contentType === "application/pdf");

  const object = await storage.getObject(key);

  check(
    "a read returns the same bytes",
    Buffer.from(object.body).equals(Buffer.from(body)),
  );

  const streamed = await storage.getObjectStream(key);
  const streamedBytes = new Uint8Array(
    await new Response(streamed.stream).arrayBuffer(),
  );

  check(
    "a stream returns the same bytes",
    Buffer.from(streamedBytes).equals(Buffer.from(body)),
  );
  check(
    "a stream's length matches",
    streamed.contentLength === body.byteLength,
  );

  await storage.putObject({
    body: new TextEncoder().encode("replacement"),
    contentType: "text/plain",
    key,
    keepExisting: true,
  });
  check(
    "keepExisting leaves the first object",
    Buffer.from((await storage.getObject(key)).body).equals(Buffer.from(body)),
  );

  const anonymous = await fetch(
    `https://storage.googleapis.com/${bucketName}/${key
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`,
    { redirect: "manual" },
  );

  check(
    "the object cannot be fetched without credentials",
    anonymous.status === 401 || anonymous.status === 403,
    `HTTP ${String(anonymous.status)}`,
  );
  await anonymous.body?.cancel();

  await storage.putObject({
    body: new TextEncoder().encode("replacement"),
    contentType: "text/plain",
    key,
  });
  check(
    "a write without keepExisting replaces it",
    (await storage.headObject(key)).contentType === "text/plain",
  );
} finally {
  await storage.deleteObject(key);
}

check("a deleted object is gone", !(await storage.headObject(key)).exists);

// With versioning, the delete above only made the test object noncurrent.
// The app's own deletes leave such versions to the lifecycle rule checked
// above; the check's test data is removed now.
const [versions] = await bucket.getFiles({
  prefix: `${prefix}/`,
  versions: true,
});

check(
  "a delete leaves no noncurrent copy unless versioning is on",
  versions.length === 0 || metadata.versioning?.enabled === true,
  `${String(versions.length)} noncurrent version(s)`,
);

for (const version of versions) {
  await version.delete({ ignoreNotFound: true });
}

if (failures.length > 0) {
  console.error(`\n${String(failures.length)} check(s) failed.`);
  process.exit(1);
}

console.log(`\nAll checks passed for gs://${bucketName}.`);
