import { ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { type PrefixReport, prefixReportLimits } from "../shared/contracts.js";
import { HttpError } from "./errors.js";

export async function scanPrefix(
  client: S3Client,
  bucket: string,
  prefix: string,
): Promise<PrefixReport> {
  const objects = new Map<string, PrefixReport["objects"][number]>();
  const tokens = new Set<string>();
  const signal = AbortSignal.timeout(prefixReportLimits.seconds * 1000);
  let token: string | undefined;
  let incomplete: PrefixReport["incomplete"] = null;
  for (let page = 0; page < prefixReportLimits.pages; page++) {
    if (signal.aborted) {
      incomplete = "time_limit";
      break;
    }
    try {
      const response = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          MaxKeys: 1000,
          ContinuationToken: token,
        }),
        { abortSignal: signal },
      );
      for (const item of response.Contents ?? []) {
        if (!item.Key?.startsWith(prefix) || objects.has(item.Key)) continue;
        if (objects.size === prefixReportLimits.objects) {
          incomplete = "object_limit";
          break;
        }
        objects.set(item.Key, {
          key: item.Key,
          size:
            item.Size !== undefined && Number.isSafeInteger(item.Size) && item.Size >= 0
              ? item.Size
              : null,
          modified:
            item.LastModified && Number.isFinite(item.LastModified.getTime())
              ? item.LastModified.toISOString()
              : null,
          storageClass: item.StorageClass ?? null,
        });
      }
      if (incomplete || !response.IsTruncated) break;
      token = response.NextContinuationToken;
      if (!token || tokens.has(token))
        throw new HttpError(502, "Storage returned invalid report pagination.");
      tokens.add(token);
      if (objects.size === prefixReportLimits.objects) {
        incomplete = "object_limit";
        break;
      }
      if (page + 1 === prefixReportLimits.pages) incomplete = "page_limit";
    } catch (error) {
      if (!objects.size && !signal.aborted) throw error;
      incomplete = signal.aborted ? "time_limit" : "storage_error";
      break;
    }
  }
  const rows = [...objects.values()];
  return {
    generatedAt: new Date().toISOString(),
    incomplete,
    objects: rows,
    totalBytes: rows.reduce((sum, item) => sum + BigInt(item.size ?? 0), 0n).toString(),
    unknownSizes: rows.filter((item) => item.size === null).length,
  };
}
