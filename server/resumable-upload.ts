import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  ListPartsCommand,
  type S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { keySchema } from "../shared/contracts.js";
import { HttpError } from "./errors.js";
import { requestSignal } from "./resources.js";
import { uploadPartSize } from "./upload.js";

const create = z.object({
  bucket: z.string().min(1).max(255),
  key: keySchema,
  size: z.number().int().positive(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  contentType: z.string().min(1).max(255),
  condition: z.union([
    z.object({ IfMatch: z.string().regex(/^"[\x21\x23-\x2b\x2d-\x7e]{1,256}"$/) }).strict(),
    z.object({ IfNoneMatch: z.literal("*") }).strict(),
    z.object({}).strict(),
  ]),
});
type Session = z.infer<typeof create> & {
  id: string;
  serverId: string;
  revision: string;
  uploadId: string;
  partSize: number;
  expiresAt: number;
  completing?: boolean;
  owner?: string;
  confirmed: Record<number, string>;
};
type Resolve = (
  req: Request,
  res: Response,
) => Promise<{
  id: string;
  revision: string;
  protectedWrites: boolean;
  owner?: string;
  allows: (bucket: string) => boolean;
  audit: (bucket: string) => Promise<void>;
  using: <T>(run: (client: S3Client) => Promise<T>) => Promise<T>;
}>;
const lifetime = 24 * 60 * 60 * 1000;

export function registerResumableUploads(
  app: Express,
  directory: string,
  resolve: Resolve,
  admit: <T>(run: () => Promise<T>) => Promise<T>,
  revisions: () => Promise<ReadonlyMap<string, string>>,
  administer: (req: Request) => Promise<void>,
) {
  const file = path.join(directory, "resumable-uploads.json");
  let queue = Promise.resolve();
  const locked = <T>(work: () => Promise<T>) => {
    const task = queue.then(work);
    queue = task.then(
      () => {},
      () => {},
    );
    return task;
  };
  let creations = Promise.resolve();
  const activeSessions = new Set<string>();
  const load = async (): Promise<Session[]> =>
    JSON.parse(
      await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "[]";
        throw error;
      }),
    );
  async function save(sessions: Session[]) {
    const temp = path.join(directory, `.resumable-${randomUUID()}.tmp`);
    try {
      await writeFile(temp, JSON.stringify(sessions), { mode: 0o600, flag: "wx" });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }
  const response = ({
    id,
    bucket,
    key,
    size,
    partSize,
    expiresAt,
    fingerprint,
    completing,
  }: Session) => ({
    id,
    bucket,
    key,
    size,
    partSize,
    expiresAt,
    fingerprint,
    completing,
  });
  const location = (session: Session) => ({
    Bucket: session.bucket,
    Key: session.key,
    UploadId: session.uploadId,
  });
  async function parts(client: S3Client, session: Session) {
    const result = new Map<number, string>();
    const count = Math.ceil(session.size / session.partSize);
    let marker: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await client.send(
        new ListPartsCommand({ ...location(session), PartNumberMarker: marker }),
      );
      for (const part of page.Parts ?? []) {
        const number = part.PartNumber;
        if (!number || number < 1 || number > count || !part.ETag)
          throw new HttpError(502, "Storage returned an invalid multipart part.");
        if (
          session.confirmed[number] === part.ETag &&
          part.Size === Math.min(session.partSize, session.size - (number - 1) * session.partSize)
        )
          result.set(number, part.ETag);
      }
      marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
      if (page.IsTruncated && (!marker || seen.has(marker)))
        throw new HttpError(502, "Storage returned invalid multipart pagination.");
      if (marker) seen.add(marker);
    } while (marker);
    return result;
  }
  const endpoint = "/api/resumable-uploads";
  const isInactive = (item: Session, current: ReadonlyMap<string, string>) =>
    item.expiresAt <= Date.now() || current.get(item.serverId) !== item.revision;

  app.get(`${endpoint}/inactive`, async (req, res) => {
    await administer(req);
    const current = await revisions();
    res.json(
      (await load())
        .filter((item) => isInactive(item, current))
        .map((item) => ({
          ...response(item),
          serverId: item.serverId,
          uploadId: item.uploadId,
        })),
    );
  });

  app.delete(`${endpoint}/inactive/:id`, async (req, res) => {
    await administer(req);
    z.object({ providerChecked: z.literal(true) }).parse(req.body);
    const id = z.uuid().parse(req.params.id);
    await locked(async () => {
      const current = await revisions();
      const sessions = await load();
      const item = sessions.find((session) => session.id === id);
      if (!item) throw new HttpError(404, "Saved upload not found.");
      if (activeSessions.has(id) || !isInactive(item, current))
        throw new HttpError(409, "This saved upload is still active.");
      await save(sessions.filter((session) => session.id !== id));
    });
    res.status(204).end();
  });

  app.get(endpoint, async (req, res) => {
    const server = await resolve(req, res);
    res.json(
      (await load())
        .filter(
          (item) =>
            item.owner === server.owner &&
            item.serverId === server.id &&
            item.revision === server.revision &&
            server.allows(item.bucket),
        )
        .map(response),
    );
  });
  app.post(endpoint, async (req, res) => {
    const input = create.parse(req.body);
    const server = await resolve(req, res);
    if (!server.allows(input.bucket))
      throw new HttpError(403, "Upload access to this bucket is required.");
    const partSize = uploadPartSize(input.size);
    if (server.protectedWrites !== !!Object.keys(input.condition).length)
      throw new HttpError(400, "Upload precondition does not match the connection policy.");
    const createSession = async () => {
      const session = creations.then(async () => {
        const sessions = await load();
        const current = await revisions();
        const active = sessions.filter((item) => !isInactive(item, current));
        if (
          active.some(
            (item) =>
              item.owner === server.owner &&
              item.serverId === server.id &&
              item.revision === server.revision &&
              item.bucket === input.bucket &&
              item.key === input.key,
          )
        )
          throw new HttpError(409, "Resume or cancel the existing upload for this destination.");
        if (active.filter((item) => item.owner === server.owner).length >= 20)
          throw new HttpError(429, "Finish or cancel a saved upload first.");
        if (active.length >= 100 || sessions.length >= 1000)
          throw new HttpError(429, "The workspace has too many saved uploads. Try again later.");
        await server.audit(input.bucket);
        return server.using(async (client) => {
          const expired = sessions
            .filter(
              (item) =>
                item.serverId === server.id &&
                item.revision === server.revision &&
                item.expiresAt <= Date.now() &&
                !item.completing &&
                !activeSessions.has(item.id),
            )
            .slice(0, 2);
          for (const item of expired) {
            if (activeSessions.has(item.id)) continue;
            activeSessions.add(item.id);
            try {
              await client
                .send(new AbortMultipartUploadCommand(location(item)), {
                  abortSignal: AbortSignal.timeout(5000),
                })
                .catch((error: { name?: string }) => {
                  if (error.name !== "NoSuchUpload") throw error;
                });
              await locked(async () => save((await load()).filter(({ id }) => id !== item.id)));
            } catch {
              console.warn("Expired multipart upload cleanup could not be confirmed");
            } finally {
              activeSessions.delete(item.id);
            }
          }
          const created = await client.send(
            new CreateMultipartUploadCommand({
              Bucket: input.bucket,
              Key: input.key,
              ContentType: input.contentType,
            }),
          );
          if (!created.UploadId) throw new HttpError(502, "Storage omitted the upload identifier.");
          const item: Session = {
            ...input,
            id: randomUUID(),
            serverId: server.id,
            owner: server.owner,
            revision: server.revision,
            uploadId: created.UploadId,
            partSize,
            expiresAt: Date.now() + lifetime,
            confirmed: {},
          };
          try {
            await locked(async () => save([...(await load()), item]));
          } catch (error) {
            await client.send(new AbortMultipartUploadCommand(location(item)), {
              abortSignal: AbortSignal.timeout(15000),
            });
            throw error;
          }
          return item;
        });
      });
      creations = session.then(
        () => {},
        () => {},
      );
      return session;
    };
    res.status(201).json(response(await admit(createSession)));
  });

  for (const action of ["status", "part", "complete", "cancel"] as const) {
    app[action === "part" ? "put" : "post"](`${endpoint}/:id/${action}`, async (req, res) => {
      const server = await resolve(req, res);
      const id = String(req.params.id);
      if (activeSessions.has(id))
        throw new HttpError(409, "This saved upload is busy. Retry shortly.");
      const result = await admit(async () => {
        activeSessions.add(id);
        try {
          const sessions = await load();
          const session = sessions.find(({ id }) => id === req.params.id);
          if (
            !session ||
            session.serverId !== server.id ||
            session.owner !== server.owner ||
            !server.allows(session.bucket)
          )
            throw new HttpError(404, "Saved upload not found.");
          if (session.revision !== server.revision)
            throw new HttpError(
              412,
              "The connection changed. Clean up the multipart upload using the original provider.",
            );
          if (action !== "cancel" && session.expiresAt <= Date.now())
            throw new HttpError(
              410,
              "Saved upload expired. Cancel it to clean up its storage parts.",
            );
          if (
            action !== "cancel" &&
            (action === "part" ? req.get("x-stiva-file-fingerprint") : req.body?.fingerprint) !==
              session.fingerprint
          )
            throw new HttpError(409, "Select the same file to resume this upload.");
          const remove = () =>
            locked(async () => save((await load()).filter(({ id }) => id !== session.id)));
          const saveSession = () =>
            locked(async () =>
              save((await load()).map((item) => (item.id === session.id ? session : item))),
            );
          const target = location(session);
          if (action === "complete" || action === "cancel") await server.audit(session.bucket);
          return await server.using(async (client) => {
            if (action === "cancel") {
              await client
                .send(new AbortMultipartUploadCommand(target), {
                  abortSignal: AbortSignal.timeout(15000),
                })
                .catch((error: { name?: string }) => {
                  if (error.name !== "NoSuchUpload") throw error;
                });
              await remove();
              return {};
            }
            if (session.completing)
              throw new HttpError(
                409,
                "Completion was not confirmed. Check the destination before canceling.",
              );
            if (action === "part") {
              const part = z.coerce
                .number()
                .int()
                .min(1)
                .max(Math.ceil(session.size / session.partSize))
                .parse(req.query.number);
              const size = Math.min(session.partSize, session.size - (part - 1) * session.partSize);
              if (req.get("content-length") !== String(size))
                throw new HttpError(400, "The body length does not match this part.");
              const operation = requestSignal(req);
              try {
                const body = Buffer.alloc(size);
                let offset = 0;
                for await (const value of req) {
                  operation.signal.throwIfAborted();
                  const chunk = Buffer.from(value);
                  if (offset + chunk.length > size)
                    throw new HttpError(400, "Part exceeds its expected size.");
                  chunk.copy(body, offset);
                  offset += chunk.length;
                }
                if (offset !== size) throw new HttpError(400, "Part was incomplete.");
                const checksum = createHash("sha256").update(body).digest("hex");
                if (checksum !== req.get("x-stiva-part-sha256"))
                  throw new HttpError(400, "The part checksum does not match the request.");
                const uploaded = await client.send(
                  new UploadPartCommand({
                    ...target,
                    PartNumber: part,
                    Body: body,
                    ContentLength: size,
                  }),
                  { abortSignal: operation.signal },
                );
                if (!uploaded.ETag)
                  throw new HttpError(502, "Storage omitted the uploaded-part ETag.");
                session.confirmed[part] = uploaded.ETag;
                await saveSession();
                return {};
              } finally {
                operation.dispose();
              }
            }
            const uploaded = await parts(client, session);
            if (action === "status") return { parts: [...uploaded.keys()] };
            if (uploaded.size !== Math.ceil(session.size / session.partSize))
              throw new HttpError(409, "Upload still has missing parts.");
            session.completing = true;
            await saveSession();
            const completed = await client
              .send(
                new CompleteMultipartUploadCommand({
                  ...target,
                  ...session.condition,
                  MultipartUpload: {
                    Parts: [...uploaded]
                      .sort(([a], [b]) => a - b)
                      .map(([PartNumber, ETag]) => ({ PartNumber, ETag })),
                  },
                }),
              )
              .catch(async (error: { $metadata?: { httpStatusCode?: number } }) => {
                const status = error.$metadata?.httpStatusCode;
                if (status === 409 || status === 412) {
                  session.completing = false;
                  await saveSession();
                }
                throw error;
              });
            if (!completed.ETag)
              throw new HttpError(
                502,
                "Storage did not confirm completion. Check the destination before canceling.",
              );
            await remove();
            return {};
          });
        } finally {
          activeSessions.delete(id);
        }
      });
      res.json(result);
    });
  }
}
