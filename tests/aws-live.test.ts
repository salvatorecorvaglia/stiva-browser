import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import request from "supertest";
import { createApp } from "../server/app.js";
import { loadManagedServers } from "../server/managed-servers.js";
import { Store } from "../server/store.js";
import { required } from "./helpers.js";

test("AWS live: managed web identity, signed object and generated Inventory snapshot", {
  skip: !process.env.STIVA_AWS_LIVE_CONFIG,
  timeout: 120000,
}, async (t) => {
  const config = required(process.env.STIVA_AWS_LIVE_CONFIG);
  const id = required(process.env.STIVA_AWS_LIVE_SERVER_ID);
  const source = required(process.env.STIVA_AWS_LIVE_BUCKET);
  const key = required(process.env.STIVA_AWS_LIVE_KEY);
  const destination = required(process.env.STIVA_AWS_LIVE_INVENTORY_BUCKET);
  const manifest = required(process.env.STIVA_AWS_LIVE_MANIFEST);
  const directory = await mkdtemp(path.join(tmpdir(), "stiva-aws-live-"));
  const store = await Store.open(directory);
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const managed = await loadManagedServers(config);
  assert.ok(
    managed.find((server) => server.id === id)?.webIdentity,
    "Select an AWS web identity profile",
  );
  store.setManaged(managed);
  const agent = request(createApp(store));
  const scope = { "x-s3-server-id": `managed:${id}` };
  const object = new URLSearchParams({ key });
  const bucketPath = `/api/buckets/${encodeURIComponent(source)}`;
  const metadata = await agent
    .get(`${bucketPath}/objects/metadata?${object}`)
    .set(scope)
    .expect(200);
  assert.ok(metadata.body.size > 0, "Use a nonempty test object");
  const signed = await agent
    .post("/api/presigned-url/download")
    .set(scope)
    .send({ bucket: source, key, expiresIn: 60 })
    .expect(200);
  assert.ok(new URL(signed.body.url).searchParams.has("X-Amz-Security-Token"));
  const response = await fetch(signed.body.url, {
    headers: { Range: "bytes=0-0" },
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, 206);
  assert.equal((await response.arrayBuffer()).byteLength, 1);
  const result = await agent
    .get(`${bucketPath}/inventory?${new URLSearchParams({ bucket: destination, key: manifest })}`)
    .set(scope)
    .expect(200);
  assert.equal(result.body.sourceBucket, source);
  assert.equal(result.body.destinationBucket, destination);
  assert.ok(Number.isFinite(Date.parse(result.body.snapshotAt)));
  assert.ok(result.body.files.length > 0, "Use a generated Inventory snapshot with files");
});
