import { z } from "zod";

export const keySchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((key) => new TextEncoder().encode(key).length <= 1024, "Key exceeds 1024 bytes");
export const folderSchema = keySchema.refine(
  (key) => key.endsWith("/"),
  "A nonempty folder prefix ending in / is required",
);
export const versionIdSchema = z.string().min(1).max(2048);
export interface DeletionResult {
  deleted: string[];
  errors: { key: string; code: string }[];
}

export const directBucketsSchema = z
  .array(
    z.object({
      name: z
        .string()
        .trim()
        .min(1)
        .max(255)
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
      prefix: folderSchema.optional(),
    }),
  )
  .max(50)
  .refine(
    (items) => new Set(items.map(({ name }) => name)).size === items.length,
    "Use each bucket only once",
  );

export interface Server {
  conditional_writes?: boolean;
  conditional_copy?: boolean;
  verify_checksums?: boolean;
  authentication?: "aws_web_identity";
  direct_buckets?: z.infer<typeof directBucketsSchema>;
  managed?: boolean;
  id: string;
  revision: string;
  name: string;
  endpoint_url: string;
  region: string;
  access_key: string;
  has_secret_key: boolean;
  force_path_style: boolean;
  created_at: string;
  updated_at: string;
}
export interface Bucket {
  name: string;
  created_at?: string;
}
export interface S3Object {
  key: string;
  size: number;
  last_modified?: string;
  etag?: string;
}
export interface Listing {
  objects: S3Object[];
  prefixes: string[];
  next_token: string | null;
}
export interface Metadata {
  size: number | null;
  content_type: string;
  last_modified?: string;
  etag?: string;
  metadata: Record<string, string>;
  storage_class: string;
}
export interface Signed {
  url: string;
  expires_at: string;
  required_headers: Record<string, string>;
}
export interface ObjectVersion {
  key: string;
  version_id: string;
  is_latest: boolean;
  is_delete_marker: boolean;
  size: number;
  last_modified?: string;
  etag?: string;
}
export interface VersionListing {
  versions: ObjectVersion[];
  next_key_marker: string | null;
  next_version_id_marker: string | null;
}

export const serverInput = z.object({
  direct_buckets: directBucketsSchema.optional(),
  name: z.string().trim().min(1).max(120),
  endpoint_url: z.url().refine((value) => {
    try {
      const url = new URL(value);
      return (
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  }, "Use an HTTP(S) endpoint without credentials, query parameters, or fragments"),
  region: z.string().trim().min(1).max(100).default("us-east-1"),
  access_key: z.string().min(1).max(1024).optional(),
  secret_key: z.string().min(1).max(4096).optional(),
  force_path_style: z.boolean().default(true),
});
export type ServerInput = z.infer<typeof serverInput>;

export const favoritesSchema = z
  .array(
    z.object({
      serverId: z.string().min(1).max(150),
      bucket: z.string().min(1).max(255),
      prefix: z.union([z.literal(""), folderSchema]),
    }),
  )
  .max(20);
export type Favorite = z.infer<typeof favoritesSchema>[number];

export type AccessRole = "viewer" | "operator" | "admin";
export interface AccessGrant {
  role: AccessRole;
  serverId?: string;
  bucket?: string;
}

const accessRank = { viewer: 1, operator: 2, admin: 3 };

export function grantAllows(
  grant: AccessGrant,
  required: AccessRole,
  serverId?: string,
  bucket?: string,
) {
  return (
    accessRank[grant.role] >= accessRank[required] &&
    (grant.serverId === undefined || grant.serverId === serverId) &&
    (grant.bucket === undefined || grant.bucket === bucket)
  );
}

export interface RenameResult {
  source: { bucket: string; key: string };
  destination: { bucket: string; key: string };
  source_status: "removed" | "retained" | "unconfirmed";
}

export const maxCopyBatch = 50;

export interface CopyBatchResult {
  items: {
    sourceKey: string;
    destinationKey: string;
    outcome: "copied" | "conflict" | "failed" | "unconfirmed" | "not-attempted";
  }[];
}

export const multipartMiB = 1024 ** 2;
export const maxMultipartPartSize = 16 * multipartMiB;

export function multipartPartSize(length: number) {
  return Math.max(8 * multipartMiB, Math.ceil(length / 10000 / multipartMiB) * multipartMiB);
}

export type IntegrityStatus = "verified" | "failed" | "unavailable";

export type Inspection<T> =
  | { status: "available"; data: T }
  | { status: "denied" | "unsupported" | "unavailable" };
export interface ObjectTag {
  key: string;
  value: string;
}
export interface BucketLifecycleRule {
  id?: string;
  state?: string;
  conditions: { label: string; value: string }[];
  actions: { label: string; value: string }[];
}
export interface BucketVersioning {
  state: "Enabled" | "Suspended" | "Unversioned";
  mfaDelete?: string;
}
export interface BucketSettings {
  versioning: Inspection<BucketVersioning>;
  lifecycle: Inspection<BucketLifecycleRule[]>;
}

export const prefixReportLimits = { objects: 5000, pages: 20, seconds: 15 };
export interface PrefixReport {
  generatedAt: string;
  incomplete: "object_limit" | "page_limit" | "time_limit" | "storage_error" | null;
  totalBytes: string;
  unknownSizes: number;
  objects: {
    key: string;
    size: number | null;
    modified: string | null;
    storageClass: string | null;
  }[];
}

export interface StorageInventory {
  sourceBucket: string;
  destinationBucket: string;
  snapshotAt: string;
  format: "CSV" | "ORC" | "Parquet";
  schema: string;
  files: { key: string; size: number }[];
}
