import { Readable } from "node:stream";

import { Storage } from "@google-cloud/storage";

import { type EnvSource, readEnv } from "../../utils/env.ts";
import { ServiceConfigurationError } from "../service-config.ts";
import {
  normalizeStorageKey,
  type StorageObjectHead,
  StorageObjectNotFoundError,
  type StorageService,
} from "./types.ts";

// Google Cloud Storage, in a private bucket: nothing in it has a public URL,
// and every read goes through the app, which checks who is asking first.
// This driver never sets an object ACL or makes a signed URL. The bucket
// itself should have uniform bucket-level access and public access
// prevention enforced; `node scripts/check-gcs-bucket.ts` checks both.
//
// Credentials come from Application Default Credentials: the service
// account of the Cloud Run service, or GOOGLE_APPLICATION_CREDENTIALS on a
// developer's machine. The service account needs only
// roles/storage.objectUser on this one bucket.

/** The part of one GCS object this driver uses. Replaced by a fake in tests. */
export type GcsFileClient = {
  createReadStream(options: { validation: "crc32c" }): Readable;
  delete(options: { ignoreNotFound: boolean }): Promise<unknown>;
  download(options: { validation: "crc32c" }): Promise<[Buffer]>;
  getMetadata(): Promise<
    [
      {
        contentType?: string;
        etag?: string;
        generation?: number | string;
        size?: number | string;
      },
      ...unknown[],
    ]
  >;
  save(
    data: Buffer,
    options: {
      contentType: string;
      preconditionOpts?: { ifGenerationMatch: number };
      resumable: boolean;
      validation: "crc32c";
    },
  ): Promise<void>;
};

/** The part of a GCS bucket this driver uses. Replaced by a fake in tests. */
export type GcsBucketClient = {
  file(name: string, options?: { generation?: number | string }): GcsFileClient;
};

type CreateGcsStorageServiceOptions = {
  bucket?: GcsBucketClient;
  env?: EnvSource;
};

// Bucket names are 3 to 63 characters of lowercase letters, digits, dashes,
// underscores and dots (up to 222 with dots), starting and ending with a
// letter or digit. A "gs://" prefix or a path is a common slip, so it gets
// its own message.
const BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

/** The bucket named by GCS_BUCKET, checked, or an error that says what is wrong. */
export function readGcsBucketName(env: EnvSource = process.env): string {
  const name = readEnv(env, "GCS_BUCKET");

  if (!name) {
    throw new ServiceConfigurationError("storage", ["GCS_BUCKET"]);
  }

  if (name.startsWith("gs://") || name.includes("/")) {
    throw new Error(
      `GCS_BUCKET must be a bucket name only, such as "zenphi-sign-files", without "gs://" or a path.`,
    );
  }

  if (!BUCKET_NAME_PATTERN.test(name)) {
    throw new Error(`GCS_BUCKET "${name}" is not a valid bucket name.`);
  }

  return name;
}

/** The HTTP status of an error from the GCS client, if it has one. */
function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }

  const candidate = error as {
    code?: unknown;
    response?: { status?: unknown };
    status?: unknown;
  };

  for (const value of [
    candidate.code,
    candidate.status,
    candidate.response?.status,
  ]) {
    if (typeof value === "number") {
      return value;
    }
  }

  return undefined;
}

function isNotFound(error: unknown): boolean {
  return statusOf(error) === 404;
}

function toLength(size: number | string | undefined): number | undefined {
  if (size === undefined) {
    return undefined;
  }

  const length = Number(size);

  return Number.isSafeInteger(length) && length >= 0 ? length : undefined;
}

function asBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) {
    return chunk;
  }

  if (typeof chunk === "string") {
    return Buffer.from(chunk);
  }

  throw new TypeError("A GCS read stream gave a chunk that is not bytes.");
}

/**
 * Reads the first chunk of `readable` (or its end, for an empty object)
 * and only then returns it as a web stream that starts with that chunk. An
 * error before any byte, such as a 404, rejects here, while the caller can
 * still answer properly. An error after that fails the stream itself.
 */
export async function openStream(
  readable: Readable,
): Promise<ReadableStream<Uint8Array>> {
  const iterator = readable[Symbol.asyncIterator]();
  let pending: IteratorResult<unknown> | null;

  try {
    pending = await iterator.next();
  } catch (error) {
    readable.destroy();
    throw error;
  }

  return new ReadableStream<Uint8Array>({
    cancel(reason) {
      // Close the GCS read first, so a client that goes away mid-download
      // never leaves it open, even while a read is still waiting for
      // bytes. The iterator's own cleanup waits for the stream to finish
      // closing, which a socket may never do, so it runs on its own: the
      // cancel does not wait for it, and its outcome is ignored.
      pending = null;
      readable.destroy();
      iterator.return?.(reason).catch(() => {
        // The stream was destroyed on purpose; nothing to report.
      });
    },
    async pull(controller) {
      const result = pending ?? (await iterator.next());

      pending = null;

      if (result.done) {
        controller.close();
        return;
      }

      controller.enqueue(asBytes(result.value));
    },
  });
}

export function createGcsStorageService({
  bucket,
  env = process.env,
}: CreateGcsStorageServiceOptions = {}): StorageService {
  const bucketName = readGcsBucketName(env);
  const client: GcsBucketClient = bucket ?? new Storage().bucket(bucketName);

  async function readMetadata(normalizedKey: string) {
    try {
      const [metadata] = await client.file(normalizedKey).getMetadata();

      return metadata;
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }

      throw error;
    }
  }

  /**
   * Reads one object at the generation its metadata names, so the bytes,
   * content type and length always belong together even when the key is
   * written again meanwhile. A generation replaced between the two calls is
   * read once more from the start.
   */
  async function readPinned<T>(
    key: string,
    read: (
      file: GcsFileClient,
      metadata: NonNullable<Awaited<ReturnType<typeof readMetadata>>>,
      normalizedKey: string,
    ) => Promise<T>,
  ): Promise<T> {
    const normalizedKey = normalizeStorageKey(key);

    for (let attempt = 0; ; attempt += 1) {
      const metadata = await readMetadata(normalizedKey);

      if (!metadata) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }

      const file = client.file(
        normalizedKey,
        metadata.generation === undefined
          ? undefined
          : { generation: metadata.generation },
      );

      try {
        return await read(file, metadata, normalizedKey);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }

        if (attempt >= 1) {
          throw new StorageObjectNotFoundError(normalizedKey);
        }
      }
    }
  }

  async function headObject(key: string): Promise<StorageObjectHead> {
    const normalizedKey = normalizeStorageKey(key);
    const metadata = await readMetadata(normalizedKey);

    if (!metadata) {
      return { bucketName, exists: false, key: normalizedKey };
    }

    return {
      bucketName,
      contentLength: toLength(metadata.size),
      contentType: metadata.contentType,
      etag: metadata.etag,
      exists: true,
      key: normalizedKey,
    };
  }

  return {
    async deleteObject(key) {
      await client
        .file(normalizeStorageKey(key))
        .delete({ ignoreNotFound: true });
    },
    async getObject(key) {
      return readPinned(key, async (file, metadata, normalizedKey) => {
        const [contents] = await file.download({ validation: "crc32c" });
        const body = new Uint8Array(
          contents.buffer,
          contents.byteOffset,
          contents.byteLength,
        );

        return {
          body,
          bucketName,
          contentLength: body.byteLength,
          contentType: metadata.contentType,
          etag: metadata.etag,
          key: normalizedKey,
        };
      });
    },
    async getObjectStream(key) {
      // The metadata read pins the generation, so the length given matches
      // the bytes that follow. The stream is only handed back once GCS has
      // answered the media request with its first bytes: the client
      // library starts that request on the first read and reports a
      // generation that is gone (replaced or deleted since the metadata
      // read) as a stream error, which by then would arrive after a 200 and
      // its Content-Length had gone out. Opened here, it is retried or
      // reported as not found instead.
      return readPinned(key, async (file, metadata, normalizedKey) => ({
        bucketName,
        contentLength: toLength(metadata.size),
        contentType: metadata.contentType,
        key: normalizedKey,
        stream: await openStream(
          file.createReadStream({ validation: "crc32c" }),
        ),
      }));
    },
    headObject,
    async putObject(input) {
      const normalizedKey = normalizeStorageKey(input.key);

      try {
        await client
          .file(normalizedKey)
          .save(
            Buffer.from(
              input.body.buffer,
              input.body.byteOffset,
              input.body.byteLength,
            ),
            {
              contentType: input.contentType,
              // Generation 0 means "only if there is no object yet", which
              // GCS enforces itself: of two writers that arrive together
              // exactly one is kept. It also makes the write safe for the
              // client library to retry.
              ...(input.keepExisting
                ? { preconditionOpts: { ifGenerationMatch: 0 } }
                : {}),
              // Objects here are at most a few tens of MB, so one request is
              // simpler and faster than a resumable session.
              resumable: false,
              validation: "crc32c",
            },
          );
      } catch (error) {
        // 412: an object is already stored here, which is what keepExisting
        // asked for. Any other failure is still a failure.
        if (!input.keepExisting || statusOf(error) !== 412) {
          throw error;
        }
      }

      return { bucketName, key: normalizedKey };
    },
  };
}
