import { type EnvSource } from "../../utils/env.ts";

// Which storage the app uses. Kept free of the drivers themselves so the
// request proxy can ask without loading them.

export type StorageDriver = "blob" | "gcs" | "local";

const STORAGE_DRIVERS: readonly StorageDriver[] = ["blob", "gcs", "local"];

/** True when a Vercel Blob store is connected to the project. */
export function hasBlobCredentials(env: EnvSource = process.env): boolean {
  return Boolean(
    env.BLOB_READ_WRITE_TOKEN?.trim() || env.BLOB_STORE_ID?.trim(),
  );
}

/** True when a Google Cloud Storage bucket is named for the app's files. */
export function hasGcsBucket(env: EnvSource = process.env): boolean {
  return Boolean(env.GCS_BUCKET?.trim());
}

/**
 * - "blob": Vercel Blob. Chosen automatically once a Blob store is connected
 *   to the project, and always on Vercel, where there is no disk to keep
 *   files on.
 * - "gcs": a private Google Cloud Storage bucket (GCS_BUCKET). Chosen
 *   automatically when GCS_BUCKET is set and no Blob store is connected.
 * - "local": files on this machine's disk. The default everywhere else.
 *
 * STORAGE_DRIVER overrides the choice. With both a Blob store and a GCS
 * bucket configured and no STORAGE_DRIVER, the choice is refused rather
 * than guessed, so files never land in a store nobody meant.
 */
export function resolveStorageDriver(
  env: EnvSource = process.env,
): StorageDriver {
  const configuredDriver = env.STORAGE_DRIVER?.trim().toLowerCase();

  if (configuredDriver) {
    if ((STORAGE_DRIVERS as readonly string[]).includes(configuredDriver)) {
      return configuredDriver as StorageDriver;
    }

    throw new Error(
      `Unknown STORAGE_DRIVER "${configuredDriver}". Use "blob", "gcs" or "local", or leave it unset.`,
    );
  }

  const blob = hasBlobCredentials(env) || env.VERCEL === "1";

  if (blob && hasGcsBucket(env)) {
    throw new Error(
      'Both a Vercel Blob store and GCS_BUCKET are configured. Set STORAGE_DRIVER to "blob" or "gcs".',
    );
  }

  if (blob) {
    return "blob";
  }

  return hasGcsBucket(env) ? "gcs" : "local";
}

/**
 * True when the browser can send a PDF straight to storage instead of
 * through the app. Vercel caps a request to the app at 4.5 MB, far below the
 * upload limit, so on Vercel Blob this is the only way a larger PDF gets in.
 * GCS does not use it: Cloud Run takes a request of up to 32 MB, which fits
 * the 20 MB upload limit, so PDFs go through the app and its checks.
 */
export function supportsDirectUploads(env: EnvSource = process.env): boolean {
  return resolveStorageDriver(env) === "blob";
}
