import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import request from "supertest";
import { createApp } from "../server/app.js";
import { loadManagedServers } from "../server/managed-servers.js";
import { Store } from "../server/store.js";

test("managed connections load secrets, stay read-only and coexist with persisted connections", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "stiva-managed-"));
  const store = await Store.open(dir);
  try {
    await writeFile(path.join(dir, "access"), "access\n");
    await writeFile(path.join(dir, "secret"), "secret\n");
    const file = path.join(dir, "servers.json");
    const config = {
      servers: [
        {
          id: "primary",
          name: "Primary",
          endpoint_url: "http://localhost:9000",
          direct_buckets: [{ name: "documents", prefix: "team/" }],
          access_key_file: "access",
          secret_key_file: "secret",
        },
      ],
    };
    await writeFile(file, JSON.stringify(config));
    const inputs = await loadManagedServers(file);
    store.setManaged(inputs);
    const local = await store.save({ ...inputs[0], name: "Local" });
    const app = createApp(store);
    const list = await request(app).get("/api/servers").expect(200);
    assert.equal(list.body.length, 2);
    assert.equal(list.body[0].managed, true);
    assert.equal(list.body[0].id, "managed:primary");
    assert.deepEqual(list.body[0].direct_buckets, config.servers[0].direct_buckets);
    const buckets = await request(app)
      .get("/api/buckets")
      .set("x-s3-server-id", "managed:primary")
      .expect(200);
    assert.deepEqual(buckets.body.buckets, [{ name: "documents" }]);
    assert.ok(!JSON.stringify(list.body).includes('"secret"'));
    const row = await store.row("managed:primary");
    assert.ok(row);
    assert.equal(store.credentials(row).secretAccessKey, "secret");
    const revision = store.revision(row);
    store.setManaged(await loadManagedServers(file));
    const reloaded = await store.row("managed:primary");
    assert.ok(reloaded);
    assert.equal(store.revision(reloaded), revision);
    await request(app).put("/api/servers/managed:primary").send(inputs[0]).expect(403);
    await request(app).delete("/api/servers/managed:primary").expect(403);
    assert.equal(
      await store
        .db("s3_servers")
        .count("* as n")
        .first()
        .then((r) => Number(r?.n)),
      1,
    );
    await writeFile(path.join(dir, "secret"), "rotated");
    store.setManaged(await loadManagedServers(file));
    const rotated = await store.row("managed:primary");
    assert.ok(rotated);
    assert.equal(store.credentials(rotated).secretAccessKey, "rotated");
    assert.notEqual(store.revision(rotated), revision);
    await writeFile(path.join(dir, "secret"), "");
    await assert.rejects(loadManagedServers(file), /Cannot load managed/);
    store.setManaged([]);
    assert.equal(await store.row("managed:primary"), undefined);
    assert.ok(await store.row(local.id));
    await writeFile(file, JSON.stringify({ servers: [config.servers[0], config.servers[0]] }));
    await assert.rejects(loadManagedServers(file), /Cannot load managed/);
    await writeFile(file, '{"secret":"do-not-leak"}');
    await assert.rejects(
      loadManagedServers(file),
      (error: Error) => !error.message.includes("do-not-leak"),
    );
    assert.deepEqual(await loadManagedServers(), []);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("managed AWS web identity signs with one temporary session and redacts configuration", async (t) => {
  const { S3Client } = await import("@aws-sdk/client-s3");
  const { mockSend } = await import("./helpers.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "stiva-web-identity-"));
  const store = await Store.open(dir);
  t.after(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "servers.json");
  const configured = {
    id: "aws-prod",
    name: "Managed AWS",
    auth: "aws_web_identity",
    region: "eu-west-1",
    role_arn: "arn:aws:iam::123456789012:role/stiva-readonly",
    token_file: "private/oidc-token",
    direct_buckets: [{ name: "documents", prefix: "team/" }],
  };
  await writeFile(file, JSON.stringify({ servers: [configured] }));
  const expiration = new Date(Date.now() + 200000);
  const credentials = {
    accessKeyId: "TEMPORARY-AWS-KEY",
    secretAccessKey: "private-sts-secret",
    sessionToken: "private-sts-token",
    expiration,
  };
  let resolutions = 0;
  const loaded = await loadManagedServers(file, (options) => {
    assert.equal(options.tokenFile, path.join(dir, configured.token_file));
    assert.equal(options.roleArn, configured.role_arn);
    return async () => {
      resolutions++;
      return credentials;
    };
  });
  store.setManaged(loaded);
  assert.deepEqual(await store.db("s3_servers").select("id"), []);
  const app = createApp(store, {
    clientFactory: (input, identity) => {
      assert.equal(input.endpoint_url, "https://s3.eu-west-1.amazonaws.com");
      const client = new S3Client({
        endpoint: input.endpoint_url,
        region: input.region,
        credentials: identity,
      });
      mockSend(client, async ({ name }) => {
        assert.equal(name, "ListObjectsV2Command");
        assert.deepEqual(await client.config.credentials(), credentials);
        return {};
      });
      return client;
    },
  });
  const listed = (await request(app).get("/api/servers").expect(200)).body;
  assert.equal(listed[0].authentication, "aws_web_identity");
  assert.equal(listed[0].has_secret_key, false);
  for (const value of [configured.role_arn, configured.token_file, credentials.sessionToken])
    assert.ok(!JSON.stringify(listed).includes(value));

  await request(app)
    .post("/api/servers/test")
    .send({
      id: "managed:aws-prod",
      name: "ignored",
      endpoint_url: "https://example.invalid",
    })
    .expect(200);
  const beforeSigning = resolutions;
  const signed = (
    await request(app)
      .post("/api/presigned-url/download")
      .set("x-s3-server-id", "managed:aws-prod")
      .send({ bucket: "documents", key: "team/file.txt", expiresIn: 3600 })
      .expect(200)
  ).body;
  const url = new URL(signed.url);
  assert.equal(url.hostname, "documents.s3.eu-west-1.amazonaws.com");
  assert.equal(url.searchParams.get("X-Amz-Security-Token"), credentials.sessionToken);
  assert.ok(Number(url.searchParams.get("X-Amz-Expires")) <= 200);
  assert.ok(Date.parse(signed.expires_at) <= expiration.getTime());
  assert.equal(resolutions - beforeSigning, 1, "the signing request resolves credentials once");

  await writeFile(
    file,
    JSON.stringify({ servers: [{ ...configured, endpoint_url: "https://example.invalid" }] }),
  );
  await assert.rejects(loadManagedServers(file), /Cannot load managed/);
  await writeFile(
    file,
    JSON.stringify({
      servers: [{ ...configured, role_arn: "arn:aws-cn:iam::123456789012:role/stiva-readonly" }],
    }),
  );
  await assert.rejects(loadManagedServers(file), /Cannot load managed/);
});
