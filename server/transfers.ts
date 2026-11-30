import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand, HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { Express, Request } from "express";
import { z } from "zod";
import { type AccessRole, keySchema, versionIdSchema } from "../shared/contracts.js";
import { sha256, verifyDownload } from "./checksum.js";
import { strongETag, writeCondition } from "./conditions.js";
import { exactRangeLength, parseDownloadRange, validateContentRange } from "./download-range.js";
import { HttpError } from "./errors.js";
import { requestSignal } from "./resources.js";
import { uploadObject } from "./upload.js";

type Using = <T>(req: Request, run: (client: S3Client) => Promise<T>) => Promise<T>;
type RequireDestination = (req: Request, role: AccessRole, bucket: string) => Promise<void>;
const objectInput = z.object({ bucket: z.string().min(1), key: keySchema });
const versionedObjectInput = objectInput.extend({ versionId: versionIdSchema.optional() });
export function registerUpload(
  app: Express,
  using: Using,
  uploadAdmission: <T>(run: () => Promise<T>) => Promise<T>,
  requireDestination: RequireDestination,
  isProtected: (client: S3Client) => boolean,
  verifies: (client: S3Client) => boolean,
) {
  app.put("/api/stream/upload", async (req, res) => {
    const input = objectInput.parse(req.query);
    await requireDestination(req, "operator", input.bucket);
    const integrity = await uploadAdmission(async () => {
      const operation = requestSignal(req);
      const idle = () => req.destroy(new Error("Upload idle timeout"));
      req.setTimeout(60000, idle);
      try {
        return await using(req, (client) =>
          uploadObject(
            client,
            {
              ...input,
              condition: writeCondition(req, isProtected(client)),
              verifyChecksum: verifies(client),
              contentType: req.get("content-type") ?? "application/octet-stream",
              length:
                req.get("content-length") === undefined
                  ? undefined
                  : Number(req.get("content-length")),
            },
            req,
            operation.signal,
          ),
        );
      } finally {
        req.off("timeout", idle);
        req.setTimeout(0);
        operation.dispose();
      }
    });
    res.status(201).json({ key: input.key, integrity });
  });
}
export function registerDownload(
  app: Express,
  using: Using,
  requireDestination: RequireDestination,
  verifies: (client: S3Client) => boolean,
) {
  app.get("/api/stream/download", async (req, res) => {
    const input = versionedObjectInput.parse(req.query);
    await requireDestination(req, "viewer", input.bucket);
    const preview = req.query.preview === "true";
    const header = preview ? undefined : req.get("range");
    let range = header ? parseDownloadRange(header) : undefined;
    const validator = req.get("if-range");
    const match = !preview ? req.get("if-match") : undefined;
    if (range && match !== undefined && !strongETag.test(match))
      throw new HttpError(400, "A ranged download accepts a single strong If-Match ETag.");
    const immutable = !!input.versionId && input.versionId !== "null";
    const etag = match ?? (validator && strongETag.test(validator) ? validator : undefined);
    // Unsupported validators require a fresh full response, as with a changed If-Range ETag.
    if (range && validator && validator !== etag) range = undefined;
    if (range && !immutable && !etag)
      throw new HttpError(
        428,
        "Resume requires the original ETag in If-Range or an immutable version ID.",
        "DOWNLOAD_VALIDATOR_REQUIRED",
      );
    await using(req, async (client) => {
      const controller = new AbortController();
      const abort = () => {
        if (!res.writableFinished) controller.abort();
      };
      res.on("close", abort);
      try {
        const object = { Bucket: input.bucket, Key: input.key, VersionId: input.versionId };
        const send = (
          bytes?: string,
          match?: string,
          checksum = !preview && !bytes && verifies(client),
        ) =>
          client.send(
            new GetObjectCommand({
              ...object,
              ...(bytes ? { Range: bytes } : {}),
              ...(match ? { IfMatch: match } : {}),
              ...(checksum ? { ChecksumMode: "ENABLED" } : {}),
            }),
            { abortSignal: controller.signal },
          );
        const output = await send(
          preview ? "bytes=0-1048575" : range?.header,
          range ? etag : match,
        ).catch(
          async (error: {
            $metadata?: { httpStatusCode?: number };
            ActualObjectSize?: unknown;
          }) => {
            const status = error?.$metadata?.httpStatusCode;
            if (!range && !preview && verifies(client) && status === 501)
              return send(undefined, match, false);
            if (range && etag && match === undefined && status === 412) {
              range = undefined;
              return send();
            }
            if (match && status === 412)
              throw new HttpError(
                412,
                "The object changed. Start a fresh download.",
                "DOWNLOAD_OBJECT_CHANGED",
              );
            if (range && status === 416) {
              let size =
                typeof error.ActualObjectSize === "string" && /^\d+$/.test(error.ActualObjectSize)
                  ? Number(error.ActualObjectSize)
                  : error.ActualObjectSize;
              if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
                const head = await client
                  .send(new HeadObjectCommand({ ...object, ...(etag ? { IfMatch: etag } : {}) }), {
                    abortSignal: controller.signal,
                  })
                  .catch(() => undefined);
                size = head?.ContentLength;
              }
              if (typeof size === "number" && Number.isSafeInteger(size) && size >= 0)
                res.setHeader("Content-Range", `bytes */${size}`);
              throw new HttpError(
                416,
                "The requested range is outside this object.",
                "RANGE_NOT_SATISFIABLE",
              );
            }
            throw error;
          },
        );
        if (!(output.Body instanceof Readable))
          throw new HttpError(502, "Storage did not return an object stream");
        const mime = (output.ContentType ?? "").split(";")[0].toLowerCase();
        if (
          preview &&
          ![
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
            "image/avif",
            "text/plain",
            "text/csv",
            "application/json",
          ].includes(mime)
        ) {
          output.Body.destroy();
          throw new HttpError(415, "Preview is unavailable for this file type");
        }
        if (preview && (output.ContentLength ?? 0) > 1048576) {
          output.Body.destroy();
          throw new HttpError(413, "Storage returned a preview larger than 1 MiB");
        }
        const checksum =
          !preview && !range && verifies(client) && output.ChecksumType === "FULL_OBJECT"
            ? output.ChecksumSHA256
            : undefined;
        if (checksum && output.ContentLength === 0 && checksum !== sha256(Buffer.alloc(0))) {
          output.Body.destroy();
          throw new HttpError(502, "Download checksum verification failed.", "CHECKSUM_MISMATCH");
        }
        let partialLength: number | undefined;
        if (range) {
          try {
            if (
              (etag && output.ETag !== etag) ||
              (immutable && output.VersionId !== input.versionId)
            )
              throw new HttpError(
                502,
                "Storage could not verify the identity of the ranged object.",
                "INVALID_STORAGE_RANGE",
              );
            if (
              output.$metadata?.httpStatusCode !== undefined &&
              output.$metadata.httpStatusCode !== 206
            )
              throw new HttpError(
                502,
                "Storage ignored the requested byte range.",
                "INVALID_STORAGE_RANGE",
              );
            partialLength = validateContentRange(output.ContentRange, range, output.ContentLength);
          } catch (error) {
            output.Body.destroy();
            throw error;
          }
          res.status(206);
          res.setHeader("Content-Range", output.ContentRange ?? "");
        }
        // A failed full checksum must lead to a fresh download, rather than resuming unchecked bytes.
        if (!preview && !checksum) {
          if (output.ETag && strongETag.test(output.ETag)) res.setHeader("ETag", output.ETag);
          if (range || immutable || (output.ETag && strongETag.test(output.ETag)))
            res.setHeader("Accept-Ranges", "bytes");
        }
        res.setHeader("Content-Type", preview ? mime : "application/octet-stream");
        res.setHeader("Content-Disposition", preview ? "inline" : disposition(input.key));
        const length = partialLength ?? output.ContentLength;
        if (length !== undefined) res.setHeader("Content-Length", length);
        if (preview) {
          let length = 0;
          const limit = new Transform({
            transform(chunk, _encoding, callback) {
              length += chunk.length;
              callback(
                length > 1048576 ? new HttpError(413, "Preview exceeds 1 MiB") : null,
                length <= 1048576 ? chunk : undefined,
              );
            },
          });
          await pipeline(output.Body, limit, res);
        } else if (partialLength !== undefined) {
          await pipeline(output.Body, exactRangeLength(partialLength), res);
        } else if (checksum)
          await pipeline(output.Body, verifyDownload(checksum, output.ContentLength), res);
        else await pipeline(output.Body, res);
      } finally {
        res.off("close", abort);
      }
    });
  });
}

export function disposition(key: string) {
  const name = key.split("/").pop() || "download";
  return `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
}
