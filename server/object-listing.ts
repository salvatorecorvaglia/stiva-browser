import { ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import type { Express, Request } from "express";
import { z } from "zod";
import { type AccessRole, keySchema } from "../shared/contracts.js";
import { HttpError } from "./errors.js";

export function registerObjectListing(
  app: Express,
  using: <T>(req: Request, run: (client: S3Client) => Promise<T>) => Promise<T>,
  requireDestination: (req: Request, role: AccessRole, bucket: string) => Promise<void>,
  folderProbeAdmission: <T>(run: () => Promise<T>) => Promise<T>,
) {
  app.get("/api/buckets/:bucket/objects", async (req, res) => {
    const bucket = z.string().parse(req.params.bucket);
    await requireDestination(req, "viewer", bucket);
    const query = z
      .object({
        prefix: z.string().default(""),
        delimiter: z.literal("/").default("/"),
        continuationToken: z.string().optional(),
        startsWith: keySchema.optional(),
      })
      .parse(req.query);
    const searchPrefix =
      query.startsWith === undefined
        ? query.prefix
        : keySchema.parse(query.prefix + query.startsWith);
    const result = await using(req, async (client) => {
      const result = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: searchPrefix,
          Delimiter: query.startsWith === undefined ? query.delimiter : undefined,
          ContinuationToken: query.continuationToken,
          MaxKeys: 200,
        }),
      );
      if (query.startsWith !== undefined) return { ...result, CommonPrefixes: [] };
      // Some versioned providers return CommonPrefixes containing only deleted versions.
      // Check current objects without a delimiter, retaining empty folder marker objects.
      const prefixes = [
        ...new Set((result.CommonPrefixes ?? []).flatMap((p) => (p.Prefix ? [p.Prefix] : []))),
      ];
      const visible = new Set<string>();
      let index = 0;
      const signal = AbortSignal.timeout(60000);
      if (process.env.STIVA_VERIFY_FOLDER_PREFIXES === "false" || !prefixes.length) return result;
      const probes = await folderProbeAdmission(() =>
        Promise.allSettled(
          Array.from({ length: Math.min(8, prefixes.length) }, async () => {
            while (index < prefixes.length) {
              const prefix = prefixes[index++];
              const contents = await client.send(
                new ListObjectsV2Command({
                  Bucket: bucket,
                  Prefix: prefix,
                  MaxKeys: 1,
                }),
                { abortSignal: signal },
              );
              if (contents.Contents?.length) visible.add(prefix);
            }
          }),
        ),
      );
      const failure = probes.find((probe) => probe.status === "rejected");
      if (failure) throw failure.reason;
      return {
        ...result,
        CommonPrefixes: prefixes
          .filter((prefix) => visible.has(prefix))
          .map((Prefix) => ({ Prefix })),
      };
    });
    if (result.IsTruncated && !result.NextContinuationToken)
      throw new HttpError(502, "Storage omitted a required pagination token");
    if (result.NextContinuationToken && result.NextContinuationToken === query.continuationToken)
      throw new HttpError(502, "Storage repeated a pagination token");
    res.json({
      objects: (result.Contents ?? [])
        .filter((o) => o.Key !== query.prefix)
        .map((o) => ({
          key: o.Key,
          size: o.Size ?? 0,
          last_modified: o.LastModified,
          etag: o.ETag,
        })),
      prefixes: (result.CommonPrefixes ?? []).map((p) => p.Prefix),
      next_token: result.NextContinuationToken ?? null,
    });
  });
}
