import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import type { Request } from "express";
import { z } from "zod";
import type { AccessGrant, AccessRole } from "../shared/contracts.js";
import { HttpError } from "./errors.js";

const role = z.enum(["viewer", "operator", "admin"]);
const grant = z
  .object({
    role,
    serverId: z.string().min(1).max(150).optional(),
    bucket: z.string().min(1).max(255).optional(),
  })
  .strict()
  .refine(({ serverId, bucket, role }) => serverId !== undefined || (!bucket && role === "admin"));
const policySchema = z
  .object({
    issuer: z.url({ protocol: /^https$/ }),
    auditRetentionDays: z.number().int().min(1).max(3650).optional(),
    proxyAddresses: z.array(z.string().refine((ip) => isIP(ip) !== 0)).min(1),
    users: z.array(
      z.object({ subject: z.string().min(1).max(255), grants: z.array(grant).min(1) }).strict(),
    ),
  })
  .strict()
  .refine(({ users }) => new Set(users.map(({ subject }) => subject)).size === users.length);

const level = { viewer: 1, operator: 2, admin: 3 };
const normalize = (address: string) => address.replace(/^::ffff:(?=\d+\.)/i, "");

export async function loadAccessPolicy(file?: string) {
  if (!file) return undefined;
  try {
    return policySchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch {
    throw new Error(
      "Cannot load STIVA_ACCESS_POLICY_FILE: check issuer, proxy addresses and grants",
    );
  }
}

export type AccessPolicy = NonNullable<Awaited<ReturnType<typeof loadAccessPolicy>>>;
export type Actor = { issuer: string; subject: string; grants: AccessGrant[] };

export function createAccess(policy?: AccessPolicy) {
  const actors = new WeakMap<Request, Actor>();
  const trusted = new Set(policy?.proxyAddresses.map(normalize));
  const users = new Map(policy?.users.map(({ subject, grants }) => [subject, grants]));

  function identify(req: Request) {
    if (!policy) return;
    const peer = normalize(req.socket.remoteAddress ?? "");
    const subject = req.get("x-stiva-oidc-subject");
    if (!trusted.has(peer) || !subject || !/^[\x21-\x2b\x2d-\x7e]{1,255}$/.test(subject))
      throw new HttpError(401, "Verified proxy identity required");
    const grants = users.get(subject);
    if (!grants) throw new HttpError(403, "No access has been granted to this account");
    actors.set(req, { issuer: policy.issuer, subject, grants });
  }
  function allows(req: Request, required: AccessRole, serverId?: string, bucket?: string) {
    return (
      !policy ||
      !!actors
        .get(req)
        ?.grants.some(
          (grant) =>
            level[grant.role] >= level[required] &&
            (grant.serverId === undefined || grant.serverId === serverId) &&
            (grant.bucket === undefined || grant.bucket === bucket),
        )
    );
  }
  function requireRole(req: Request, required: AccessRole, serverId?: string, bucket?: string) {
    if (!allows(req, required, serverId, bucket))
      throw new HttpError(403, "This operation is outside your assigned permissions");
  }
  function visibleServer(req: Request, id: string) {
    return (
      allows(req, "viewer", id) || !!actors.get(req)?.grants.some(({ serverId }) => serverId === id)
    );
  }
  function scopedBuckets(req: Request, id: string) {
    if (allows(req, "viewer", id)) return undefined;
    if (!visibleServer(req, id))
      throw new HttpError(403, "This connection is outside your assigned permissions");
    return new Set(
      actors
        .get(req)
        ?.grants.filter(({ serverId }) => serverId === id)
        .flatMap(({ bucket }) => (bucket ? [bucket] : [])),
    );
  }

  return {
    identify,
    allows,
    requireRole,
    visibleServer,
    scopedBuckets,
    actor: (req: Request) => actors.get(req),
  };
}

export type Access = ReturnType<typeof createAccess>;
