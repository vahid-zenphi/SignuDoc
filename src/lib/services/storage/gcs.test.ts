import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";

import { ServiceConfigurationError } from "../service-config.ts";
import { resolveStorageDriver, supportsDirectUploads } from "./driver.ts";
import {
  createGcsStorageService,
  type GcsBucketClient,
  type GcsFileClient,
  openStream,
  readGcsBucketName,
} from "./gcs.ts";
import { StorageObjectNotFoundError } from "./types.ts";

type StoredObject = { body: Buffer; contentType: string; generation: number };

function httpError(status: number, shape: "code" | "response" = "code") {
  const error = new Error(`HTTP ${String(status)}`);

  return shape === "code"
    ? Object.assign(error, { code: status })
    : Object.assign(error, { response: { status } });
}

// An in-memory stand-in for a GCS bucket. It keeps generations as GCS
// does: every write makes a new one, a read pinned to a generation that is
// no longer live is a 404, and ifGenerationMatch: 0 refuses to write over
// an object that is there with 412.
function createFakeBucket() {
  const objects = new Map<string, StoredObject>();
  const calls: Array<{ method: string; name: string; options?: unknown }> = [];
  let nextGeneration = 1;
  let beforeRead: (() => void) | null = null;
  let failWith: { method: string; error: Error } | null = null;

  function failIfAsked(method: string) {
    if (failWith?.method === method) {
      throw failWith.error;
    }
  }

  function live(name: string, generation?: number | string): StoredObject {
    const object = objects.get(name);

    if (
      !object ||
      (generation !== undefined && Number(generation) !== object.generation)
    ) {
      throw httpError(404);
    }

    return object;
  }

  const bucket: GcsBucketClient = {
    file(name, fileOptions) {
      const generation = fileOptions?.generation;
      const file: GcsFileClient = {
        createReadStream(options) {
          calls.push({ method: "createReadStream", name, options });

          // As the real client does: nothing is asked of GCS until the
          // stream is first read, and a generation that is gone by then is
          // reported later, as an error on the stream, never thrown here.
          let requested = false;

          return new Readable({
            read() {
              if (requested) {
                return;
              }

              requested = true;
              setImmediate(() => {
                beforeRead?.();
                beforeRead = null;

                if (failWith?.method === "createReadStream") {
                  this.destroy(failWith.error);
                  return;
                }

                let object: StoredObject;

                try {
                  object = live(name, generation);
                } catch (error) {
                  this.destroy(error as Error);
                  return;
                }

                // In two chunks, so a stream is read past its first one.
                const middle = Math.ceil(object.body.byteLength / 2);

                this.push(object.body.subarray(0, middle));
                this.push(object.body.subarray(middle));
                this.push(null);
              });
            },
          });
        },
        async delete(options) {
          calls.push({ method: "delete", name, options });
          failIfAsked("delete");

          if (!objects.delete(name) && !options.ignoreNotFound) {
            throw httpError(404);
          }

          return [{}];
        },
        async download(options) {
          calls.push({ method: "download", name, options });
          beforeRead?.();
          beforeRead = null;

          return [Buffer.from(live(name, generation).body)];
        },
        async getMetadata() {
          calls.push({ method: "getMetadata", name });
          failIfAsked("getMetadata");
          const object = live(name, generation);

          return [
            {
              contentType: object.contentType,
              etag: `etag-${String(object.generation)}`,
              generation: String(object.generation),
              size: String(object.body.byteLength),
            },
          ];
        },
        async save(data, options) {
          calls.push({ method: "save", name, options });
          failIfAsked("save");

          if (
            options.preconditionOpts?.ifGenerationMatch === 0 &&
            objects.has(name)
          ) {
            throw httpError(412);
          }

          objects.set(name, {
            body: Buffer.from(data),
            contentType: options.contentType,
            generation: nextGeneration++,
          });
        },
      };

      return file;
    },
  };

  return {
    bucket,
    calls,
    objects,
    /** Runs once, just before the next download: to replace the object mid-read. */
    onNextRead(callback: () => void) {
      beforeRead = callback;
    },
    failNext(method: string, error: Error) {
      failWith = { error, method };
    },
  };
}

const env = { GCS_BUCKET: "zenphi-sign-test" };

function service(fake = createFakeBucket()) {
  return {
    fake,
    storage: createGcsStorageService({ bucket: fake.bucket, env }),
  };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new TextDecoder().decode(
    new Uint8Array(await new Response(stream).arrayBuffer()),
  );
}

test("GCS_BUCKET picks the gcs driver, and it never offers direct uploads", () => {
  assert.equal(resolveStorageDriver({ GCS_BUCKET: "files" }), "gcs");
  assert.equal(
    resolveStorageDriver({ GCS_BUCKET: "files", STORAGE_DRIVER: "gcs" }),
    "gcs",
  );
  assert.equal(supportsDirectUploads({ GCS_BUCKET: "files" }), false);
  assert.equal(resolveStorageDriver({}), "local");
});

test("an explicit STORAGE_DRIVER wins over GCS_BUCKET", () => {
  assert.equal(
    resolveStorageDriver({ GCS_BUCKET: "files", STORAGE_DRIVER: "local" }),
    "local",
  );
  assert.equal(
    resolveStorageDriver({
      BLOB_READ_WRITE_TOKEN: "token",
      GCS_BUCKET: "files",
      STORAGE_DRIVER: "blob",
    }),
    "blob",
  );
});

test("a Blob store and a GCS bucket together, with no driver named, are refused", () => {
  assert.throws(
    () =>
      resolveStorageDriver({
        BLOB_READ_WRITE_TOKEN: "token",
        GCS_BUCKET: "f1",
      }),
    /Set STORAGE_DRIVER to "blob" or "gcs"/,
  );
  assert.throws(
    () => resolveStorageDriver({ GCS_BUCKET: "files", VERCEL: "1" }),
    /Set STORAGE_DRIVER/,
  );
});

test("an unknown STORAGE_DRIVER names all three drivers", () => {
  assert.throws(
    () => resolveStorageDriver({ STORAGE_DRIVER: "s3" }),
    /Use "blob", "gcs" or "local"/,
  );
});

test("the gcs driver needs a valid bucket name", () => {
  assert.throws(
    () =>
      createGcsStorageService({ bucket: createFakeBucket().bucket, env: {} }),
    ServiceConfigurationError,
  );
  assert.throws(
    () => readGcsBucketName({ GCS_BUCKET: "gs://zenphi-files" }),
    /bucket name only/,
  );
  assert.throws(
    () => readGcsBucketName({ GCS_BUCKET: "zenphi-files/documents" }),
    /bucket name only/,
  );
  assert.throws(
    () => readGcsBucketName({ GCS_BUCKET: "Zenphi_Files" }),
    /not a valid bucket name/,
  );
  assert.equal(
    readGcsBucketName({ GCS_BUCKET: " zenphi-files " }),
    "zenphi-files",
  );
});

test("an object put is read back whole, with its content type and length", async () => {
  const { fake, storage } = service();
  const ref = await storage.putObject({
    body: new TextEncoder().encode("%PDF-1.7 hello"),
    contentType: "application/pdf",
    key: "/envelopes/e1/source.pdf",
  });

  assert.deepEqual(ref, {
    bucketName: "zenphi-sign-test",
    key: "envelopes/e1/source.pdf",
  });

  const object = await storage.getObject("envelopes/e1/source.pdf");

  assert.equal(new TextDecoder().decode(object.body), "%PDF-1.7 hello");
  assert.equal(object.contentType, "application/pdf");
  assert.equal(object.contentLength, 14);

  const head = await storage.headObject("envelopes/e1/source.pdf");

  assert.equal(head.exists, true);
  assert.equal(head.contentLength, 14);
  assert.equal(head.contentType, "application/pdf");

  const streamed = await storage.getObjectStream("envelopes/e1/source.pdf");

  assert.equal(streamed.contentLength, 14);
  assert.equal(await readAll(streamed.stream), "%PDF-1.7 hello");

  // One request per write, checked end to end, and never anything that
  // could make an object public: the fake has no ACL methods to call.
  const save = fake.calls.find((call) => call.method === "save");

  assert.deepEqual(save?.options, {
    contentType: "application/pdf",
    resumable: false,
    validation: "crc32c",
  });
  assert.ok(
    fake.calls
      .filter(
        (call) =>
          call.method === "download" || call.method === "createReadStream",
      )
      .every(
        (call) =>
          (call.options as { validation?: string }).validation === "crc32c",
      ),
  );
});

test("a write without keepExisting replaces what is there", async () => {
  const { storage } = service();

  await storage.putObject({
    body: Buffer.from("one"),
    contentType: "text/plain",
    key: "k",
  });
  await storage.putObject({
    body: Buffer.from("two"),
    contentType: "text/plain",
    key: "k",
  });

  assert.equal(
    new TextDecoder().decode((await storage.getObject("k")).body),
    "two",
  );
});

test("keepExisting leaves the first object and asks GCS to enforce it", async () => {
  const { fake, storage } = service();

  await storage.putObject({
    body: Buffer.from("first"),
    contentType: "text/plain",
    key: "certificates/c1.pdf",
    keepExisting: true,
  });
  await storage.putObject({
    body: Buffer.from("second"),
    contentType: "text/plain",
    key: "certificates/c1.pdf",
    keepExisting: true,
  });

  assert.equal(
    new TextDecoder().decode(
      (await storage.getObject("certificates/c1.pdf")).body,
    ),
    "first",
  );
  assert.ok(
    fake.calls
      .filter((call) => call.method === "save")
      .every(
        (call) =>
          (call.options as { preconditionOpts?: unknown }).preconditionOpts !==
          undefined,
      ),
  );
});

test("of two keepExisting writers that arrive together, exactly one is kept", async () => {
  const { storage } = service();

  await Promise.all(
    ["a", "b", "c"].map((body) =>
      storage.putObject({
        body: Buffer.from(body),
        contentType: "text/plain",
        key: "race",
        keepExisting: true,
      }),
    ),
  );

  assert.ok(
    ["a", "b", "c"].includes(
      new TextDecoder().decode((await storage.getObject("race")).body),
    ),
  );
});

test("a 412 is only accepted for keepExisting writes", async () => {
  const { fake, storage } = service();

  fake.failNext("save", httpError(412));

  await assert.rejects(
    storage.putObject({
      body: Buffer.from("x"),
      contentType: "text/plain",
      key: "k",
    }),
    /HTTP 412/,
  );
});

test("a failed write is reported, not swallowed", async () => {
  const { fake, storage } = service();

  fake.failNext("save", httpError(403));

  await assert.rejects(
    storage.putObject({
      body: Buffer.from("x"),
      contentType: "text/plain",
      key: "k",
      keepExisting: true,
    }),
    /HTTP 403/,
  );
});

test("a missing object is not found, and deleting it is fine", async () => {
  const { fake, storage } = service();

  await assert.rejects(
    storage.getObject("missing"),
    StorageObjectNotFoundError,
  );
  await assert.rejects(
    storage.getObjectStream("missing"),
    StorageObjectNotFoundError,
  );
  assert.deepEqual(await storage.headObject("missing"), {
    bucketName: "zenphi-sign-test",
    exists: false,
    key: "missing",
  });

  await storage.deleteObject("missing");

  assert.deepEqual(
    fake.calls.find((call) => call.method === "delete")?.options,
    { ignoreNotFound: true },
  );
});

test("a deleted object is gone", async () => {
  const { storage } = service();

  await storage.putObject({
    body: Buffer.from("x"),
    contentType: "text/plain",
    key: "k",
  });
  await storage.deleteObject("k");

  assert.equal((await storage.headObject("k")).exists, false);
});

test("an access error is not mistaken for a missing object", async () => {
  const { fake, storage } = service();

  await storage.putObject({
    body: Buffer.from("x"),
    contentType: "text/plain",
    key: "k",
  });
  fake.failNext("getMetadata", httpError(403, "response"));

  await assert.rejects(storage.headObject("k"), /HTTP 403/);
});

test("a read pins the generation, so bytes and metadata always match", async () => {
  const { fake, storage } = service();

  await storage.putObject({
    body: Buffer.from("short"),
    contentType: "text/plain",
    key: "k",
  });

  // The object is written again between reading its metadata and its bytes.
  fake.onNextRead(() => {
    fake.objects.set("k", {
      body: Buffer.from("a longer replacement"),
      contentType: "application/pdf",
      generation: 99,
    });
  });

  const object = await storage.getObject("k");

  assert.equal(new TextDecoder().decode(object.body), "a longer replacement");
  assert.equal(object.contentType, "application/pdf");
  assert.equal(object.contentLength, object.body.byteLength);
});

test("a stream whose object is replaced before GCS answers is opened again, with a matching length", async () => {
  const { fake, storage } = service();

  await storage.putObject({
    body: Buffer.from("short"),
    contentType: "text/plain",
    key: "signed.pdf",
  });

  // Written again after its metadata was read, before the media request:
  // the pinned generation is gone, which GCS reports on the stream.
  fake.onNextRead(() => {
    fake.objects.set("signed.pdf", {
      body: Buffer.from("%PDF-1.7 a longer replacement"),
      contentType: "application/pdf",
      generation: 99,
    });
  });

  const streamed = await storage.getObjectStream("signed.pdf");

  assert.equal(streamed.contentType, "application/pdf");
  assert.equal(streamed.contentLength, 29);
  assert.equal(await readAll(streamed.stream), "%PDF-1.7 a longer replacement");
  // One stream for the generation that was gone, and one that worked.
  assert.equal(
    fake.calls.filter((call) => call.method === "createReadStream").length,
    2,
  );
});

test("a stream whose object is deleted before GCS answers is not found, before any response", async () => {
  const { fake, storage } = service();

  await storage.putObject({
    body: Buffer.from("%PDF-1.7"),
    contentType: "application/pdf",
    key: "signed.pdf",
  });
  fake.onNextRead(() => {
    fake.objects.delete("signed.pdf");
  });

  await assert.rejects(
    storage.getObjectStream("signed.pdf"),
    StorageObjectNotFoundError,
  );
});

test("an error opening a stream is reported, not turned into not found", async () => {
  const { fake, storage } = service();

  await storage.putObject({
    body: Buffer.from("%PDF-1.7"),
    contentType: "application/pdf",
    key: "signed.pdf",
  });
  fake.failNext("createReadStream", httpError(403));

  await assert.rejects(storage.getObjectStream("signed.pdf"), /HTTP 403/);
});

test("an empty object streams as empty", async () => {
  const { storage } = service();

  await storage.putObject({
    body: new Uint8Array(),
    contentType: "application/octet-stream",
    key: "empty",
  });

  const streamed = await storage.getObjectStream("empty");

  assert.equal(streamed.contentLength, 0);
  assert.equal(await readAll(streamed.stream), "");
});

test("cancelling a stream stops the GCS read", async () => {
  const { storage } = service();

  await storage.putObject({
    body: Buffer.from("%PDF-1.7 some bytes"),
    contentType: "application/pdf",
    key: "signed.pdf",
  });

  const streamed = await storage.getObjectStream("signed.pdf");
  const reader = streamed.stream.getReader();

  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  assert.equal((await reader.read()).done, true);
});

/** A source that gives one chunk, then never another: a stalled download. */
function stalledSource(options: { closesSlowly?: boolean } = {}) {
  let sent = false;

  return new Readable({
    read() {
      if (!sent) {
        sent = true;
        this.push(Buffer.from("%PDF-1.7 first chunk"));
      }
    },
    ...(options.closesSlowly
      ? {
          // A socket that never finishes closing.
          destroy() {},
        }
      : {}),
  });
}

/** Resolves with "settled" or "timed out", so a hang fails the test instead of the run. */
async function settlesWithin(promise: Promise<unknown>, milliseconds = 500) {
  return Promise.race([
    promise.then(() => "settled"),
    new Promise((resolve) => {
      setTimeout(() => resolve("timed out"), milliseconds).unref();
    }),
  ]);
}

// Each case twice: cancelled at once, and cancelled after one turn of the
// event loop, once the adapter's own read of the source is really waiting.
// The second is the one that hung (reported in review, reproduced on Node
// 24.18): with a source slow to close, cancel waited on iterator cleanup.
for (const closesSlowly of [false, true]) {
  for (const afterATurn of [false, true]) {
    test(`cancelling while a read waits on a stalled download closes the GCS read${closesSlowly ? ", even one slow to close" : ""}${afterATurn ? ", once the read is under way" : ""}`, async () => {
      const source = stalledSource({ closesSlowly });
      const reader = (await openStream(source)).getReader();

      assert.equal((await reader.read()).done, false);

      // The second read waits for bytes that never come.
      const waiting = reader.read();

      if (afterATurn) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }

      assert.equal(await settlesWithin(reader.cancel()), "settled");
      assert.equal(source.destroyed, true);
      // The waiting read ends rather than hanging on.
      assert.equal(await settlesWithin(waiting), "settled");
    });
  }
}

test("keys are normalized and paths that climb out are refused", async () => {
  const { storage } = service();

  await assert.rejects(
    storage.getObject("../secret"),
    /Storage key is invalid/,
  );
  await assert.rejects(
    storage.putObject({
      body: Buffer.from("x"),
      contentType: "text/plain",
      key: "a//b",
    }),
    /Storage key is invalid/,
  );
  assert.equal(
    (
      await storage.putObject({
        body: Buffer.from("x"),
        contentType: "text/plain",
        key: "a\\b",
      })
    ).key,
    "a/b",
  );
});
