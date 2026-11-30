import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import knex, { type Knex } from "knex";
import type { WebIdentityProvider } from "./aws-web-identity.js";
import { CredentialCipher } from "./credentials.js";
import { HttpError } from "./errors.js";
import { serversMigration } from "./migrations/001_servers.js";

import { directBucketsMigration } from "./migrations/002_direct_buckets.js";

import { auditMigration } from "./migrations/003_audit.js";

export { type ServerInput, serverInput } from "../shared/contracts.js";

import { directBucketsSchema, type ServerInput } from "../shared/contracts.js";
export interface ServerRow {
  conditional_writes?: boolean;
  conditional_copy?: boolean;
  verify_checksums?: boolean;
  direct_buckets?: string | null;
  id: string;
  name: string;
  endpoint_url: string;
  region: string;
  access_key: string;
  secret_key: string;
  force_path_style: boolean | number;
  created_at: string;
  updated_at: string;
}

export type ManagedServerInput = ServerInput & {
  id: string;
  webIdentity?: WebIdentityProvider;
  webIdentityScope?: string;
  conditional_writes?: boolean;
  conditional_copy?: boolean;
  verify_checksums?: boolean;
};

export class Store {
  private managedRevisions = new Map<string, string>();
  private managed = new Map<string, ServerRow>();
  private webIdentities = new Map<string, WebIdentityProvider>();

  setManaged(inputs: ManagedServerInput[]) {
    const rows = new Map<string, ServerRow>();
    const identities = new Map<string, WebIdentityProvider>();
    const revisions = new Map<string, string>();
    for (const { webIdentity, webIdentityScope, ...input } of inputs) {
      if (!webIdentity && (!input.access_key || !input.secret_key))
        throw new Error("Managed credentials required");
      const id = `managed:${input.id}`;
      if (rows.has(id)) throw new Error("Duplicate managed server ID");
      if (webIdentity) identities.set(id, webIdentity);
      revisions.set(
        id,
        this.cipher.revision(
          JSON.stringify([
            id,
            input.name,
            input.endpoint_url,
            input.region,
            input.force_path_style,
            input.access_key,
            input.secret_key,
            webIdentityScope,
            input.direct_buckets,
            !!input.conditional_copy,
            !!input.conditional_writes,
            !!input.verify_checksums,
          ]),
        ),
      );
      rows.set(id, {
        ...input,
        direct_buckets: input.direct_buckets?.length ? JSON.stringify(input.direct_buckets) : null,
        id,
        access_key: webIdentity ? "" : this.cipher.encrypt(input.access_key ?? ""),
        secret_key: webIdentity ? "" : this.cipher.encrypt(input.secret_key ?? ""),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    }
    this.managed = rows;
    this.managedRevisions = revisions;
    this.webIdentities = identities;
  }

  assertMutable(id: string) {
    if (id.startsWith("managed:")) throw new HttpError(403, "Server is managed by configuration");
  }
  private constructor(
    public db: Knex,
    private cipher: CredentialCipher,
  ) {}

  static async open(directory: string, databaseUri?: string) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (databaseUri && !["postgres:", "postgresql:"].includes(new URL(databaseUri).protocol)) {
      throw new Error("DB_URI must be a PostgreSQL connection URI");
    }
    const db = knex(
      databaseUri
        ? {
            client: "pg",
            connection: databaseUri,
            pool: { min: 0, max: 10 },
            acquireConnectionTimeout: 15000,
          }
        : {
            client: "better-sqlite3",
            connection: { filename: path.join(directory, "stiva.sqlite") },
            useNullAsDefault: true,
            pool: { min: 1, max: 1 },
          },
    );
    try {
      if (!databaseUri) {
        await db.raw("PRAGMA journal_mode = WAL");
        await db.raw("PRAGMA busy_timeout = 5000");
      }
      await db.migrate.latest({
        migrationSource: {
          getMigrations: async () => ["001_servers", "002_direct_buckets", "003_audit"],
          getMigrationName: (name: string) => name,
          getMigration: async (name: "001_servers" | "002_direct_buckets" | "003_audit") =>
            ({
              "001_servers": serversMigration,
              "002_direct_buckets": directBucketsMigration,
              "003_audit": auditMigration,
            })[name],
        },
      });
      const keyPath = path.join(directory, "master.key");
      let key: Buffer;
      try {
        key = await readFile(keyPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const count = await db("s3_servers").count("* as count").first();
        if (Number(count?.count))
          throw new Error(
            "Encryption key missing for existing credentials. Restore master.key from backup.",
          );
        try {
          await writeFile(keyPath, randomBytes(32), {
            flag: "wx",
            mode: 0o600,
          });
        } catch (writeError) {
          if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") throw writeError;
        }
        key = await readFile(keyPath);
      }
      if (key.length !== 32) throw new Error("Invalid encryption key file");
      await chmod(keyPath, 0o600);
      if (!(await stat(keyPath)).isFile()) throw new Error("Invalid key file");
      const store = new Store(db, new CredentialCipher(key));
      for (const row of await db<ServerRow>("s3_servers")) {
        store.cipher.decrypt(row.access_key);
        store.cipher.decrypt(row.secret_key);
      }
      return store;
    } catch (error) {
      await db.destroy();
      throw error;
    }
  }

  revision(row: ServerRow) {
    const managed = this.managedRevisions.get(row.id);
    if (managed) return managed;
    return createHash("sha256")
      .update(
        JSON.stringify([
          row.id,
          row.name,
          row.endpoint_url,
          row.region,
          row.access_key,
          row.secret_key,
          Boolean(row.force_path_style),
          row.created_at,
          row.updated_at,
          ...(row.conditional_writes ? ["conditional-writes"] : []),
          ...(row.conditional_copy ? ["conditional-copy"] : []),
          ...(row.direct_buckets ? [row.direct_buckets] : []),
        ]),
      )
      .digest("hex");
  }
  directBuckets(row: ServerRow) {
    return row.direct_buckets ? directBucketsSchema.parse(JSON.parse(row.direct_buckets)) : [];
  }
  publicRow(row: ServerRow) {
    const { access_key: _access, secret_key: _secret, direct_buckets: _buckets, ...rest } = row;
    return {
      ...rest,
      direct_buckets: this.directBuckets(row),
      revision: this.revision(row),
      managed: this.managed.has(row.id),
      force_path_style: Boolean(row.force_path_style),
      access_key: this.webIdentities.has(row.id) ? "" : "••••••••",
      has_secret_key: !this.webIdentities.has(row.id),
      ...(this.webIdentities.has(row.id) ? { authentication: "aws_web_identity" as const } : {}),
    };
  }
  async list() {
    return [
      ...this.managed.values(),
      ...(await this.db<ServerRow>("s3_servers").orderBy("created_at")),
    ].map((row) => this.publicRow(row));
  }
  async row(id: string) {
    return this.managed.get(id) ?? this.db<ServerRow>("s3_servers").where({ id }).first();
  }
  webIdentity(row: ServerRow) {
    return this.webIdentities.get(row.id);
  }
  credentials(row: ServerRow) {
    return {
      accessKeyId: this.cipher.decrypt(row.access_key),
      secretAccessKey: this.cipher.decrypt(row.secret_key),
    };
  }
  async save(input: ServerInput, existing?: ServerRow, expectedRevision?: string) {
    if (existing) this.assertMutable(existing.id);
    return this.db.transaction(async (trx) => {
      let current: ServerRow | undefined;
      if (existing) {
        const query = trx<ServerRow>("s3_servers").where({ id: existing.id });
        current = await (this.db.client.config.client === "pg" ? query.forUpdate() : query).first();
        if (!current) throw new HttpError(404, "S3 server not found");
        if (expectedRevision && expectedRevision !== `"${this.revision(current)}"`)
          throw new HttpError(412, "Server changed. Reload its configuration before saving.");
      }
      if (!current && (!input.access_key || !input.secret_key))
        throw new HttpError(400, "Access key and secret key are required");
      const accessKey = input.access_key
        ? this.cipher.encrypt(input.access_key)
        : current?.access_key;
      const secretKey = input.secret_key
        ? this.cipher.encrypt(input.secret_key)
        : current?.secret_key;
      if (!accessKey || !secretKey)
        throw new HttpError(400, "Access key and secret key are required");
      const row: ServerRow = {
        name: input.name,
        endpoint_url: input.endpoint_url,
        region: input.region,
        force_path_style: input.force_path_style,
        direct_buckets:
          input.direct_buckets === undefined
            ? (current?.direct_buckets ?? null)
            : input.direct_buckets.length
              ? JSON.stringify(input.direct_buckets)
              : null,
        id: current?.id ?? randomUUID(),
        created_at: current?.created_at ?? new Date().toISOString(),
        updated_at: new Date().toISOString(),
        access_key: accessKey,
        secret_key: secretKey,
      };
      if (current) {
        const count = await trx("s3_servers").where({ id: row.id }).update(row);
        if (!count) throw new HttpError(404, "S3 server not found");
      } else await trx("s3_servers").insert(row);
      return this.publicRow(row);
    });
  }
  async close() {
    await this.db.destroy();
    this.cipher.clear();
  }
}
