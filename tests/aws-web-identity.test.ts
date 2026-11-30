import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAwsWebIdentity } from "../server/aws-web-identity.js";
import { HttpError } from "../server/errors.js";

test("AWS web identity shares refreshes, re-reads rotated tokens and fails without fallback", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "stiva-aws-token-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, "projected-token");
  const now = t.mock.method(Date, "now", () => 1000000);
  const received: string[] = [];
  const resolve = createAwsWebIdentity(
    {
      region: "eu-west-1",
      roleArn: "arn:aws:iam::123456789012:role/stiva",
      sessionName: "stiva-prod",
      tokenFile,
    },
    (init) => async () => {
      assert.equal(init.clientConfig.endpoint, "https://sts.eu-west-1.amazonaws.com");
      received.push(init.webIdentityToken);
      if (init.webIdentityToken === "invalid-token")
        throw Object.assign(new Error("private diagnostic"), { name: "InvalidIdentityToken" });
      return {
        accessKeyId: "temporary",
        secretAccessKey: "private",
        sessionToken: init.webIdentityToken,
        expiration: new Date(Date.now() + 3600000),
      };
    },
  );
  const code = (expected: string) => (error: unknown) =>
    error instanceof HttpError && error.code === expected && !error.message.includes("private");
  await assert.rejects(resolve(), code("AWS_STS_TOKEN_UNAVAILABLE"));
  await writeFile(tokenFile, "initial-token\n");
  const [initial, same] = await Promise.all([resolve(), resolve()]);
  assert.equal(initial, same);
  assert.equal(await resolve(), initial);
  assert.deepEqual(received, ["initial-token"]);

  now.mock.mockImplementation(() => 4400000);
  await writeFile(tokenFile, "rotated-token");
  assert.equal((await resolve()).sessionToken, "rotated-token");
  now.mock.mockImplementation(() => 8100000);
  await writeFile(tokenFile, "invalid-token");
  await assert.rejects(resolve(), code("AWS_STS_IDENTITY_REJECTED"));
  assert.deepEqual(received, ["initial-token", "rotated-token", "invalid-token"]);
});
