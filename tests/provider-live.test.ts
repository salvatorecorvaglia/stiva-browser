import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import request from "supertest";
import { createApp } from "../server/app.js";
import { deleteKeys } from "../server/deletion.js";
import { makeS3 } from "../server/s3.js";
import { Store } from "../server/store.js";
import { required } from "./helpers.js";

const endpoint = process.env.STIVA_PROVIDER_ENDPOINT;
const bucketName = process.env.STIVA_PROVIDER_BUCKET || undefined;
const provider = process.env.STIVA_PROVIDER_LABEL ?? "S3";
const requiredCapabilities = new Set(
  process.env.STIVA_PROVIDER_REQUIRE?.split(",").filter(Boolean),
);

test(`provider compatibility: ${provider}`, {
  skip: !endpoint || (!bucketName && process.env.STIVA_PROVIDER_CREATE_BUCKET !== "1"),
  timeout: 120000,
}, async (t) => {
  const temporary = !bucketName;
  const bucket = bucketName ?? `stiva-probe-${randomUUID()}`;
  const prefix = `stiva-test/${randomUUID()}/`;
  const object = (name: string) => ({ Bucket: bucket, Key: prefix + name });
  const credentials = {
    accessKeyId: required(process.env.STIVA_TEST_ACCESS_KEY),
    secretAccessKey: required(process.env.STIVA_TEST_SECRET_KEY),
    sessionToken: process.env.STIVA_PROVIDER_SESSION_TOKEN,
  };
  const connection = {
    endpoint_url: required(endpoint),
    region: process.env.STIVA_PROVIDER_REGION ?? "us-east-1",
    force_path_style: process.env.STIVA_PROVIDER_PATH_STYLE !== "false",
  };
  const client = makeS3(connection, credentials, 1);
  const createdKeys = [
    "source",
    "copy",
    "multipart",
    "checksum",
    "protected",
    "multipart-conditional",
    "bulk-one",
    "bulk-two",
    "resume",
  ].map(object);
  const body = Buffer.from("stiva provider fixture");
  const folders = Array.from({ length: 12 }, (_, index) => object(`folders/${index}/file`));
  createdKeys.push(...folders);
  const deadline = AbortSignal.timeout(90000);
  const status = (error: unknown) =>
    (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata?.httpStatusCode;
  let created = false;
  try {
    if (temporary) {
      await client.send(new CreateBucketCommand({ Bucket: bucket }), { abortSignal: deadline });
      created = true;
    } else {
      const versioning = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }), {
        abortSignal: deadline,
      });
      assert.equal(versioning.Status, undefined, "Use an unversioned disposable probe bucket");
    }
    async function conflict(operation: Promise<unknown>) {
      const observed = await operation.then(
        () => "accepted",
        (error) => status(error) ?? "no status",
      );
      if (observed !== 412) throw new Error(`expected 412; observed ${observed}`);
    }
    async function capability(name: string, check: () => Promise<void>) {
      await t.test(name, async (sub) => {
        try {
          await check();
          sub.diagnostic(`verified ${provider}`);
        } catch (error) {
          if (requiredCapabilities.has(name)) throw error;
          const response = status(error);
          const observed =
            error instanceof Error && error.message.startsWith("expected 412;")
              ? error.message
              : "response assertion";
          sub.skip(
            response === 501
              ? "provider reports unsupported"
              : `capability unverified (${response ?? observed})`,
          );
        }
      });
    }
    const source = await client.send(new PutObjectCommand({ ...object("source"), Body: body }), {
      abortSignal: deadline,
    });
    const download = await client.send(new GetObjectCommand(object("source")), {
      abortSignal: deadline,
    });
    assert.deepEqual(Buffer.from(await required(download.Body).transformToByteArray()), body);

    await t.test("folder listing fan-out", async (sub) => {
      await Promise.all(
        folders.map((key) =>
          client.send(new PutObjectCommand({ ...key, Body: body }), { abortSignal: deadline }),
        ),
      );
      const directory = await mkdtemp(path.join(tmpdir(), "stiva-provider-"));
      const store = await Store.open(directory);
      try {
        const saved = await store.save({
          name: "Provider fixture",
          ...connection,
          access_key: credentials.accessKeyId,
          secret_key: credentials.secretAccessKey,
        });
        let calls = 0;
        const app = createApp(store, {
          clientFactory: (input) => {
            const storage = makeS3(input, credentials);
            storage.middlewareStack.add(
              (next, context) => (args) => {
                if (context.commandName === "ListObjectsV2Command") calls++;
                return next(args);
              },
              { step: "initialize", name: "countProviderListing" },
            );
            return storage;
          },
        });
        const start = performance.now();
        const listed = await request(app)
          .get(
            `/api/buckets/${bucket}/objects?${new URLSearchParams({ prefix: `${prefix}folders/` })}`,
          )
          .set("x-s3-server-id", saved.id)
          .expect(200);
        assert.equal(listed.body.prefixes.length, folders.length);
        sub.diagnostic(
          `${calls} ListObjectsV2 calls for ${folders.length} folders in ${Math.round(performance.now() - start)} ms`,
        );
      } finally {
        await store.close();
        await rm(directory, { recursive: true, force: true });
      }
    });
    await capability("range", async () => {
      const result = await client.send(
        new GetObjectCommand({
          ...object("source"),
          Range: "bytes=1-4",
          IfMatch: required(source.ETag),
        }),
        { abortSignal: deadline },
      );
      assert.equal(result.ContentRange, `bytes 1-4/${body.length}`);
      assert.deepEqual(
        Buffer.from(await required(result.Body).transformToByteArray()),
        body.subarray(1, 5),
      );
    });
    await capability("conditional-write", async () => {
      await client.send(
        new PutObjectCommand({ ...object("protected"), Body: body, IfNoneMatch: "*" }),
        { abortSignal: deadline },
      );
      await conflict(
        client.send(
          new PutObjectCommand({
            ...object("protected"),
            Body: Buffer.from("unexpected"),
            IfNoneMatch: "*",
          }),
          { abortSignal: deadline },
        ),
      );
      await conflict(
        client.send(
          new PutObjectCommand({
            ...object("protected"),
            Body: Buffer.from("unexpected"),
            IfMatch: '"wrong"',
          }),
          { abortSignal: deadline },
        ),
      );
    });
    await capability("conditional-copy", async () => {
      const command = () =>
        new CopyObjectCommand({
          ...object("copy"),
          CopySource: `${bucket}/${prefix}source`,
          CopySourceIfMatch: source.ETag,
          IfNoneMatch: "*",
        });
      await client.send(command(), { abortSignal: deadline });
      await conflict(client.send(command(), { abortSignal: deadline }));
    });
    await capability("conditional-delete", async () => {
      await conflict(
        client.send(new DeleteObjectCommand({ ...object("source"), IfMatch: '"wrong"' }), {
          abortSignal: deadline,
        }),
      );
    });
    await capability("multipart", async () => {
      const target = object("multipart");
      const result = await client.send(new CreateMultipartUploadCommand(target), {
        abortSignal: deadline,
      });
      const UploadId = required(result.UploadId);
      let done = false;
      try {
        const part = await client.send(
          new UploadPartCommand({ ...target, UploadId, PartNumber: 1, Body: body }),
          { abortSignal: deadline },
        );
        const listed = await client.send(new ListPartsCommand({ ...target, UploadId }), {
          abortSignal: deadline,
        });
        assert.equal(listed.Parts?.[0]?.ETag, part.ETag);
        await client.send(
          new CompleteMultipartUploadCommand({
            ...target,
            UploadId,
            MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.ETag }] },
          }),
          { abortSignal: deadline },
        );
        done = true;
      } finally {
        if (!done)
          await client.send(new AbortMultipartUploadCommand({ ...target, UploadId }), {
            abortSignal: AbortSignal.timeout(10000),
          });
      }
    });
    await capability("conditional-complete", async () => {
      const target = object("multipart-conditional");
      await client.send(new PutObjectCommand({ ...target, Body: body }), { abortSignal: deadline });
      const upload = await client.send(new CreateMultipartUploadCommand(target), {
        abortSignal: deadline,
      });
      const UploadId = required(upload.UploadId);
      try {
        const part = await client.send(
          new UploadPartCommand({ ...target, UploadId, PartNumber: 1, Body: body }),
          { abortSignal: deadline },
        );
        await conflict(
          client.send(
            new CompleteMultipartUploadCommand({
              ...target,
              UploadId,
              IfNoneMatch: "*",
              MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.ETag }] },
            }),
            { abortSignal: deadline },
          ),
        );
      } finally {
        await client
          .send(new AbortMultipartUploadCommand({ ...target, UploadId }), {
            abortSignal: AbortSignal.timeout(10000),
          })
          .catch((error) => {
            if (status(error) !== 404) throw error;
          });
      }
    });
    await capability("conditional-bulk-delete", async () => {
      const keys = [object("bulk-one"), object("bulk-two")];
      await Promise.all(
        keys.map((key) =>
          client.send(new PutObjectCommand({ ...key, Body: body }), { abortSignal: deadline }),
        ),
      );
      const tags = new Map(keys.map(({ Key }) => [Key, '"wrong"']));
      const result = await deleteKeys(
        client,
        bucket,
        keys.map(({ Key }) => Key),
        deadline,
        tags,
      );
      if (result.deleted.length)
        throw new Error("expected 412; provider deleted mismatched objects");
      assert.ok(result.errors.every(({ code }) => code === "ObjectChanged"));
    });
    await capability("stiva-resume", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "stiva-provider-resume-"));
      const store = await Store.open(directory);
      let cancel: (() => Promise<unknown>) | undefined;
      try {
        const saved = await store.save({
          name: "Resume fixture",
          ...connection,
          access_key: credentials.accessKeyId,
          secret_key: credentials.secretAccessKey,
        });
        const endpoint = "/api/resumable-uploads";
        const bytes = [Buffer.alloc(8 * 1024 ** 2, 97), Buffer.from("b")];
        const hashes = bytes.map((part) => createHash("sha256").update(part).digest());
        const fingerprint = createHash("sha256").update(Buffer.concat(hashes)).digest("hex");
        const makeApp = () =>
          createApp(store, {
            resumableDirectory: directory,
            clientFactory: (input) => makeS3(input, credentials, 1),
          });
        let app = makeApp();
        const scope = { "x-s3-server-id": saved.id };
        const created = await request(app)
          .post(endpoint)
          .set(scope)
          .send({
            bucket,
            key: object("resume").Key,
            size: bytes[0].length + 1,
            fingerprint,
            condition: {},
            contentType: "application/octet-stream",
          })
          .expect(201);
        const cookie = String(created.headers["set-cookie"][0]).split(";")[0];
        const session = `${endpoint}/${created.body.id}`;
        const headers = { ...scope, Cookie: cookie };
        cancel = async () => request(app).post(`${session}/cancel`).set(headers).expect(200);
        const upload = (index: number) =>
          request(app)
            .put(`${session}/part?number=${index + 1}`)
            .set(headers)
            .set("x-stiva-file-fingerprint", fingerprint)
            .set("x-stiva-part-sha256", hashes[index].toString("hex"))
            .type("application/octet-stream")
            .send(bytes[index])
            .expect(200);
        await upload(0);
        app = makeApp();
        await request(app)
          .post(`${session}/status`)
          .set(headers)
          .send({ fingerprint })
          .expect(200, { parts: [1] });
        await upload(1);
        await request(app)
          .post(`${session}/complete`)
          .set(headers)
          .send({ fingerprint })
          .expect(200);
        cancel = undefined;
        const result = await client.send(new GetObjectCommand(object("resume")), {
          abortSignal: deadline,
        });
        assert.deepEqual(
          Buffer.from(await required(result.Body).transformToByteArray()),
          Buffer.concat(bytes),
        );
      } finally {
        try {
          await cancel?.();
        } finally {
          await store.close();
          await rm(directory, { recursive: true, force: true });
        }
      }
    });
    await capability("sha256", async () => {
      const sha = createHash("sha256").update(body).digest("base64");
      const put = await client.send(
        new PutObjectCommand({ ...object("checksum"), Body: body, ChecksumSHA256: sha }),
        { abortSignal: deadline },
      );
      assert.equal(put.ChecksumSHA256, sha);
      const result = await client.send(
        new GetObjectCommand({ ...object("checksum"), ChecksumMode: "ENABLED" }),
        { abortSignal: deadline },
      );
      const resultBody = Buffer.from(await required(result.Body).transformToByteArray());
      assert.deepEqual(resultBody, body);
      assert.equal(result.ChecksumSHA256, sha);
    });
  } finally {
    try {
      if (created || !temporary) {
        await Promise.all(
          createdKeys.map((key) =>
            client.send(new DeleteObjectCommand(key), { abortSignal: AbortSignal.timeout(10000) }),
          ),
        );
        if (temporary)
          await client.send(new DeleteBucketCommand({ Bucket: bucket }), {
            abortSignal: AbortSignal.timeout(10000),
          });
      }
    } finally {
      client.destroy();
    }
  }
});
