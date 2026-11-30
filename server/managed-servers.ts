import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { serverInput } from "../shared/contracts.js";
import { awsPartition, createAwsWebIdentity } from "./aws-web-identity.js";
import type { ManagedServerInput } from "./store.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const entry = serverInput
  .omit({ access_key: true, secret_key: true })
  .extend({
    id,
    conditional_writes: z.boolean().optional(),
    conditional_copy: z.boolean().optional(),
    verify_checksums: z.boolean().optional(),
    access_key_file: z.string().min(1),
    secret_key_file: z.string().min(1),
  })
  .strict();
const webIdentity = serverInput
  .omit({ access_key: true, secret_key: true, endpoint_url: true, force_path_style: true })
  .extend({
    id,
    conditional_writes: z.boolean().optional(),
    conditional_copy: z.boolean().optional(),
    verify_checksums: z.boolean().optional(),
    auth: z.literal("aws_web_identity"),
    region: z
      .string()
      .regex(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/)
      .max(40),
    role_arn: z
      .string()
      .regex(/^arn:(aws|aws-cn|aws-us-gov):iam::\d{12}:role\/[\w+=,.@/-]+$/)
      .max(2048),
    token_file: z.string().min(1),
  })
  .strict()
  .refine(({ role_arn, region }) => role_arn.startsWith(`arn:${awsPartition(region).name}:`));
const schema = z.object({ servers: z.array(z.union([entry, webIdentity])) }).strict();

export async function loadManagedServers(
  file?: string,
  providerFactory = createAwsWebIdentity,
): Promise<ManagedServerInput[]> {
  if (!file) return [];
  try {
    const config = schema.parse(JSON.parse(await readFile(file, "utf8")));
    if (new Set(config.servers.map((server) => server.id)).size !== config.servers.length)
      throw new Error("Duplicate IDs");
    const localPath = (name: string) => path.resolve(path.dirname(file), name);
    return await Promise.all(
      config.servers.map(async (server) => {
        if ("auth" in server) {
          const { auth: _, role_arn, token_file, ...settings } = server;
          return {
            ...settings,
            endpoint_url: `https://s3.${server.region}.${awsPartition(server.region).dns}`,
            force_path_style: false,
            webIdentityScope: JSON.stringify([role_arn, localPath(token_file)]),
            webIdentity: providerFactory({
              region: server.region,
              roleArn: role_arn,
              tokenFile: localPath(token_file),
              sessionName: `stiva-${server.id}`.slice(0, 64),
            }),
          };
        }
        const { access_key_file, secret_key_file, ...settings } = server;
        const readCredential = async (name: string) => {
          const value = await readFile(localPath(name), "utf8");
          return value.replace(/\r?\n$/, "");
        };
        return {
          ...serverInput.parse({
            ...settings,
            access_key: await readCredential(access_key_file),
            secret_key: await readCredential(secret_key_file),
          }),
          id: settings.id,
          conditional_writes: settings.conditional_writes,
          conditional_copy: settings.conditional_copy,
          verify_checksums: settings.verify_checksums,
        };
      }),
    );
  } catch {
    // Do not include parser errors: they can contain credential material.
    throw new Error("Cannot load managed S3 servers: check configuration and credential files");
  }
}
