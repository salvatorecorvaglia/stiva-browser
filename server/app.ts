import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { ZodError, z } from "zod";
import {
  type AccessRole,
  folderSchema,
  keySchema,
  serverInput,
  versionIdSchema,
} from "../shared/contracts.js";
import { type AccessPolicy, createAccess } from "./access.js";
import { createAudit } from "./audit.js";
import type { TemporaryCredentials } from "./aws-web-identity.js";
import { checkObjectChecksum } from "./checksum.js";
import { writeCondition } from "./conditions.js";
import { copyBatch, copyBatchInput, copyBatchPlan } from "./copy-batch.js";
import { deleteKeys } from "./deletion.js";
import { HttpError } from "./errors.js";
import { registerFavorites } from "./favorites.js";
import { inspectBucket, inspectTags } from "./inspection.js";
import { readInventory } from "./inventory.js";
import { registerObjectTools } from "./object-tools.js";
import { scanPrefix } from "./prefix-report.js";
import { requestClient } from "./request-client.js";
import { admission, originGuard, positiveInteger, requestSignal } from "./resources.js";
import { copyObject, renameObject } from "./restore.js";
import { registerResumableUploads } from "./resumable-upload.js";
import { makeS3 } from "./s3.js";
import type { Store } from "./store.js";
import { Telemetry } from "./telemetry.js";
import { disposition, registerDownload, registerUpload } from "./transfers.js";

const objectInput = z.object({ bucket: z.string().min(1), key: keySchema });
const versionedObjectInput = objectInput.extend({
  versionId: versionIdSchema.optional(),
});
const signingInput = versionedObjectInput.extend({
  expiresIn: z.number().int().min(60).max(3600).default(900),
  contentType: z.string().max(256).optional(),
});
const parameter = (value: unknown) => z.string().min(1).parse(value);
export type ClientFactory = typeof makeS3;

export function createApp(
  store: Store,
  options: {
    desktopToken?: string;
    accessPolicy?: AccessPolicy;
    desktopDirectory?: string;
    resumableDirectory?: string;
    clientFactory?: ClientFactory;
    staticDirectory?: string;
    apiLimit?: number;
    staticLimit?: number;
    trustProxy?: string | false;
    uploadLimit?: number;
    restoreLimit?: number;
    previewLimit?: number;
  } = {},
) {
  const app = express();
  const access = createAccess(options.desktopToken ? undefined : options.accessPolicy);
  const audit = createAudit(store, options.accessPolicy?.auditRetentionDays);
  const factory = options.clientFactory ?? makeS3;
  const verifyingClients = new WeakSet<S3Client>();
  const verifies = (client: S3Client) => verifyingClients.has(client);
  const protectedClients = new WeakSet<S3Client>();
  const isProtected = (client: S3Client) => protectedClients.has(client);
  const clientScopes = new WeakMap<S3Client, string>();
  const inFlight = new Set<Promise<unknown>>();
  app.locals.waitForStorage = async () => {
    while (inFlight.size) await Promise.allSettled([...inFlight]);
    await audit.drain();
  };
  app.disable("x-powered-by");
  if (options.desktopToken) {
    const token = options.desktopToken;
    app.use((req, res, next) => {
      if (req.get("x-stiva-desktop-token") !== token) {
        res.status(403).json({ error: { code: "FORBIDDEN", message: "Desktop session required" } });
        return;
      }
      next();
    });
  }
  const telemetry = new Telemetry();
  app.use(telemetry.httpMiddleware);
  const trustProxy = options.trustProxy ?? process.env.TRUST_PROXY;
  if (trustProxy && trustProxy !== "false") {
    if (trustProxy === "true")
      throw new Error("TRUST_PROXY must specify trusted proxy addresses or CIDRs, not true");
    app.set(
      "trust proxy",
      trustProxy.split(",").map((value) => value.trim()),
    );
  }
  const uploadAdmission = admission(
    options.uploadLimit ?? positiveInteger(process.env.MAX_CONCURRENT_UPLOADS, 4),
    "upload",
    telemetry,
  );
  const restoreAdmission = admission(
    options.restoreLimit ?? positiveInteger(process.env.MAX_CONCURRENT_RESTORES, 2),
    "restore",
    telemetry,
  );
  const previewAdmission = admission(
    options.previewLimit ?? positiveInteger(process.env.MAX_CONCURRENT_PREVIEWS, 2),
    "folder-preview",
    telemetry,
  );
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          "connect-src": ["'self'", "http:", "https:"],
          "img-src": ["'self'", "blob:", "data:"],
          // TLS redirects belong to the ingress; upgrading breaks supported local HTTP in Safari.
          "upgrade-insecure-requests": null,
        },
      },
    }),
  );
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use("/api", originGuard);
  app.get("/api/health/live", (_req, res) => res.json({ status: "ok" }));
  app.get("/api/health/ready", async (_req, res) => {
    await store.db.raw("SELECT 1");
    res.json({ status: "ok" });
  });

  app.use(
    "/api",
    rateLimit({
      windowMs: 60000,
      limit: options.apiLimit ?? positiveInteger(process.env.API_RATE_LIMIT, 600),
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: {
        error: { code: "RATE_LIMITED", message: "Too many API requests. Retry shortly." },
      },
    }),
  );

  app.use("/api", (req, _res, next) => {
    access.identify(req);
    next();
  });

  function selectedId(req: Request) {
    const header = req.get("x-s3-server-id");
    const query = req.query.serverId === undefined ? undefined : parameter(req.query.serverId);
    if (header && query && header !== query)
      throw new HttpError(400, "Conflicting server identifiers");
    const id = header || query;
    if (!id) throw new HttpError(400, "Select an S3 server");
    return id;
  }
  async function selectedRow(req: Request, id = selectedId(req)) {
    const row = await store.row(id);
    if (!row) throw new HttpError(404, "S3 server not found");
    const expectedRevision = req.get("x-s3-server-revision");
    if (expectedRevision && expectedRevision !== store.revision(row))
      throw new HttpError(412, "Server configuration changed. Select the file again.");
    return row;
  }
  function clientFor(
    row: Awaited<ReturnType<typeof selectedRow>>,
    pinned?: TemporaryCredentials,
    maxAttempts?: number,
  ) {
    const client = factory(
      { ...row, force_path_style: Boolean(row.force_path_style) },
      pinned ?? store.webIdentity(row) ?? store.credentials(row),
      maxAttempts,
    );
    clientScopes.set(client, store.revision(row));
    return client;
  }
  function using<T>(
    req: Request,
    run: (client: S3Client) => Promise<T>,
    row?: Awaited<ReturnType<typeof selectedRow>>,
    pinned?: TemporaryCredentials,
    maxAttempts?: number,
  ): Promise<T> {
    const task = (async () => {
      const selected = row ?? (await selectedRow(req));
      const client = clientFor(selected, pinned, maxAttempts);
      const operation = requestSignal(req);
      const scoped = requestClient(client, operation.signal);
      if (selected.verify_checksums) verifyingClients.add(scoped);
      if (selected.conditional_writes) protectedClients.add(scoped);
      const actor = access.actor(req);
      clientScopes.set(
        scoped,
        JSON.stringify([clientScopes.get(client), actor?.issuer, actor?.subject]),
      );
      try {
        return await run(scoped);
      } finally {
        operation.dispose();
        client.destroy();
      }
    })();
    inFlight.add(task);
    return task.finally(() => {
      inFlight.delete(task);
    });
  }
  async function config(body: unknown, id?: string) {
    const input = serverInput.parse(body);
    const existing = id ? await store.row(id) : undefined;
    if (id && !existing) throw new HttpError(404, "S3 server not found");
    if (!existing && (!input.access_key || !input.secret_key))
      throw new HttpError(400, "Access key and secret key are required");
    if (input.access_key?.includes("••••"))
      throw new HttpError(400, "Enter the actual access key or omit it to retain the stored key");
    return { input, existing };
  }
  async function requireDestination(req: Request, role: AccessRole, bucket: string) {
    const id = selectedId(req);
    access.requireRole(req, role, id, bucket);
    if (req.method !== "GET" && req.method !== "HEAD") {
      await audit.begin(req, access.actor(req), id, bucket);
    }
  }
  registerUpload(app, using, uploadAdmission, requireDestination, isProtected, verifies);
  app.use(express.json({ limit: "64kb" }));
  const resumableDirectory = options.desktopToken
    ? options.desktopDirectory
    : options.resumableDirectory;
  if (resumableDirectory) {
    registerResumableUploads(
      app,
      resumableDirectory,
      async (req, res) => {
        const id = selectedId(req);
        if (!access.visibleServer(req, id))
          throw new HttpError(403, "This connection is outside your assigned permissions.");
        const row = await selectedRow(req, id);
        const actor = access.actor(req);
        let owner: string | undefined;
        if (actor) owner = JSON.stringify([actor.issuer, actor.subject]);
        else if (!options.desktopToken) {
          const cookie = "stiva-upload-owner";
          let token = req
            .get("cookie")
            ?.split(";")
            .map((value) => value.trim())
            .find((value) => value.startsWith(`${cookie}=`))
            ?.slice(cookie.length + 1);
          if (!token || !/^[a-f0-9]{64}$/.test(token)) {
            token = randomBytes(32).toString("hex");
            res.cookie(cookie, token, {
              httpOnly: true,
              sameSite: "strict",
              secure: req.secure,
              path: "/api/resumable-uploads",
              maxAge: 7 * 86400000,
            });
          }
          owner = createHash("sha256").update(token).digest("hex");
        }
        return {
          id: row.id,
          owner,
          allows: (bucket) => access.allows(req, "operator", id, bucket),
          audit: (bucket) => audit.begin(req, actor, id, bucket),
          revision: store.revision(row),
          protectedWrites: !!row.conditional_writes,
          using: (run) => using(req, run, row, undefined, 1),
        };
      },
      uploadAdmission,
    );
  }
  registerFavorites(app, options.desktopToken ? options.desktopDirectory : undefined);
  app.get("/api/access", (req, res) => {
    res.json({
      grants: access.actor(req)?.grants ?? null,
      resumableUploads: !!resumableDirectory,
    });
  });
  app.get("/api/audit", async (req, res) => {
    if (!access.actor(req)) throw new HttpError(404, "Workspace audit is unavailable");
    access.requireRole(req, "admin");
    res.json({ events: await audit.list() });
  });
  app.get("/api/metrics", (req, res) => {
    access.requireRole(req, "admin");
    res.type("text/plain; version=0.0.4; charset=utf-8").send(telemetry.render());
  });
  registerObjectTools(
    app,
    using,
    (req) => req.get("x-s3-server-id") || parameter(req.query.serverId),
    (client) => {
      const scope = clientScopes.get(client);
      if (!scope) throw new HttpError(502, "Storage configuration scope is unavailable");
      return scope;
    },
    { preview: previewAdmission, restore: restoreAdmission },
    requireDestination,
    isProtected,
  );
  app.get("/api/servers", async (req, res) => {
    const servers = (await store.list()).filter(({ id }) => access.visibleServer(req, id));
    res.json(
      servers.map((server) => {
        const buckets = access.scopedBuckets(req, server.id);
        return buckets
          ? {
              ...server,
              direct_buckets: server.direct_buckets.filter(({ name }) => buckets.has(name)),
            }
          : server;
      }),
    );
  });
  app.post("/api/servers/test", async (req, res) => {
    access.requireRole(req, "admin");
    const { input, existing } = await config(
      req.body,
      req.body?.id === undefined ? undefined : parameter(req.body.id),
    );
    const identity = existing && store.webIdentity(existing);
    const saved = existing && !identity ? store.credentials(existing) : undefined;
    const accessKeyId = input.access_key ?? saved?.accessKeyId;
    const secretAccessKey = input.secret_key ?? saved?.secretAccessKey;
    let client: S3Client;
    if (existing && identity) {
      // Managed credentials may only be used against the configured AWS endpoint.
      client = clientFor(existing);
    } else {
      if (!accessKeyId || !secretAccessKey)
        throw new HttpError(400, "Access key and secret key are required");
      client = factory(input, { accessKeyId, secretAccessKey });
    }
    const operation = requestSignal(req, 15000);
    try {
      const direct =
        existing && identity
          ? store.directBuckets(existing)
          : (input.direct_buckets ?? (existing ? store.directBuckets(existing) : []));
      if (direct.length) {
        for (const bucket of direct) {
          await client.send(
            new ListObjectsV2Command({
              Bucket: bucket.name,
              Prefix: bucket.prefix,
              MaxKeys: 1,
            }),
            { abortSignal: operation.signal },
          );
        }
        res.json({ connected: true, bucket_count: direct.length, has_more: false });
        return;
      }
      const result = await client.send(new ListBucketsCommand({ MaxBuckets: 1000 }), {
        abortSignal: operation.signal,
      });
      res.json({
        connected: true,
        bucket_count: result.Buckets?.length ?? 0,
        has_more: Boolean(result.ContinuationToken),
      });
    } finally {
      operation.dispose();
      client.destroy();
    }
  });
  app.post("/api/servers", async (req, res) => {
    access.requireRole(req, "admin");
    await audit.begin(req, access.actor(req), undefined);
    const { input } = await config(req.body);
    const server = await store.save(input);
    res.locals.auditServerId = server.id;
    res.status(201).json(server);
  });
  app.put("/api/servers/:id", async (req, res) => {
    access.requireRole(req, "admin");
    await audit.begin(req, access.actor(req), parameter(req.params.id));
    const { input, existing } = await config(req.body, parameter(req.params.id));
    res.json(await store.save(input, existing, req.get("if-match")));
  });
  app.delete("/api/servers/:id", async (req, res) => {
    access.requireRole(req, "admin");
    await audit.begin(req, access.actor(req), parameter(req.params.id));
    store.assertMutable(parameter(req.params.id));
    const deleted = await store.db("s3_servers").where({ id: req.params.id }).delete();
    if (!deleted) throw new HttpError(404, "S3 server not found");
    res.status(204).end();
  });

  app.get("/api/buckets", async (req, res) => {
    const id = selectedId(req);
    const scoped = access.scopedBuckets(req, id);
    const row = await selectedRow(req, id);
    const direct = store.directBuckets(row);
    if (direct.length || scoped) {
      const names = direct.length
        ? direct.filter(({ name }) => !scoped || scoped.has(name)).map(({ name }) => name)
        : [...(scoped ?? [])];
      res.json({ buckets: names.map((name) => ({ name })) });
      return;
    }
    const buckets = await using(
      req,
      async (client) => {
        const all = [];
        let token: string | undefined;
        const seen = new Set<string>();
        const deadline = AbortSignal.timeout(60000);
        do {
          const result = await client.send(
            new ListBucketsCommand({ ContinuationToken: token, MaxBuckets: 1000 }),
            { abortSignal: deadline },
          );
          all.push(...(result.Buckets ?? []));
          token = result.ContinuationToken;
          if (token && seen.has(token))
            throw new HttpError(502, "Storage repeated a bucket pagination token");
          if (token) seen.add(token);
        } while (token);
        return all.map((b) => ({ name: b.Name, created_at: b.CreationDate }));
      },
      row,
    );
    res.json({ buckets });
  });
  app.get("/api/buckets/:bucket/objects", async (req, res) => {
    await requireDestination(req, "viewer", parameter(req.params.bucket));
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
          Bucket: parameter(req.params.bucket),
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
      await Promise.all(
        Array.from({ length: Math.min(8, prefixes.length) }, async () => {
          while (index < prefixes.length) {
            const prefix = prefixes[index++];
            const contents = await client.send(
              new ListObjectsV2Command({
                Bucket: parameter(req.params.bucket),
                Prefix: prefix,
                MaxKeys: 1,
              }),
              { abortSignal: signal },
            );
            if (contents.Contents?.length) visible.add(prefix);
          }
        }),
      );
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
  app.get("/api/buckets/:bucket/inventory", async (req, res) => {
    const source = parameter(req.params.bucket);
    const destination = objectInput.parse(req.query);
    const id = selectedId(req);
    access.requireRole(req, "viewer", id, source);
    access.requireRole(req, "viewer", id, destination.bucket);
    const result = await previewAdmission(() =>
      using(req, (client) => readInventory(client, source, destination.bucket, destination.key)),
    );
    res.json(result);
  });
  app.get("/api/buckets/:bucket/prefix-report", async (req, res) => {
    const bucket = parameter(req.params.bucket);
    const prefix = z.union([z.literal(""), folderSchema]).parse(req.query.prefix ?? "");
    await requireDestination(req, "viewer", bucket);
    const report = await previewAdmission(() =>
      using(req, (client) => scanPrefix(client, bucket, prefix)),
    );
    res.json(report);
  });
  app.get("/api/buckets/:bucket/settings", async (req, res) => {
    const bucket = parameter(req.params.bucket);
    await requireDestination(req, "viewer", bucket);
    res.json(await using(req, (client) => inspectBucket(client, bucket)));
  });
  app.get("/api/buckets/:bucket/objects/tags", async (req, res) => {
    const input = versionedObjectInput.parse({ ...req.query, bucket: req.params.bucket });
    await requireDestination(req, "viewer", input.bucket);
    res.json(
      await using(req, (client) => inspectTags(client, input.bucket, input.key, input.versionId)),
    );
  });
  app.get("/api/buckets/:bucket/objects/metadata", async (req, res) => {
    await requireDestination(req, "viewer", parameter(req.params.bucket));
    const result = await using(req, (client) =>
      client.send(
        new HeadObjectCommand({
          Bucket: parameter(req.params.bucket),
          Key: keySchema.parse(req.query.key),
          VersionId: versionIdSchema.optional().parse(req.query.versionId),
        }),
      ),
    );
    res.json({
      size: result.ContentLength ?? null,
      content_type: result.ContentType ?? "application/octet-stream",
      last_modified: result.LastModified,
      etag: result.ETag,
      metadata: result.Metadata ?? {},
      storage_class: result.StorageClass ?? "STANDARD",
    });
  });
  app.get("/api/buckets/:bucket/objects/checksum", async (req, res) => {
    const input = versionedObjectInput.parse({ ...req.query, bucket: req.params.bucket });
    await requireDestination(req, "viewer", input.bucket);
    const integrity = await previewAdmission(() =>
      using(req, (client) =>
        verifies(client)
          ? checkObjectChecksum(client, input, AbortSignal.timeout(45000))
          : Promise.resolve("unavailable"),
      ),
    );
    res.json({ integrity });
  });
  for (const direction of ["download", "upload"] as const) {
    app.post(`/api/presigned-url/${direction}`, async (req, res) => {
      const input = signingInput.parse(req.body);
      await requireDestination(req, "admin", input.bucket);
      if (direction === "upload" && input.versionId)
        throw new HttpError(
          400,
          "Uploads create a new version; versionId is only supported for downloads",
        );
      const row = await selectedRow(req);
      const condition = direction === "upload" ? writeCondition(req, !!row.conditional_writes) : {};
      const command =
        direction === "download"
          ? new GetObjectCommand({
              Bucket: input.bucket,
              Key: input.key,
              VersionId: input.versionId,
              ResponseContentDisposition: disposition(input.key),
            })
          : new PutObjectCommand({
              Bucket: input.bucket,
              Key: input.key,
              ContentType: input.contentType ?? "application/octet-stream",
              ...condition,
            });
      const pinned = await store.webIdentity(row)?.();
      const signingDate = new Date(Math.floor(Date.now() / 1000) * 1000);
      const expiresIn = pinned
        ? Math.min(
            input.expiresIn,
            Math.floor((pinned.expiration.getTime() - signingDate.getTime()) / 1000),
          )
        : input.expiresIn;
      if (expiresIn < 1)
        throw new HttpError(
          502,
          "AWS STS session expired before signing. Retry after refreshing the session.",
          "AWS_STS_INVALID_SESSION",
        );
      const url = await using(
        req,
        (client) =>
          getSignedUrl(client, command, {
            expiresIn,
            signingDate,
            signableHeaders:
              direction === "upload"
                ? new Set(["content-type", "if-match", "if-none-match"])
                : undefined,
          }),
        row,
        pinned,
      );
      res.locals.auditOutcome = "link-issued";
      res.json({
        url,
        expires_at: new Date(signingDate.getTime() + expiresIn * 1000).toISOString(),
        required_headers:
          direction === "upload"
            ? {
                "Content-Type": input.contentType ?? "application/octet-stream",
                ...(condition.IfMatch ? { "If-Match": condition.IfMatch } : {}),
                ...(condition.IfNoneMatch ? { "If-None-Match": condition.IfNoneMatch } : {}),
              }
            : {},
      });
    });
  }
  app.post("/api/buckets/:bucket/folders", async (req, res) => {
    await requireDestination(req, "operator", parameter(req.params.bucket));
    const key = keySchema.parse(req.body?.key);
    if (!key.endsWith("/")) throw new HttpError(400, "Folder keys must end with /");
    await using(req, (client) =>
      client.send(
        new PutObjectCommand({
          Bucket: parameter(req.params.bucket),
          Key: key,
          Body: Buffer.alloc(0),
          ContentLength: 0,
          ContentType: "application/x-directory",
          ...(isProtected(client) ? { IfNoneMatch: "*" } : {}),
        }),
      ),
    );
    res.status(201).json({ key });
  });
  for (const action of ["copy", "rename"] as const) {
    app.post(`/api/buckets/:bucket/objects/${action}`, async (req, res) => {
      const source = { bucket: parameter(req.params.bucket), key: keySchema.parse(req.body?.key) };
      const destination = objectInput.parse(req.body?.destination);
      const rename = action === "rename";
      if (rename && destination.bucket !== source.bucket)
        throw new HttpError(400, "Rename stays within the source bucket.");
      if (destination.bucket === source.bucket && destination.key === source.key)
        throw new HttpError(400, "Choose a different destination key.");
      const id = selectedId(req);
      access.requireRole(req, rename ? "admin" : "viewer", id, source.bucket);
      if (!rename) access.requireRole(req, "operator", id, destination.bucket);
      const row = await selectedRow(req, id);
      if (!row.conditional_copy || (rename && !row.conditional_writes))
        throw new HttpError(
          403,
          rename
            ? "Protected rename requires conditional copy and conditional writes."
            : "Protected server-side copy is disabled for this connection.",
        );
      await audit.begin(req, access.actor(req), id, destination.bucket);
      const result = await restoreAdmission(async () => {
        const operation = requestSignal(req);
        try {
          return await using(
            req,
            async (client) => {
              if (rename)
                return renameObject(
                  client,
                  source.bucket,
                  source.key,
                  destination.key,
                  operation.signal,
                );
              await copyObject(client, source, destination, operation.signal);
            },
            row,
            undefined,
            // Preserving an uncertain deletion result requires a single attempt.
            rename ? 1 : undefined,
          );
        } catch (error) {
          const status = (error as { $metadata?: { httpStatusCode?: number } } | undefined)
            ?.$metadata?.httpStatusCode;
          if (error instanceof HttpError || (status && status < 500)) throw error;
          throw new HttpError(
            502,
            "Copy could not be confirmed. Check the destination before retrying.",
            "COPY_UNCONFIRMED",
          );
        } finally {
          operation.dispose();
        }
      });
      if (!rename) {
        res.status(201).json(destination);
        return;
      }
      if (result === "retained") res.locals.auditOutcome = "partial";
      if (result === "unconfirmed") res.locals.auditOutcome = "unconfirmed";
      res
        .status(result === "removed" ? 201 : 200)
        .json({ source, destination, source_status: result });
    });
  }
  app.post("/api/buckets/:bucket/objects/copy-batch", async (req, res) => {
    const source = parameter(req.params.bucket);
    const input = copyBatchInput.parse(req.body);
    const id = selectedId(req);
    access.requireRole(req, "viewer", id, source);
    access.requireRole(req, "operator", id, input.destination.bucket);
    const row = await selectedRow(req, id);
    if (!row.conditional_copy)
      throw new HttpError(403, "Protected server-side copy is disabled for this connection.");
    const plan = copyBatchPlan(source, input);
    await audit.begin(req, access.actor(req), id, input.destination.bucket);
    const result = await restoreAdmission(async () => {
      const operation = requestSignal(req);
      try {
        return await using(
          req,
          (client) => copyBatch(client, source, input.destination.bucket, plan, operation.signal),
          row,
          undefined,
          1,
        );
      } finally {
        operation.dispose();
      }
    });
    const confirmed = result.items.filter(({ outcome }) => outcome === "copied").length;
    if (confirmed < result.items.length) {
      res.locals.auditOutcome = confirmed
        ? "partial"
        : result.items.some(({ outcome }) => outcome === "unconfirmed")
          ? "unconfirmed"
          : "failed";
    }
    res.json(result);
  });
  app.delete("/api/buckets/:bucket/objects", async (req, res) => {
    await requireDestination(req, "admin", parameter(req.params.bucket));
    const { keys } = z.object({ keys: z.array(keySchema).min(1).max(10000) }).parse(req.body);
    const result = await using(req, (client) =>
      deleteKeys(client, parameter(req.params.bucket), keys),
    );
    if (result.errors.length)
      res.locals.auditOutcome = result.deleted.length ? "partial" : "unconfirmed";
    res.json(result);
  });

  registerDownload(app, using, requireDestination, verifies);

  app.use("/api", (_req, _res, next) => next(new HttpError(404, "API route not found")));
  const staticDirectory = options.staticDirectory;
  if (staticDirectory) {
    // Share one per-client budget across assets and the SPA fallback before filesystem access.
    app.use(
      rateLimit({
        windowMs: 60_000,
        limit: options.staticLimit ?? 300,
        standardHeaders: "draft-8",
        legacyHeaders: false,
        message: { error: { code: "RATE_LIMITED", message: "Too many requests, try again later" } },
      }),
    );
    app.use(express.static(staticDirectory));
    app.get("/{*path}", (_req, res) => res.sendFile(path.join(staticDirectory, "index.html")));
  }
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof HttpError && error.code === "MULTIPART_CLEANUP_FAILED") {
      telemetry.cleanupFailed();
      if (process.env.NODE_ENV === "production")
        console.error(JSON.stringify({ event: "multipart_cleanup_failed", status: error.status }));
    }
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof ZodError) {
      res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        },
      });
      return;
    }
    if (error instanceof HttpError) {
      if (error.status === 429) res.setHeader("Retry-After", "5");
      res.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    const upstream = error as {
      name?: string;
      type?: string;
      status?: number;
      $metadata?: { httpStatusCode?: number };
    };
    if (
      [
        "PermanentRedirect",
        "AuthorizationHeaderMalformed",
        "IllegalLocationConstraintException",
      ].includes(upstream.name ?? "")
    ) {
      res.status(502).json({
        error: {
          code: "S3_REGION_MISMATCH",
          message:
            "S3 rejected the endpoint or signing region. Check the bucket region and server configuration.",
        },
      });
      return;
    }
    const status = upstream.$metadata?.httpStatusCode;
    if (upstream.name === "BadDigest") {
      res.status(502).json({
        error: { code: "CHECKSUM_MISMATCH", message: "Storage rejected a mismatched checksum." },
      });
      return;
    }

    if (
      status === 412 ||
      (status === 409 &&
        (upstream.name === "ConditionalRequestConflict" ||
          _req.get("if-match") ||
          _req.get("if-none-match")))
    ) {
      res.status(status).json({
        error: {
          code: "S3_WRITE_CONFLICT",
          message:
            "The object changed or was created concurrently. Refresh the destination before retrying.",
        },
      });
      return;
    }

    const mapped =
      status === 501
        ? 501
        : status === 403
          ? 403
          : status === 404
            ? 404
            : upstream.type === "entity.parse.failed"
              ? 400
              : upstream.type === "entity.too.large"
                ? 413
                : 502;
    const message =
      mapped === 501
        ? "This S3 endpoint does not support the requested operation."
        : mapped === 403
          ? "S3 access denied. Check credentials and permissions."
          : mapped === 404
            ? "S3 bucket or object not found."
            : mapped === 400
              ? "Invalid JSON request."
              : mapped === 413
                ? "Request body too large."
                : "Unable to complete the storage request. Check endpoint, region, connectivity, and permissions.";
    res.status(mapped).json({
      error: {
        code: mapped === 502 ? "STORAGE_ERROR" : "REQUEST_ERROR",
        message,
      },
    });
  });
  return app;
}
