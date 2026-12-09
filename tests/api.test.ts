import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { type TestContext, test } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import request from "supertest";
import { type ClientFactory, createApp } from "../server/app.js";
import { Store } from "../server/store.js";
import { mockSend, required } from "./helpers.js";

const config = {
  name: "Primary storage",
  endpoint_url: "http://127.0.0.1:9000",
  region: "us-east-1",
  access_key: "unit-access-key",
  secret_key: "unit-secret-key",
  force_path_style: true,
};
const factory: ClientFactory = (input, credentials) => {
  const client = new S3Client({
    endpoint: input.endpoint_url,
    region: input.region,
    forcePathStyle: true,
    credentials,
  });
  mockSend(client, (command) => {
    if (typeof credentials !== "function" && credentials.secretAccessKey === "wrong")
      throw Object.assign(new Error("credential material must not leak"), {
        $metadata: { httpStatusCode: 403 },
      });
    switch (command.name) {
      case "ListBucketsCommand":
        return {
          Buckets: [
            {
              Name: input.endpoint_url.includes("9001") ? "secondary" : "documents",
            },
          ],
        };
      case "ListObjectsV2Command":
        return {
          Contents: [{ Key: `${command.input.Prefix}hello.txt`, Size: 5 }],
          CommonPrefixes: [{ Prefix: "folder/" }],
          NextContinuationToken: command.input.ContinuationToken ? undefined : "page-two",
        };
      case "HeadObjectCommand":
        return {
          ContentLength: 5,
          ContentType: "text/plain",
          Metadata: { source: "fixture" },
        };
      case "GetObjectCommand":
        return {
          Body: Readable.from(["hello"]),
          ContentLength: 5,
          ContentType: command.input.Key === "unsafe.svg" ? "image/svg+xml" : "text/plain",
        };
      case "DeleteObjectCommand":
        return {};
      case "DeleteObjectsCommand":
        return {
          Deleted: required(command.input.Delete?.Objects)
            .filter((item) => item.Key !== "denied")
            .map((item) => ({ Key: item.Key })),
          Errors: required(command.input.Delete?.Objects).some((item) => item.Key === "denied")
            ? [{ Key: "denied", Code: "AccessDenied" }]
            : [],
        };
      case "PutObjectCommand":
        return { ETag: "test" };
      default:
        throw new Error(`Unexpected ${command.name}`);
    }
  });
  return client;
};

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stiva-unit-"));
  const store = await Store.open(directory);
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const app = createApp(store, { clientFactory: factory });
  return { directory, store, app };
}

test("static assets and SPA fallback share a rate limit before filesystem access", async (t) => {
  const { directory, store } = await fixture(t);
  await writeFile(path.join(directory, "index.html"), "<html>Stiva</html>");
  await writeFile(path.join(directory, "asset.txt"), "asset");
  const app = createApp(store, { staticDirectory: directory });

  for (let i = 0; i < 300; i++) {
    const response = await request(app)
      .get(i % 2 === 0 ? "/asset.txt" : "/dashboard")
      .expect(200);
    assert.equal(response.text, i % 2 === 0 ? "asset" : "<html>Stiva</html>");
  }
  for (const route of ["/asset.txt", "/dashboard"]) {
    const response = await request(app)
      .get(route)
      .set("X-Forwarded-For", "203.0.113.1")
      .expect(429);
    assert.equal(response.body.error.code, "RATE_LIMITED");
    assert.ok(Number(response.headers["retry-after"]) > 0);
  }
  await request(app).get("/api/health/live").expect(200);
  await request(app).get("/api/missing").expect(404);
  await request(createApp(store, { staticDirectory: directory }))
    .get("/dashboard")
    .expect(200);
});

test("credentials are encrypted, redacted, retained on update, and survive restart", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stiva-restart-"));
  let store = await Store.open(directory);
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  let app = createApp(store, { clientFactory: factory });
  const created = await request(app).post("/api/servers").send(config).expect(201);
  const id = created.body.id;
  assert.equal(created.body.secret_key, undefined);
  assert.equal(created.body.access_key, "••••••••");
  const row = await store.row(id);
  assert.ok(row?.secret_key.startsWith("v1:"));
  assert.ok(!JSON.stringify(row).includes(config.secret_key));
  assert.ok(!JSON.stringify(row).includes(config.access_key));
  assert.equal((await stat(path.join(directory, "master.key"))).mode & 0o777, 0o600);
  assert.equal(store.credentials(required(row)).secretAccessKey, config.secret_key);
  const { secret_key: _secret, access_key: _access, ...other } = config;
  await request(app)
    .put(`/api/servers/${id}`)
    .send({ ...other, name: "Renamed" })
    .expect(200);
  assert.equal(store.credentials(required(await store.row(id))).accessKeyId, config.access_key);
  await store.close();
  store = await Store.open(directory);
  app = createApp(store, { clientFactory: factory });
  const listed = await request(app).get("/api/servers").expect(200);
  assert.equal(listed.body[0].name, "Renamed");
  await request(app).get("/api/buckets").set("x-s3-server-id", id).expect(200);
  await request(app)
    .put(`/api/servers/${id}`)
    .send({ ...other, secret_key: "replacement" })
    .expect(200);
  assert.equal(store.credentials(required(await store.row(id))).secretAccessKey, "replacement");
  await request(app).delete(`/api/servers/${id}`).expect(204);
  assert.deepEqual((await request(app).get("/api/servers")).body, []);
});

test("missing master key refuses to start with stored credentials", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stiva-key-"));
  const store = await Store.open(directory);
  await store.save(config);
  await store.close();
  await unlink(path.join(directory, "master.key"));
  await assert.rejects(Store.open(directory), /Encryption key missing/);
  await rm(directory, { recursive: true, force: true });
});

test("server selection rejects missing, unknown, and conflicting IDs and isolates endpoints", async (t) => {
  const { app } = await fixture(t);
  const first = (await request(app).post("/api/servers").send(config)).body.id;
  const second = (
    await request(app)
      .post("/api/servers")
      .send({ ...config, endpoint_url: "http://127.0.0.1:9001" })
  ).body.id;
  await request(app).get("/api/buckets").expect(400);
  await request(app).get("/api/buckets").set("x-s3-server-id", "missing").expect(404);
  await request(app)
    .get(`/api/buckets?serverId=${second}`)
    .set("x-s3-server-id", first)
    .expect(400);
  assert.equal(
    (await request(app).get("/api/buckets").set("x-s3-server-id", first)).body.buckets[0].name,
    "documents",
  );
  assert.equal(
    (await request(app).get(`/api/buckets?serverId=${second}`)).body.buckets[0].name,
    "secondary",
  );
});

test("connection tests never save drafts and can reuse saved credentials", async (t) => {
  const { app } = await fixture(t);
  await request(app).post("/api/servers/test").send(config).expect(200);
  assert.equal((await request(app).get("/api/servers")).body.length, 0);
  const id = (await request(app).post("/api/servers").send(config)).body.id;
  const { access_key: _a, secret_key: _s, ...draft } = config;
  await request(app)
    .post("/api/servers/test")
    .send({ ...draft, id })
    .expect(200);
  const failed = await request(app)
    .post("/api/servers/test")
    .send({ ...config, secret_key: "wrong" })
    .expect(403);
  assert.ok(!JSON.stringify(failed.body).includes("credential material"));
});

test("validation rejects malformed endpoints, incomplete credentials, JSON, and cross-site changes", async (t) => {
  const { app } = await fixture(t);
  await request(app)
    .post("/api/servers")
    .send({ ...config, endpoint_url: "file:///tmp/test" })
    .expect(400);
  await request(app)
    .post("/api/servers")
    .send({ ...config, endpoint_url: "https://user:password@example.com" })
    .expect(400);
  await request(app)
    .post("/api/servers")
    .send({ ...config, secret_key: undefined })
    .expect(400);
  await request(app)
    .post("/api/servers")
    .set("Content-Type", "application/json")
    .send("{bad")
    .expect(400);
  await request(app)
    .post("/api/servers")
    .set("Origin", "https://attacker.example")
    .send(config)
    .expect(403);
  await request(app)
    .post("/api/servers")
    .set("Sec-Fetch-Site", "cross-site")
    .send(config)
    .expect(403);
});

test("folder listing, pagination, metadata, signed URLs, and exact encoded keys", async (t) => {
  const { app } = await fixture(t);
  const id = (await request(app).post("/api/servers").send(config)).body.id;
  const listed = await request(app)
    .get("/api/buckets/documents/objects")
    .query({ serverId: id, prefix: "folder/" })
    .expect(200);
  assert.equal(listed.body.objects[0].key, "folder/hello.txt");
  assert.equal(listed.body.next_token, "page-two");
  const page = await request(app)
    .get("/api/buckets/documents/objects")
    .query({ serverId: id, continuationToken: "page-two" })
    .expect(200);
  assert.equal(page.body.next_token, null);
  await request(app)
    .get("/api/buckets/documents/objects/metadata")
    .query({ serverId: id, key: "folder/space + 日本語#.txt" })
    .expect(200);
  for (const direction of ["upload", "download"]) {
    const signed = await request(app)
      .post(`/api/presigned-url/${direction}`)
      .set("x-s3-server-id", id)
      .send({
        bucket: "documents",
        key: "folder/space + 日本語#.txt",
        contentType: "text/plain",
      })
      .expect(200);
    assert.ok(signed.body.url.includes("X-Amz-Signature"));
    assert.ok(signed.body.expires_at);
    assert.ok(!signed.body.url.includes(config.secret_key));
  }
  await request(app)
    .post("/api/presigned-url/download")
    .set("x-s3-server-id", id)
    .send({ bucket: "documents", key: "test", expiresIn: 1 })
    .expect(400);
  await request(app)
    .post("/api/buckets/documents/folders")
    .set("x-s3-server-id", id)
    .send({ key: "new/" })
    .expect(201);
  await request(app)
    .post("/api/buckets/documents/folders")
    .set("x-s3-server-id", id)
    .send({ key: "invalid" })
    .expect(400);
});

test("batch deletion reports partial failures and supports more than one S3 batch", async (t) => {
  const { app } = await fixture(t);
  const id = (await request(app).post("/api/servers").send(config)).body.id;
  const keys = [...Array.from({ length: 1002 }, (_, index) => `file-${index}`), "denied"];
  const result = await request(app)
    .delete("/api/buckets/documents/objects")
    .set("x-s3-server-id", id)
    .send({ keys })
    .expect(200);
  assert.equal(result.body.deleted.length, 1002);
  assert.deepEqual(result.body.errors, [{ key: "denied", code: "AccessDenied" }]);
  await request(app)
    .delete("/api/buckets/documents/objects")
    .set("x-s3-server-id", id)
    .send({ keys: ["single"] })
    .expect(200);
});

test("backend download streams, safe previews work, and active-content previews are refused", async (t) => {
  const { app } = await fixture(t);
  const id = (await request(app).post("/api/servers").send(config)).body.id;
  const result = await request(app)
    .get("/api/stream/download")
    .query({ serverId: id, bucket: "documents", key: "hello.txt" })
    .expect(200);
  assert.equal(result.body.toString(), "hello");
  assert.equal(result.headers["cache-control"], "no-store");
  assert.ok(result.headers["content-disposition"].startsWith("attachment"));
  const preview = await request(app)
    .get("/api/stream/download")
    .query({
      serverId: id,
      bucket: "documents",
      key: "hello.txt",
      preview: "true",
    })
    .expect(200);
  assert.equal(preview.text, "hello");
  await request(app)
    .get("/api/stream/download")
    .query({
      serverId: id,
      bucket: "documents",
      key: "unsafe.svg",
      preview: "true",
    })
    .expect(415);
});

test("raw JSON proxy uploads bypass the API JSON parser", async (t) => {
  const { app } = await fixture(t);
  const id = (await request(app).post("/api/servers").send(config)).body.id;
  await request(app)
    .put("/api/stream/upload")
    .query({ bucket: "documents", key: "raw.json" })
    .set("x-s3-server-id", id)
    .set("Content-Type", "application/json")
    .send("{not valid json, still raw bytes}")
    .expect(201);
});

test("health endpoints and unknown API paths", async (t) => {
  const { app, directory } = await fixture(t);
  await request(app).get("/api/health/live").expect(200);
  await request(app).get("/api/health/ready").expect(200);
  await request(app).get("/api/missing").expect(404);
  assert.equal((await readFile(path.join(directory, "master.key"))).length, 32);
});

test("folder-tree search composes the exact key prefix and paginates without folders", async (t) => {
  const { app } = await fixture(t);
  const server = (await request(app).post("/api/servers").send(config).expect(201)).body;
  const query = new URLSearchParams({ prefix: "folder/", startsWith: "Été/" });
  const find = () =>
    request(app).get(`/api/buckets/documents/objects?${query}`).set("x-s3-server-id", server.id);
  const first = (await find().expect(200)).body;
  assert.deepEqual(first.prefixes, []);
  assert.deepEqual(
    first.objects.map((item: { key: string }) => item.key),
    ["folder/Été/hello.txt"],
  );
  assert.equal(first.next_token, "page-two");
  query.set("continuationToken", first.next_token);
  assert.equal((await find().expect(200)).body.next_token, null);
  await find().set("x-s3-server-revision", "stale").expect(412);
});

test("direct buckets bypass discovery and probe only their configured prefixes", async (t) => {
  const { store } = await fixture(t);
  const probes: unknown[] = [];
  const app = createApp(store, {
    clientFactory: (input, credentials) => {
      const client = factory(input, credentials);
      mockSend(client, (command) => {
        assert.equal(command.name, "ListObjectsV2Command");
        probes.push(command.input);
        return {};
      });
      return client;
    },
  });
  const draft = { ...config, direct_buckets: [{ name: "documents", prefix: "team/" }] };
  await request(app).post("/api/servers/test").send(draft).expect(200);
  assert.deepEqual(probes, [{ Bucket: "documents", Prefix: "team/", MaxKeys: 1 }]);
  const saved = (await request(app).post("/api/servers").send(draft).expect(201)).body;
  assert.deepEqual(saved.direct_buckets, draft.direct_buckets);
  const buckets = await request(app)
    .get("/api/buckets")
    .set("x-s3-server-id", saved.id)
    .expect(200);
  assert.deepEqual(buckets.body.buckets, [{ name: "documents" }]);
  assert.equal(probes.length, 1);
  const updated = await request(app).put(`/api/servers/${saved.id}`).send(config).expect(200);
  assert.deepEqual(updated.body.direct_buckets, draft.direct_buckets);
  const cleared = await request(app)
    .put(`/api/servers/${saved.id}`)
    .send({
      ...config,
      direct_buckets: [],
    })
    .expect(200);
  assert.deepEqual(cleared.body.direct_buckets, []);
});

test("proxy identity enforces scope and roles and records write outcomes", async (t) => {
  const { store } = await fixture(t);
  const server = await store.save({
    ...config,
    direct_buckets: [{ name: "documents" }, { name: "private" }],
  });
  await store.save({ ...config, name: "Other connection" });
  const issuer = "https://identity.example.org/realms/test";
  const accessPolicy = {
    issuer,
    proxyAddresses: ["127.0.0.1"],
    users: [
      {
        subject: "reader",
        grants: [{ role: "viewer" as const, serverId: server.id, bucket: "documents" }],
      },
      {
        subject: "editor",
        grants: [{ role: "operator" as const, serverId: server.id, bucket: "documents" }],
      },
      { subject: "owner", grants: [{ role: "admin" as const }] },
    ],
  };
  const app = createApp(store, { clientFactory: factory, accessPolicy });
  const header = "x-stiva-oidc-subject";
  const scope = { "x-s3-server-id": server.id };
  const agent = request(app);
  await agent.get("/api/health/live").expect(200);
  await agent.get("/api/servers").set("x-forwarded-user", "owner").expect(401);
  await agent.get("/api/servers").set(header, "unknown").expect(403);

  const servers = (await agent.get("/api/servers").set(header, "reader").expect(200)).body;
  assert.equal(servers.length, 1);
  assert.deepEqual(servers[0].direct_buckets, [{ name: "documents" }]);
  assert.deepEqual(
    (await agent.get("/api/buckets").set(scope).set(header, "reader").expect(200)).body.buckets,
    [{ name: "documents" }],
  );
  await agent.get("/api/buckets/documents/objects").set(scope).set(header, "reader").expect(200);
  await agent.get("/api/buckets/private/objects").set(scope).set(header, "reader").expect(403);
  await agent
    .get("/api/stream/download?bucket=private&key=hello.txt")
    .set(scope)
    .set(header, "reader")
    .expect(403);
  await agent
    .put("/API/STREAM/UPLOAD/?bucket=documents&key=file")
    .set(scope)
    .set(header, "reader")
    .send("file")
    .expect(403);
  await agent.post("/api/servers/test").set(header, "editor").send(config).expect(403);
  await agent
    .post("/api/presigned-url/download")
    .set(scope)
    .set(header, "editor")
    .send({ bucket: "documents", key: "hello.txt" })
    .expect(403);
  await agent
    .delete("/api/buckets/documents/versions")
    .set(scope)
    .set(header, "editor")
    .send({})
    .expect(403);
  await agent.get("/api/audit").set(header, "editor").expect(403);

  const folder = await agent
    .post("/api/buckets/documents/folders")
    .set(scope)
    .set(header, "editor")
    .send({ key: "team/" })
    .expect(201);
  const signed = await agent
    .post("/api/presigned-url/download")
    .set(scope)
    .set(header, "owner")
    .send({ bucket: "documents", key: "hello.txt" })
    .expect(200);
  const deletion = await agent
    .delete("/api/buckets/documents/objects")
    .set(scope)
    .set(header, "owner")
    .send({ keys: ["hello.txt", "denied"] })
    .expect(200);
  await app.locals.waitForStorage();
  const audit = (await agent.get("/api/audit").set(header, "owner").expect(200)).body.events;
  assert.equal(audit.length, 3);
  for (const [response, subject, outcome] of [
    [folder, "editor", "succeeded"],
    [signed, "owner", "link-issued"],
    [deletion, "owner", "partial"],
  ] as const) {
    const event = required(
      audit.find((item: { id: string }) => item.id === response.headers["x-stiva-operation-id"]),
    );
    assert.equal(event.subject, subject);
    assert.equal(event.outcome, outcome);
    assert.equal(event.issuer, issuer);
    assert.equal(event.server_id, server.id);
    assert.equal(event.bucket, "documents");
  }
  assert.ok(!JSON.stringify(audit).includes(signed.body.url));

  const untrusted = createApp(store, {
    accessPolicy: { ...accessPolicy, proxyAddresses: ["192.0.2.10"] },
    trustProxy: "127.0.0.1",
  });
  await request(untrusted)
    .get("/api/servers")
    .set(header, "owner")
    .set("x-forwarded-for", "192.0.2.10")
    .expect(401);
});

test("protected uploads and folder deletions send the observed condition to storage", async (t) => {
  const { store } = await fixture(t);
  store.setManaged([{ ...config, id: "protected", conditional_writes: true }]);
  const writes: string[] = [];
  const app = createApp(store, {
    clientFactory: (input, credentials) => {
      const client = factory(input, credentials);
      mockSend(client, ({ name, input }) => {
        switch (name) {
          case "PutObjectCommand":
            writes.push(input.IfMatch ?? input.IfNoneMatch ?? "unprotected");
            if (input.IfMatch)
              throw Object.assign(new Error("Conflict"), { $metadata: { httpStatusCode: 412 } });
            return {};
          case "CreateMultipartUploadCommand":
            return { UploadId: "fixture" };
          case "UploadPartCommand":
            return { ETag: '"part"' };
          case "CompleteMultipartUploadCommand":
            assert.equal(input.IfNoneMatch, "*");
            throw Object.assign(new Error("Conflict"), { $metadata: { httpStatusCode: 409 } });
          case "AbortMultipartUploadCommand":
            writes.push("aborted");
            return {};
          case "ListObjectsV2Command":
            return {
              Contents: [
                { Key: "team/first", ETag: '"observed-first"' },
                { Key: "team/second", ETag: '"observed-second"' },
              ],
            };
          case "DeleteObjectsCommand":
            assert.deepEqual(input.Delete?.Objects, [
              { Key: "team/first", ETag: '"observed-first"' },
              { Key: "team/second", ETag: '"observed-second"' },
            ]);
            return {
              Deleted: [{ Key: "team/second" }],
              Errors: [{ Key: "team/first", Code: "PreconditionFailed" }],
            };
          default:
            throw new Error(`Unexpected ${name}`);
        }
      });
      return client;
    },
  });
  const agent = request(app);
  const scope = { "x-s3-server-id": "managed:protected" };
  const upload = () =>
    agent
      .put("/api/stream/upload?bucket=documents&key=object")
      .set(scope)
      .type("application/octet-stream");
  await upload().send("test").expect(400);
  await upload().set("If-Match", "*").send("test").expect(400);
  await upload().set("If-None-Match", "*").send("test").expect(201);
  await upload().set("If-Match", '"observed"').send("test").expect(412);
  await upload()
    .set("If-None-Match", "*")
    .send(Buffer.alloc(9 * 1024 * 1024))
    .expect(409);
  assert.deepEqual(writes, ["*", '"observed"', "aborted"]);

  const sign = () =>
    agent.post("/api/presigned-url/upload").set(scope).send({ bucket: "documents", key: "object" });
  await sign().expect(400);
  const signed = (await sign().set("If-None-Match", "*").expect(200)).body;
  assert.equal(signed.required_headers["If-None-Match"], "*");
  assert.match(new URL(signed.url).searchParams.get("X-Amz-SignedHeaders") ?? "", /if-none-match/);

  const preview = (
    await agent
      .get("/api/buckets/documents/folders/delete-preview?prefix=team%2F")
      .set(scope)
      .expect(200)
  ).body;
  const removed = await agent
    .delete("/api/buckets/documents/folders")
    .set(scope)
    .send({
      prefix: "team/",
      confirmation: "team/",
      preview_token: preview.preview_token,
    })
    .expect(200);
  assert.deepEqual(removed.body, {
    deleted: ["team/second"],
    errors: [{ key: "team/first", code: "ObjectChanged" }],
  });
});

test("server-side copy requires scoped access and protects the destination for both copy paths", async (t) => {
  const { store } = await fixture(t);
  store.setManaged([{ ...config, id: "copy", conditional_copy: true }]);
  const serverId = "managed:copy";
  const completed: string[] = [];
  const app = createApp(store, {
    accessPolicy: {
      issuer: "https://identity.example.org/realms/test",
      proxyAddresses: ["127.0.0.1"],
      users: [
        {
          subject: "editor",
          grants: [
            { role: "viewer", serverId, bucket: "source" },
            { role: "operator", serverId, bucket: "destination" },
          ],
        },
      ],
    },
    clientFactory: (input, credentials) => {
      const client = factory(input, credentials);
      mockSend(client, (call) => {
        switch (call.name) {
          case "HeadObjectCommand":
            assert.equal(call.input.Bucket, "source");
            return {
              ETag: '"source-tag"',
              ContentLength: call.input.Key === "large" ? 5 * 1024 ** 3 + 1 : 4,
              ServerSideEncryption: "aws:kms",
              SSEKMSKeyId: "source-kms",
            };
          case "CopyObjectCommand":
            assert.equal(call.input.Bucket, "destination");
            assert.equal(call.input.CopySource, "source/team/%C3%A8%20file.txt");
            assert.equal(call.input.CopySourceIfMatch, '"source-tag"');
            assert.equal(call.input.IfNoneMatch, "*");
            assert.equal(call.input.SSEKMSKeyId, undefined);
            assert.equal(call.input.TaggingDirective, "COPY");
            if (call.input.Key === "occupied")
              throw Object.assign(new Error("PreconditionFailed"), {
                $metadata: { httpStatusCode: 412 },
              });
            return { CopyObjectResult: { ETag: '"copied"' } };
          case "GetObjectTaggingCommand":
            assert.equal(call.input.Bucket, "source");
            return { TagSet: [{ Key: "team", Value: "one" }] };
          case "CreateMultipartUploadCommand":
            assert.equal(call.input.Bucket, "destination");
            assert.equal(call.input.SSEKMSKeyId, undefined);
            assert.equal(call.input.Tagging, "team=one");
            return { UploadId: "copy-upload" };
          case "UploadPartCopyCommand":
            assert.equal(call.input.CopySourceIfMatch, '"source-tag"');
            return { CopyPartResult: { ETag: '"copied-part"' } };
          case "CompleteMultipartUploadCommand":
            assert.equal(call.input.IfNoneMatch, "*");
            completed.push("complete");
            throw Object.assign(new Error("PreconditionFailed"), {
              $metadata: { httpStatusCode: 412 },
            });
          case "AbortMultipartUploadCommand":
            assert.equal(call.input.UploadId, "copy-upload");
            completed.push("abort");
            return {};
          default:
            throw new Error(`Unexpected ${call.name}`);
        }
      });
      return client;
    },
  });
  const copy = (key: string, bucket: string, destinationKey: string) =>
    request(app)
      .post("/api/buckets/source/objects/copy")
      .set("x-s3-server-id", serverId)
      .set("x-stiva-oidc-subject", "editor")
      .send({ key, destination: { bucket, key: destinationKey } });
  await copy("team/è file.txt", "other", "copy").expect(403);
  await copy("team/è file.txt", "destination", "occupied").expect(412);
  await copy("team/è file.txt", "destination", "copy").expect(201, {
    bucket: "destination",
    key: "copy",
  });
  await copy("large", "destination", "copy-large").expect(412);
  assert.deepEqual(completed, ["complete", "abort"]);
  await app.locals.waitForStorage();
});

test("rename copies before conditional removal and distinguishes partial results", async (t) => {
  const { store } = await fixture(t);
  store.setManaged([{ ...config, id: "rename", conditional_copy: true, conditional_writes: true }]);
  let copyFails = false;
  let removeError: Error | undefined;
  let commands: string[] = [];
  const app = createApp(store, {
    clientFactory: (input, credentials, attempts) => {
      assert.equal(attempts, 1);
      const client = factory(input, credentials);
      mockSend(client, (call) => {
        commands.push(call.name);
        switch (call.name) {
          case "HeadObjectCommand":
            return { ETag: '"observed"', ContentLength: 1 };
          case "CopyObjectCommand":
            assert.equal(call.input.Key, "new");
            assert.equal(call.input.IfNoneMatch, "*");
            assert.equal(call.input.CopySourceIfMatch, '"observed"');
            if (copyFails)
              throw Object.assign(new Error("Copy conflict"), {
                $metadata: { httpStatusCode: 412 },
              });
            return { CopyObjectResult: { ETag: '"copy"' } };
          case "DeleteObjectCommand":
            assert.equal(call.input.Key, "old");
            assert.equal(call.input.IfMatch, '"observed"');
            if (removeError) throw removeError;
            return {};
          default:
            throw new Error(`Unexpected ${call.name}`);
        }
      });
      return client;
    },
  });
  const source = { bucket: "documents", key: "old" };
  const destination = { bucket: "documents", key: "new" };
  const rename = () =>
    request(app)
      .post("/api/buckets/documents/objects/rename")
      .set("x-s3-server-id", "managed:rename")
      .send({ key: source.key, destination });

  copyFails = true;
  await rename().expect(412);
  assert.deepEqual(commands, ["HeadObjectCommand", "CopyObjectCommand"]);
  copyFails = false;
  commands = [];
  await rename().expect(201, { source, destination, source_status: "removed" });
  assert.deepEqual(commands, ["HeadObjectCommand", "CopyObjectCommand", "DeleteObjectCommand"]);

  removeError = Object.assign(new Error("Changed"), { $metadata: { httpStatusCode: 412 } });
  await rename().expect(200, { source, destination, source_status: "retained" });
  removeError = new Error("Socket closed without a response");
  await rename().expect(200, { source, destination, source_status: "unconfirmed" });

  await request(app)
    .post("/api/buckets/documents/objects/rename")
    .set("x-s3-server-id", "managed:rename")
    .send({ key: source.key, destination: { ...destination, bucket: "other" } })
    .expect(400);
});

test("batch copy preserves relative keys and reports independent mixed outcomes", async (t) => {
  const { store } = await fixture(t);
  store.setManaged([{ ...config, id: "batch", conditional_copy: true }]);
  const steps: string[] = [];
  const app = createApp(store, {
    clientFactory: (input, credentials, attempts) => {
      assert.equal(attempts, 1);
      const client = factory(input, credentials);
      mockSend(client, (call) => {
        switch (call.name) {
          case "HeadObjectCommand":
            assert.equal(call.input.Bucket, "source");
            return { ETag: '"observed"', ContentLength: 1 };
          case "CopyObjectCommand": {
            const destination = required(call.input.Key);
            assert.equal(call.input.IfNoneMatch, "*");
            assert.equal(call.input.CopySourceIfMatch, '"observed"');
            steps.push(destination);
            if (destination.endsWith("occupied")) {
              throw Object.assign(new Error("Conflict"), { $metadata: { httpStatusCode: 412 } });
            }
            if (destination.endsWith("unknown")) throw new Error("Socket closed");
            return { CopyObjectResult: { ETag: '"copy"' } };
          }
          default:
            throw new Error(`Unexpected ${call.name}`);
        }
      });
      return client;
    },
  });
  const copy = (input: object) =>
    request(app)
      .post("/api/buckets/source/objects/copy-batch")
      .set("x-s3-server-id", "managed:batch")
      .send(input);
  const input = {
    keys: ["team/occupied", "team/nested/unknown", "team/last"],
    sourcePrefix: "team/",
    destination: { bucket: "archive", prefix: "copies/" },
  };
  await copy({ ...input, keys: ["unrelated/last"] }).expect(400);
  await copy({ ...input, keys: ["team/last", "team/last"] }).expect(400);
  await copy({ ...input, destination: { bucket: "source", prefix: "team/" } }).expect(400);
  assert.deepEqual(steps, []);
  await copy(input).expect(200, {
    items: [
      { sourceKey: "team/occupied", destinationKey: "copies/occupied", outcome: "conflict" },
      {
        sourceKey: "team/nested/unknown",
        destinationKey: "copies/nested/unknown",
        outcome: "unconfirmed",
      },
      { sourceKey: "team/last", destinationKey: "copies/last", outcome: "copied" },
    ],
  });
  assert.deepEqual(steps, ["copies/occupied", "copies/nested/unknown", "copies/last"]);
});

test("downloads resume only with a verified ETag or immutable version", async (t) => {
  const { store } = await fixture(t);
  const server = await store.save(config);
  const calls: [string | undefined, string | undefined][] = [];
  let ignoreRange = false;
  const app = createApp(store, {
    clientFactory: (input, credentials) => {
      const client = factory(input, credentials);
      mockSend(client, (call) => {
        if (call.name === "HeadObjectCommand") return { ContentLength: 5 };
        assert.equal(call.name, "GetObjectCommand");
        const { Range, IfMatch, VersionId } = call.input;
        calls.push([Range, IfMatch]);
        if (IfMatch && IfMatch !== '"current"')
          throw Object.assign(new Error("Changed"), { $metadata: { httpStatusCode: 412 } });
        if (Range === "bytes=100-")
          throw Object.assign(new Error("Invalid range"), { $metadata: { httpStatusCode: 416 } });
        if (Range && !ignoreRange) {
          return {
            Body: Readable.from(["llo"]),
            ContentLength: 3,
            ContentType: "text/plain",
            ContentRange: "bytes 2-4/5",
            ETag: '"current"',
            VersionId,
            $metadata: { httpStatusCode: 206 },
          };
        }
        return {
          Body: Readable.from(["hello"]),
          ContentLength: 5,
          ETag: '"current"',
          ContentType: "text/plain",
        };
      });
      return client;
    },
  });
  const get = (extra = "") =>
    request(app)
      .get(`/api/stream/download?bucket=documents&key=hello.txt${extra}`)
      .set("x-s3-server-id", server.id)
      .buffer(true);
  const full = await get().expect(200).expect("Accept-Ranges", "bytes").expect("ETag", '"current"');
  assert.equal(full.body.toString(), "hello");
  await get().set("Range", "bytes=2-").expect(428);
  await get("&versionId=null").set("Range", "bytes=2-").expect(428);
  await get().set("Range", "bytes=0-1,3-4").expect(416);
  const partial = await get()
    .set("Range", "bytes=2-")
    .set("If-Range", '"current"')
    .expect(206)
    .expect("Content-Range", "bytes 2-4/5")
    .expect("Content-Length", "3");
  assert.equal(partial.body.toString(), "llo");
  await get("&versionId=immutable").set("Range", "bytes=-3").expect(206);
  const stale = await get().set("Range", "bytes=2-").set("If-Range", '"old"').expect(200);
  assert.equal(stale.body.toString(), "hello");
  await get().set("Range", "bytes=2-").set("If-Match", '"old"').expect(412);
  await get()
    .set("Range", "bytes=100-")
    .set("If-Match", '"current"')
    .expect(416)
    .expect("Content-Range", "bytes */5");
  await get("&preview=true").set("Range", "bytes=2-").expect(200);
  assert.deepEqual(calls, [
    [undefined, undefined],
    ["bytes=2-", '"current"'],
    ["bytes=-3", undefined],
    ["bytes=2-", '"old"'],
    [undefined, undefined],
    ["bytes=2-", '"old"'],
    ["bytes=100-", '"current"'],
    ["bytes=0-1048575", undefined],
  ]);
  ignoreRange = true;
  await get().set("Range", "bytes=2-").set("If-Range", '"current"').expect(502);
});

test("desktop resumable uploads reconcile persisted parts and reject a different file", async (t) => {
  const { store, directory } = await fixture(t);
  const server = await store.save(config);
  const token = "desktop-upload-test-token";
  const fingerprint = "a".repeat(64);
  const tag = '"part-one"';
  const commands: string[] = [];
  let uploaded = false;
  let remoteTag = tag;
  const desktop = () =>
    createApp(store, {
      desktopDirectory: directory,
      desktopToken: token,
      clientFactory: (input, credentials) => {
        const client = factory(input, credentials);
        mockSend(client, (call) => {
          commands.push(call.name);
          switch (call.name) {
            case "CreateMultipartUploadCommand":
              return { UploadId: "remote" };
            case "UploadPartCommand":
              uploaded = true;
              return { ETag: tag };
            case "ListPartsCommand":
              return { Parts: uploaded ? [{ PartNumber: 1, ETag: remoteTag, Size: 3 }] : [] };
            case "CompleteMultipartUploadCommand":
              assert.deepEqual(call.input.MultipartUpload?.Parts, [{ PartNumber: 1, ETag: tag }]);
              return { ETag: tag };
            default:
              throw new Error(`Unexpected ${call.name}`);
          }
        });
        return client;
      },
    });
  let app = desktop();
  const scope = { "x-s3-server-id": server.id, "x-stiva-desktop-token": token };
  const endpoint = "/api/resumable-uploads";
  const started = (
    await request(app)
      .post(endpoint)
      .set(scope)
      .send({
        bucket: "documents",
        key: "note.txt",
        size: 3,
        fingerprint,
        condition: {},
        contentType: "text/plain",
      })
      .expect(201)
  ).body;
  const inactive = `${endpoint}/inactive`;
  await request(app).get(inactive).set(scope).expect(200, []);
  await request(app)
    .delete(`${inactive}/${started.id}`)
    .set(scope)
    .send({ providerChecked: true })
    .expect(409);
  const sessionsFile = path.join(directory, "resumable-uploads.json");
  const sessions = JSON.parse(await readFile(sessionsFile, "utf8"));
  sessions[0].expiresAt = Date.now() - 1;
  await writeFile(sessionsFile, JSON.stringify(sessions));
  const expired = await request(app).get(inactive).set(scope).expect(200);
  assert.equal(expired.body[0].id, started.id);
  sessions[0].expiresAt = Date.now() + 60000;
  await writeFile(sessionsFile, JSON.stringify(sessions));
  const session = `${endpoint}/${started.id}`;
  const part = () =>
    request(app)
      .put(`${session}/part?number=1`)
      .set(scope)
      .set("x-stiva-file-fingerprint", fingerprint)
      .type("application/octet-stream");
  await part().set("x-stiva-part-sha256", "wrong").send(Buffer.from("abc")).expect(400);
  assert.deepEqual(commands, ["CreateMultipartUploadCommand"]);
  await part()
    .set("x-stiva-part-sha256", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    .send(Buffer.from("abc"))
    .expect(200);
  app = desktop();
  const status = (value: string) =>
    request(app).post(`${session}/status`).set(scope).send({ fingerprint: value });
  await request(app).get(endpoint).set("x-s3-server-id", server.id).expect(403);
  await status("b".repeat(64)).expect(409);
  remoteTag = '"changed"';
  await status(fingerprint).expect(200, { parts: [] });
  remoteTag = tag;
  await status(fingerprint).expect(200, { parts: [1] });
  await request(app).post(`${session}/complete`).set(scope).send({ fingerprint }).expect(200);
  await request(app).get(endpoint).set(scope).expect(200, []);
});

test("web resume isolates browser profiles and authenticated upload owners", async (t) => {
  const { store, directory } = await fixture(t);
  const server = await store.save(config);
  const scope = { "x-s3-server-id": server.id };
  const fingerprint = "a".repeat(64);
  const input = {
    bucket: "documents",
    key: "note.txt",
    size: 3,
    fingerprint,
    condition: {},
    contentType: "text/plain",
  };
  const endpoint = "/api/resumable-uploads";
  const clientFactory: ClientFactory = (config, credentials) => {
    const client = factory(config, credentials);
    mockSend(client, (call) => {
      if (call.name === "CreateMultipartUploadCommand") return { UploadId: "remote" };
      if (call.name === "AbortMultipartUploadCommand") return {};
      throw new Error(`Unexpected ${call.name}`);
    });
    return client;
  };
  const shared = () => createApp(store, { clientFactory, resumableDirectory: directory });
  let app = shared();
  const started = await request(app).post(endpoint).set(scope).send(input).expect(201);
  const cookie = String(started.headers["set-cookie"][0]).split(";")[0];
  assert.match(String(started.headers["set-cookie"][0]), /HttpOnly; SameSite=Strict/);
  app = shared();
  await request(app).get(endpoint).set(scope).expect(200, []);
  await request(app).post(`${endpoint}/${started.body.id}/cancel`).set(scope).expect(404);
  await request(app).get(endpoint).set(scope).set("Cookie", cookie).expect(200, [started.body]);
  await request(app)
    .post(`${endpoint}/${started.body.id}/cancel`)
    .set(scope)
    .set("Cookie", cookie)
    .expect(200);

  const workspace = createApp(store, {
    clientFactory,
    resumableDirectory: directory,
    accessPolicy: {
      issuer: "https://identity.example.org/realms/test",
      proxyAddresses: ["127.0.0.1"],
      users: [
        {
          subject: "first",
          grants: [{ role: "operator", serverId: server.id, bucket: input.bucket }],
        },
        {
          subject: "second",
          grants: [{ role: "operator", serverId: server.id, bucket: input.bucket }],
        },
        {
          subject: "reader",
          grants: [{ role: "viewer", serverId: server.id, bucket: input.bucket }],
        },
      ],
    },
  });
  const as = (subject: string) => ({ ...scope, "x-stiva-oidc-subject": subject });
  await request(workspace).post(endpoint).set(as("reader")).send(input).expect(403);
  await request(workspace)
    .post(endpoint)
    .set(as("first"))
    .send({ ...input, bucket: "restricted" })
    .expect(403);
  const saved = await request(workspace).post(endpoint).set(as("first")).send(input).expect(201);
  await request(workspace).get(endpoint).set(as("second")).expect(200, []);
  await request(workspace)
    .post(`${endpoint}/${saved.body.id}/cancel`)
    .set(as("second"))
    .expect(404);
  await request(workspace).get(endpoint).set(as("first")).expect(200, [saved.body]);
  await request(workspace).post(`${endpoint}/${saved.body.id}/cancel`).set(as("first")).expect(200);
  await workspace.locals.waitForStorage();
});

test("opt-in transfer checksums verify simple uploads, multipart uploads and object reads", async (t) => {
  const { store } = await fixture(t);
  store.setManaged([{ ...config, id: "checksum", verify_checksums: true }]);
  const tag = "part";
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("base64");
  const expected = sha(Buffer.from("hello"));
  let outcome: "verified" | "failed" | "unavailable" = "verified";
  const app = createApp(store, {
    clientFactory: (input, credentials) => {
      const client = factory(input, credentials);
      mockSend(client, (call) => {
        switch (call.name) {
          case "PutObjectCommand":
            assert.equal(call.input.ChecksumSHA256, expected);
            return {
              ChecksumSHA256:
                outcome === "verified" ? expected : outcome === "failed" ? "different" : undefined,
            };
          case "CreateMultipartUploadCommand":
            assert.equal(call.input.ChecksumAlgorithm, "SHA256");
            assert.equal(call.input.ChecksumType, "COMPOSITE");
            return { UploadId: "checksum-fixture" };
          case "UploadPartCommand":
            assert.ok(call.input.Body instanceof Uint8Array);
            assert.equal(call.input.ChecksumSHA256, sha(call.input.Body));
            return { ETag: tag, ChecksumSHA256: call.input.ChecksumSHA256 };
          case "CompleteMultipartUploadCommand": {
            const parts = required(call.input.MultipartUpload?.Parts);
            const composite = sha(
              Buffer.concat(
                parts.map((part) => Buffer.from(required(part.ChecksumSHA256), "base64")),
              ),
            );
            return { ChecksumSHA256: `${composite}-${parts.length}` };
          }
          case "GetObjectCommand":
            assert.equal(call.input.ChecksumMode, "ENABLED");
            return {
              Body: Readable.from([Buffer.from("hello")]),
              ETag: '"source"',
              ContentLength: 5,
              ChecksumType: outcome === "unavailable" ? "COMPOSITE" : "FULL_OBJECT",
              ChecksumSHA256: outcome === "failed" ? "different" : expected,
            };
          default:
            throw new Error(`Unexpected ${call.name}`);
        }
      });
      return client;
    },
  });
  const scope = { "x-s3-server-id": "managed:checksum" };
  const upload = (content: Buffer) =>
    request(app)
      .put("/api/stream/upload?bucket=documents&key=hello")
      .set(scope)
      .type("application/octet-stream")
      .send(content);
  const verified = () =>
    request(app).get("/api/buckets/documents/objects/checksum?key=hello").set(scope);
  await upload(Buffer.from("hello")).expect(201, { key: "hello", integrity: "verified" });
  await upload(Buffer.alloc(9 * 1024 * 1024)).expect(201, { key: "hello", integrity: "verified" });
  await verified().expect(200, { integrity: "verified" });
  const download = await request(app)
    .get("/api/stream/download?bucket=documents&key=hello")
    .set(scope)
    .expect(200);
  assert.equal(download.headers["accept-ranges"], undefined);
  assert.equal(download.headers.etag, undefined);
  outcome = "failed";
  assert.equal(
    (await upload(Buffer.from("hello")).expect(502)).body.error.code,
    "CHECKSUM_MISMATCH",
  );
  await verified().expect(200, { integrity: "failed" });
  await assert.rejects(
    request(app).get("/api/stream/download?bucket=documents&key=hello").set(scope).buffer(true),
    /aborted|socket hang up/,
  );
  outcome = "unavailable";
  await upload(Buffer.from("hello")).expect(201, { key: "hello", integrity: "unavailable" });
  await verified().expect(200, { integrity: "unavailable" });
});

test("storage inspection returns lifecycle and versioning independently and reads versioned tags", async (t) => {
  const { store } = await fixture(t);
  const server = await store.save(config);
  let lifecycle: "rules" | "denied" | "missing" = "rules";
  const app = createApp(store, {
    clientFactory: (input, credentials) => {
      const client = factory(input, credentials);
      mockSend(client, (call) => {
        switch (call.name) {
          case "GetBucketVersioningCommand":
            return { Status: "Suspended", MFADelete: "Disabled" };
          case "GetBucketLifecycleConfigurationCommand":
            if (lifecycle === "denied")
              throw Object.assign(new Error("private"), { name: "AccessDenied" });
            if (lifecycle === "missing")
              throw Object.assign(new Error("no rules"), { name: "NoSuchLifecycleConfiguration" });
            return {
              Rules: [
                {
                  ID: "archive",
                  Status: "Enabled",
                  Filter: {
                    And: {
                      Prefix: "team/",
                      Tags: [{ Key: "tier", Value: "archive" }],
                      ObjectSizeGreaterThan: 10,
                    },
                  },
                  Transitions: [{ Days: 30, StorageClass: "GLACIER" }],
                  NoncurrentVersionExpiration: { NoncurrentDays: 90, NewerNoncurrentVersions: 3 },
                },
              ],
            };
          case "GetObjectTaggingCommand":
            assert.equal(call.input.VersionId, "v1");
            assert.equal(call.input.Key, "team/hello.txt");
            return { TagSet: [{ Key: "tier", Value: "archive" }] };
          default:
            throw new Error(`Unexpected ${call.name}`);
        }
      });
      return client;
    },
  });
  const scope = { "x-s3-server-id": server.id };
  const settings = () => request(app).get("/api/buckets/documents/settings").set(scope);
  const inspected = (await settings().expect(200)).body;
  assert.deepEqual(inspected.versioning, {
    status: "available",
    data: { state: "Suspended", mfaDelete: "Disabled" },
  });
  assert.deepEqual(inspected.lifecycle, {
    status: "available",
    data: [
      {
        id: "archive",
        state: "Enabled",
        conditions: [
          { label: "Prefix", value: "team/" },
          { label: "Tag", value: "tier = archive" },
          { label: "Size greater than", value: "10 bytes" },
        ],
        actions: [
          { label: "Transition current objects", value: "GLACIER · after 30 days" },
          { label: "Expire noncurrent versions", value: "after 90 days · retain 3 newer versions" },
        ],
      },
    ],
  });
  lifecycle = "denied";
  await settings().expect(200, {
    versioning: inspected.versioning,
    lifecycle: { status: "denied" },
  });
  lifecycle = "missing";
  await settings().expect(200, {
    versioning: inspected.versioning,
    lifecycle: { status: "available", data: [] },
  });
  await request(app)
    .get("/api/buckets/documents/objects/tags?key=team%2Fhello.txt&versionId=v1")
    .set(scope)
    .expect(200, { status: "available", data: [{ key: "tier", value: "archive" }] });
});

test("prefix reports aggregate available sizes and identify incomplete provider scans", async (t) => {
  const { store } = await fixture(t);
  const server = await store.save(config);
  const tokens: (string | undefined)[] = [];
  let incomplete = false;
  const app = createApp(store, {
    clientFactory: (input, credentials) => {
      const client = factory(input, credentials);
      mockSend(client, (call) => {
        assert.equal(call.name, "ListObjectsV2Command");
        assert.equal(call.input.Prefix, "team/");
        assert.equal(call.input.Delimiter, undefined);
        tokens.push(call.input.ContinuationToken);
        if (!call.input.ContinuationToken)
          return {
            IsTruncated: true,
            NextContinuationToken: "page",
            Contents: [
              {
                Key: "team/a",
                Size: Number.MAX_SAFE_INTEGER,
                LastModified: new Date("2026-11-29T00:00:00Z"),
                StorageClass: "STANDARD",
              },
              { Key: "outside", Size: 100 },
            ],
          };
        if (incomplete) throw new Error("storage unavailable");
        return {
          IsTruncated: false,
          Contents: [
            { Key: "team/a", Size: 4 },
            { Key: "team/b", Size: 10 },
            { Key: "team/nested/unknown" },
          ],
        };
      });
      return client;
    },
  });
  const report = () =>
    request(app)
      .get("/api/buckets/documents/prefix-report?prefix=team%2F")
      .set("x-s3-server-id", server.id);
  const complete = (await report().expect(200)).body;
  assert.equal(complete.incomplete, null);
  assert.equal(complete.totalBytes, (BigInt(Number.MAX_SAFE_INTEGER) + 10n).toString());
  assert.equal(complete.unknownSizes, 1);
  assert.deepEqual(
    complete.objects.map((item: { key: string }) => item.key),
    ["team/a", "team/b", "team/nested/unknown"],
  );
  assert.deepEqual(tokens, [undefined, "page"]);

  incomplete = true;
  const partial = (await report().expect(200)).body;
  assert.equal(partial.incomplete, "storage_error");
  assert.equal(partial.objects.length, 1);
});

test("S3 Inventory verifies the manifest checksum and scope before listing files", async (t) => {
  const { store } = await fixture(t);
  const server = await store.save(config);
  const destination = "archive";
  const base = "inventory/documents/daily";
  const key = `${base}/2026-11-29T10-00Z/manifest.json`;
  const file = { key: `${base}/data/part.csv.gz`, size: 42 };
  const data = {
    sourceBucket: "documents",
    destinationBucket: "arn:aws:s3:::archive",
    fileFormat: "CSV",
    fileSchema: "Bucket, Key, Size",
    creationTimestamp: String(Date.parse("2026-11-29T10:00:00Z")),
    files: [file],
  };
  let payload = JSON.stringify(data);
  let checksumValid = true;
  const read: string[] = [];
  const app = createApp(store, {
    accessPolicy: {
      issuer: "https://identity.example.org/realms/test",
      proxyAddresses: ["127.0.0.1"],
      users: [
        {
          subject: "both",
          grants: ["documents", destination].map((bucket) => ({
            role: "viewer" as const,
            serverId: server.id,
            bucket,
          })),
        },
        {
          subject: "source-only",
          grants: [{ role: "viewer", serverId: server.id, bucket: "documents" }],
        },
      ],
    },
    clientFactory: (input, credentials) => {
      const client = factory(input, credentials);
      mockSend(client, (call) => {
        assert.equal(call.name, "GetObjectCommand");
        assert.equal(call.input.Bucket, destination);
        const requested = required(call.input.Key);
        read.push(requested);
        if (requested === key) return { Body: Readable.from([Buffer.from(payload)]) };
        assert.equal(requested, key.replace("manifest.json", "manifest.checksum"));
        const checksum = checksumValid
          ? createHash("md5").update(payload).digest("hex")
          : "a".repeat(32);
        return { Body: Readable.from([Buffer.from(checksum)]) };
      });
      return client;
    },
  });
  const inventory = (subject: string, manifestKey = key) =>
    request(app)
      .get(
        `/api/buckets/documents/inventory?${new URLSearchParams({ bucket: destination, key: manifestKey })}`,
      )
      .set("x-s3-server-id", server.id)
      .set("x-stiva-oidc-subject", subject);
  await inventory("source-only").expect(403);
  await inventory("both", "other.json").expect(400);
  assert.deepEqual(read, []);
  await inventory("both").expect(200, {
    sourceBucket: "documents",
    destinationBucket: destination,
    snapshotAt: "2026-11-29T10:00:00.000Z",
    format: "CSV",
    schema: "Bucket, Key, Size",
    files: [file],
  });
  checksumValid = false;
  assert.equal(
    (await inventory("both").expect(502)).body.error.code,
    "INVENTORY_CHECKSUM_MISMATCH",
  );
  checksumValid = true;
  payload = JSON.stringify({
    ...data,
    files: [{ key: "another-source/data/hidden.csv.gz", size: 42 }],
  });
  await inventory("both").expect(422);
  assert.equal(read.length, 6);
});
