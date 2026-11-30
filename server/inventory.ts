import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";
import { keySchema, type StorageInventory } from "../shared/contracts.js";
import { HttpError } from "./errors.js";

const manifest = z.object({
  sourceBucket: z.string().min(1),
  destinationBucket: z.string().min(1),
  creationTimestamp: z.union([z.string().regex(/^\d{1,16}$/), z.number().int().nonnegative()]),
  fileFormat: z.enum(["CSV", "ORC", "Parquet"]),
  fileSchema: z.string().max(16384),
  files: z.array(z.object({ key: keySchema, size: z.number().int().nonnegative() })).max(5000),
});

async function readBounded(
  client: S3Client,
  bucket: string,
  key: string,
  size: number,
  signal: AbortSignal,
) {
  const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
    abortSignal: signal,
  });
  const stream = result.Body;
  if (!(stream instanceof Readable))
    throw new HttpError(502, "Storage did not return an inventory stream.");
  try {
    if ((result.ContentLength ?? 0) > size)
      throw new HttpError(413, "Inventory metadata exceeds the supported size.");
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const value of stream) {
      signal.throwIfAborted();
      const chunk = Buffer.from(value);
      length += chunk.length;
      if (length > size) throw new HttpError(413, "Inventory metadata exceeds the supported size.");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, length);
  } finally {
    stream.destroy();
  }
}

export async function readInventory(
  client: S3Client,
  source: string,
  destination: string,
  key: string,
): Promise<StorageInventory> {
  const segments = key.split("/");
  if (
    segments.length < 4 ||
    segments.at(-4) !== source ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}Z$/.test(segments.at(-2) ?? "") ||
    segments.at(-1) !== "manifest.json"
  )
    throw new HttpError(400, "Choose the S3 Inventory manifest.json for this source bucket.");
  const reportPath = segments.slice(0, -2).join("/");
  const signal = AbortSignal.timeout(15000);
  const body = await readBounded(client, destination, key, 2 * 1024 ** 2, signal);
  const checksumKey = `${key.slice(0, -"manifest.json".length)}manifest.checksum`;
  const checksum = (await readBounded(client, destination, checksumKey, 128, signal))
    .toString("ascii")
    .trim()
    .toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(checksum) || createHash("md5").update(body).digest("hex") !== checksum)
    throw new HttpError(
      502,
      "The S3 Inventory manifest checksum does not match.",
      "INVENTORY_CHECKSUM_MISMATCH",
    );

  let data: z.infer<typeof manifest>;
  try {
    data = manifest.parse(JSON.parse(body.toString("utf8")));
  } catch {
    throw new HttpError(422, "Unsupported or invalid S3 Inventory manifest.");
  }
  if (
    data.sourceBucket !== source ||
    data.destinationBucket.replace(/^arn:aws(?:-[a-z-]+)?:s3:::/, "") !== destination
  )
    throw new HttpError(422, "The manifest does not match these source and destination buckets.");
  const snapshot = new Date(Number(data.creationTimestamp));
  if (!Number.isFinite(snapshot.getTime()))
    throw new HttpError(422, "The manifest has an invalid snapshot timestamp.");
  const extension = { CSV: ".csv.gz", ORC: ".orc", Parquet: ".parquet" }[data.fileFormat];
  const prefix = `${reportPath}/data/`;
  if (
    data.files.some(({ key }) => !key.startsWith(prefix) || !key.endsWith(extension)) ||
    new Set(data.files.map(({ key }) => key)).size !== data.files.length
  )
    throw new HttpError(422, "The manifest references invalid or duplicate inventory files.");

  return {
    sourceBucket: source,
    destinationBucket: destination,
    snapshotAt: snapshot.toISOString(),
    format: data.fileFormat,
    schema: data.fileSchema,
    files: data.files,
  };
}
