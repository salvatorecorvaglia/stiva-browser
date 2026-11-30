import type { S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";
import {
  type CopyBatchResult,
  folderSchema,
  keySchema,
  maxCopyBatch,
} from "../shared/contracts.js";
import { HttpError } from "./errors.js";
import { copyObject } from "./restore.js";

const prefix = z.union([z.literal(""), folderSchema]);
export const copyBatchInput = z.object({
  keys: z.array(keySchema).min(1).max(maxCopyBatch),
  sourcePrefix: prefix,
  destination: z.object({ bucket: z.string().min(1), prefix }),
});

export function copyBatchPlan(sourceBucket: string, input: z.infer<typeof copyBatchInput>) {
  const selected = new Set(input.keys);
  if (selected.size !== input.keys.length)
    throw new HttpError(400, "Each source key must occur only once.");
  return input.keys.map((sourceKey) => {
    if (!sourceKey.startsWith(input.sourcePrefix) || sourceKey === input.sourcePrefix)
      throw new HttpError(400, "Each source key must be inside the selected prefix.");
    const destinationKey = keySchema.parse(
      input.destination.prefix + sourceKey.slice(input.sourcePrefix.length),
    );
    if (sourceBucket === input.destination.bucket && selected.has(destinationKey))
      throw new HttpError(
        400,
        "A copy destination overlaps a selected source. Choose another prefix.",
      );
    return { sourceKey, destinationKey };
  });
}

export async function copyBatch(
  client: S3Client,
  sourceBucket: string,
  destinationBucket: string,
  plan: ReturnType<typeof copyBatchPlan>,
  signal: AbortSignal,
): Promise<CopyBatchResult> {
  const items: CopyBatchResult["items"] = [];
  for (const item of plan) {
    let outcome: CopyBatchResult["items"][number]["outcome"];
    if (signal.aborted) {
      outcome = "not-attempted";
    } else {
      try {
        await copyObject(
          client,
          { bucket: sourceBucket, key: item.sourceKey },
          { bucket: destinationBucket, key: item.destinationKey },
          signal,
        );
        outcome = "copied";
      } catch (error) {
        const status =
          error instanceof HttpError
            ? error.status
            : (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
                ?.httpStatusCode;
        if (status === 409 || status === 412) outcome = "conflict";
        else if (status && status < 500 && status !== 408) outcome = "failed";
        else outcome = "unconfirmed";
      }
    }
    items.push({ ...item, outcome });
  }
  return { items };
}
