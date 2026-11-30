import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  type S3Client,
  UploadPartCopyCommand,
} from "@aws-sdk/client-s3";
import { strongETag } from "./conditions.js";
import { HttpError } from "./errors.js";

/** Copy an immutable version into a new current version, without downloading its contents. */
export async function restoreVersion(
  client: S3Client,
  bucket: string,
  key: string,
  versionId: string,
  signal: AbortSignal,
) {
  const { result } = await copyObject(
    client,
    { bucket, key, versionId },
    { bucket, key },
    signal,
    "restore",
  );
  return result;
}

export async function copyObject(
  client: S3Client,
  sourceObject: { bucket: string; key: string; versionId?: string },
  destination: { bucket: string; key: string },
  signal: AbortSignal,
  mode: "copy" | "restore" = "copy",
) {
  const { bucket, key } = destination;
  const sourceInput = {
    Bucket: sourceObject.bucket,
    Key: sourceObject.key,
    VersionId: sourceObject.versionId,
  };
  const metadata = await client.send(new HeadObjectCommand(sourceInput), { abortSignal: signal });
  if (metadata.DeleteMarker)
    throw new HttpError(409, "Delete markers cannot be restored as file contents");
  const source = `${encodeURIComponent(sourceObject.bucket)}/${sourceObject.key.split("/").map(encodeURIComponent).join("/")}${sourceObject.versionId === undefined ? "" : `?versionId=${encodeURIComponent(sourceObject.versionId)}`}`;
  if (mode === "copy" && (!metadata.ETag || !strongETag.test(metadata.ETag)))
    throw new HttpError(502, "Storage omitted a usable source ETag.");
  const encryption =
    mode === "restore"
      ? {
          ServerSideEncryption: metadata.ServerSideEncryption,
          SSEKMSKeyId: metadata.SSEKMSKeyId,
          BucketKeyEnabled: metadata.BucketKeyEnabled,
        }
      : {};
  const condition = mode === "copy" ? { IfNoneMatch: "*" } : {};
  const size = metadata.ContentLength;
  if (size === undefined || !Number.isSafeInteger(size) || size < 0)
    throw new HttpError(502, "Storage returned an invalid object size");
  if (size <= 5 * 1024 ** 3) {
    const result = await client.send(
      new CopyObjectCommand({
        Bucket: bucket,
        Key: key,
        CopySource: source,
        CopySourceIfMatch: metadata.ETag,
        WebsiteRedirectLocation: metadata.WebsiteRedirectLocation,
        ...encryption,
        ...condition,
        MetadataDirective: "COPY",
        TaggingDirective: "COPY",
      }),
      { abortSignal: signal },
    );
    if (mode === "copy" && !result.CopyObjectResult?.ETag)
      throw new HttpError(
        502,
        "Storage did not confirm the copied object. Check the destination before retrying.",
      );
    return { result, sourceETag: metadata.ETag };
  }
  const partSize = Math.max(64 * 1024 ** 2, Math.ceil(size / 10000 / 1024 ** 2) * 1024 ** 2);
  if (partSize > 5 * 1024 ** 3) throw new HttpError(413, "Object exceeds S3 multipart copy limits");
  const tags = await client.send(new GetObjectTaggingCommand(sourceInput), { abortSignal: signal });
  const tagging = new URLSearchParams();
  for (const tag of tags.TagSet ?? []) {
    if (typeof tag.Key !== "string" || typeof tag.Value !== "string")
      throw new HttpError(502, "Storage returned an invalid object tag");
    tagging.append(tag.Key, tag.Value);
  }
  const created = await client.send(
    new CreateMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      ContentType: metadata.ContentType,
      Metadata: metadata.Metadata,
      CacheControl: metadata.CacheControl,
      ContentDisposition: metadata.ContentDisposition,
      ContentEncoding: metadata.ContentEncoding,
      ContentLanguage: metadata.ContentLanguage,
      Expires: metadata.Expires,
      WebsiteRedirectLocation: metadata.WebsiteRedirectLocation,
      ...encryption,
      Tagging: tags.TagSet?.length ? tagging.toString() : undefined,
    }),
    { abortSignal: signal },
  );
  if (!created.UploadId)
    throw new HttpError(502, "Storage did not return a multipart upload identifier");
  const uploadId = created.UploadId;
  let completed = false;
  try {
    const parts: { ETag: string; PartNumber: number }[] = [];
    const count = Math.ceil(size / partSize);
    for (let index = 0; index < count; index += 2) {
      const results = await Promise.allSettled(
        Array.from({ length: Math.min(2, count - index) }, async (_, offset) => {
          const partIndex = index + offset;
          const result = await client.send(
            new UploadPartCopyCommand({
              Bucket: bucket,
              Key: key,
              UploadId: uploadId,
              PartNumber: partIndex + 1,
              CopySource: source,
              CopySourceIfMatch: metadata.ETag,
              CopySourceRange: `bytes=${partIndex * partSize}-${Math.min(size - 1, (partIndex + 1) * partSize - 1)}`,
            }),
            { abortSignal: signal },
          );
          if (!result.CopyPartResult?.ETag)
            throw new HttpError(502, "Storage did not return a copied-part checksum");
          return {
            ETag: result.CopyPartResult.ETag,
            PartNumber: partIndex + 1,
          };
        }),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      for (const result of results) if (result.status === "fulfilled") parts.push(result.value);
    }
    const result = await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        ...condition,
        MultipartUpload: { Parts: parts },
      }),
      { abortSignal: signal },
    );
    completed = true;
    if (mode === "copy" && !result.ETag)
      throw new HttpError(
        502,
        "Storage did not confirm the copied object. Check the destination before retrying.",
      );
    return { result, sourceETag: metadata.ETag };
  } catch (error) {
    if (completed) throw error;
    try {
      await client.send(
        new AbortMultipartUploadCommand({
          Bucket: bucket,
          Key: key,
          UploadId: uploadId,
        }),
        { abortSignal: AbortSignal.timeout(15000) },
      );
    } catch {
      throw new HttpError(
        502,
        `${mode === "restore" ? "Restore" : "Copy"} failed and multipart cleanup could not be confirmed. Inspect incomplete multipart uploads on the S3 server.`,
        "MULTIPART_CLEANUP_FAILED",
      );
    }
    throw error;
  }
}

export async function renameObject(
  client: S3Client,
  bucket: string,
  key: string,
  destinationKey: string,
  signal: AbortSignal,
) {
  const { sourceETag } = await copyObject(
    client,
    { bucket, key },
    { bucket, key: destinationKey },
    signal,
  );
  if (!sourceETag || signal.aborted) return "retained" as const;
  try {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, IfMatch: sourceETag }), {
      abortSignal: signal,
    });
    return "removed" as const;
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
      ?.httpStatusCode;
    if (status === 412 || status === 403 || status === 400 || status === 405)
      return "retained" as const;
    return "unconfirmed" as const;
  }
}
