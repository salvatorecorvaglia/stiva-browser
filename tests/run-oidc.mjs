import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = await mkdtemp(path.join(os.tmpdir(), "stiva-oidc-"));
const fixture = path.join(root, "fixture");
const certificatePath = path.join(fixture, "cert.pem");
const project = `stiva-oidc-${randomUUID().slice(0, 12)}`;
const host = "https://localhost:18443";
const issuer = `${host}/id/realms/stiva-test`;
const password = randomBytes(18).toString("hex");
const users = { viewer: randomUUID(), admin: randomUUID() };
const env = { ...process.env, STIVA_FIXTURE_COOKIE_SECRET: randomBytes(32).toString("base64url") };
const docker = (...args) =>
  execFileSync(
    "docker",
    ["compose", "-p", project, "-f", path.join(root, "compose.yaml"), ...args],
    {
      env,
      stdio: "inherit",
    },
  );
function status(url, ca) {
  return new Promise((resolve) => {
    const request = https.get(url, { ca, rejectUnauthorized: true, timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    request.once("timeout", () => request.destroy());
    request.once("error", () => resolve(0));
  });
}
async function wait(url, accepted, ca) {
  for (let i = 0; i < 120; i++) {
    if (accepted.includes(await status(url, ca))) return;
    await delay(1000);
  }
  throw new Error(`OIDC fixture did not become ready: ${url}`);
}

let launched = false;
try {
  await mkdir(fixture);
  await cp(new URL("./oidc/compose.yaml", import.meta.url), path.join(root, "compose.yaml"));
  const nginx = await readFile(
    new URL("../examples/oidc/nginx-locations.conf", import.meta.url),
    "utf8",
  );
  await writeFile(
    path.join(fixture, "nginx.conf"),
    `
server {
  listen 18443 ssl;
  server_name localhost;
  ssl_certificate /fixture/cert.pem;
  ssl_certificate_key /fixture/key.pem;
  location /id/ {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-Port 18443;
    proxy_set_header X-Forwarded-For $remote_addr;
  }
  location = /fixture-health { proxy_pass http://127.0.0.1:3000/api/health/ready; }
  location = /fixture-oauth { proxy_pass http://127.0.0.1:4180/ping; }
  ${nginx}
}
`,
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
      "-out",
      certificatePath,
      "-keyout",
      path.join(fixture, "key.pem"),
    ],
    { stdio: "ignore" },
  );
  const ca = await readFile(certificatePath);
  await writeFile(
    path.join(fixture, "realm.json"),
    JSON.stringify({
      realm: "stiva-test",
      enabled: true,
      sslRequired: "all",
      clients: [
        {
          clientId: "stiva",
          enabled: true,
          secret: "local-oidc-fixture",
          protocol: "openid-connect",
          standardFlowEnabled: true,
          redirectUris: [`${host}/oauth2/callback`],
        },
      ],
      users: Object.entries(users).map(([username, id]) => ({
        id,
        username,
        enabled: true,
        emailVerified: true,
        email: `${username}@test.invalid`,
        firstName: "Stiva",
        lastName: "Fixture",
        credentials: [{ type: "password", value: password, temporary: false }],
      })),
    }),
  );
  await writeFile(
    path.join(fixture, "access.json"),
    JSON.stringify({
      issuer,
      proxyAddresses: ["127.0.0.1"],
      users: [
        { subject: users.viewer, grants: [{ role: "viewer", serverId: "unused-fixture" }] },
        { subject: users.admin, grants: [{ role: "admin" }] },
      ],
    }),
  );
  launched = true;
  docker("up", "-d", "edge", "identity", "app");
  await wait(`${issuer}/.well-known/openid-configuration`, [200], ca);
  await wait(`${host}/fixture-health`, [200], ca);
  docker("up", "-d", "oauth");
  await wait(`${host}/fixture-oauth`, [200], ca);
  execFileSync("pnpm", ["test:oidc"], {
    stdio: "inherit",
    env: {
      ...env,
      STIVA_OIDC_URL: host,
      STIVA_OIDC_LOCAL_TLS: "1",
      STIVA_OIDC_VIEWER_USER: "viewer",
      STIVA_OIDC_ADMIN_USER: "admin",
      STIVA_OIDC_VIEWER_PASSWORD: password,
      STIVA_OIDC_ADMIN_PASSWORD: password,
    },
  });
} finally {
  try {
    if (launched) docker("down", "--volumes");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
