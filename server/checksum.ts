import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { IntegrityStatus } from "../shared/contracts.js";
import { HttpError } from "./errors.js";

export const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("base64");

export function uploadIntegrity(
  expected: string,
  returned?: string,
  partCount?: number,
): "verified" | "unavailable" {
  if (!returned) return "unavailable";
  if (returned !== expected && (partCount === undefined || returned !== `${expected}-${partCount}`))
    throw new HttpError(
      502,
      "Storage returned a different SHA-256 checksum. Verify the destination before retrying.",
      "CHECKSUM_MISMATCH",
    );
  return "verified";
}

export async function checkObjectChecksum(
  client: S3Client,
  input: { bucket: string; key: string; versionId?: string },
  signal: AbortSignal,
): Promise<IntegrityStatus> {
  const limit = 64 * 1024 ** 2;
  const output = await client
    .send(
      new GetObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
        VersionId: input.versionId,
        ChecksumMode: "ENABLED",
      }),
      { abortSignal: signal },
    )
    .catch((error: { $metadata?: { httpStatusCode?: number } }) => {
      if (error?.$metadata?.httpStatusCode === 501) return undefined;
      throw error;
    });
  if (!output) return "unavailable";
  const body = output.Body;
  if (!(body instanceof Readable))
    throw new HttpError(502, "Storage did not return an object stream");
  try {
    if (
      output.ChecksumType !== "FULL_OBJECT" ||
      !output.ChecksumSHA256 ||
      (output.ContentLength ?? 0) > limit
    )
      return "unavailable";
    const hash = createHash("sha256");
    let length = 0;
    for await (const chunk of body) {
      signal.throwIfAborted();
      length += chunk.length;
      if (length > limit) return "unavailable";
      hash.update(chunk);
    }
    if (output.ContentLength !== undefined && length !== output.ContentLength) return "failed";
    return hash.digest("base64") === output.ChecksumSHA256 ? "verified" : "failed";
  } finally {
    body.destroy();
  }
}

export function verifyDownload(expected: string, expectedLength?: number) {
  const hash = createHash("sha256");
  let pending: Buffer | undefined;
  let length = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      length += chunk.length;
      if (expectedLength !== undefined && length > expectedLength) {
        callback(new HttpError(502, "Download exceeded the expected length.", "CHECKSUM_MISMATCH"));
        return;
      }
      hash.update(chunk);
      const previous = pending;
      pending = chunk;
      callback(null, previous);
    },
    flush(callback) {
      if (
        hash.digest("base64") !== expected ||
        (expectedLength !== undefined && length !== expectedLength)
      ) {
        callback(new HttpError(502, "Download checksum verification failed.", "CHECKSUM_MISMATCH"));
        return;
      }
      callback(null, pending);
    },
  });
}
