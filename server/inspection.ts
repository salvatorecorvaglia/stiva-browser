import {
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  GetObjectTaggingCommand,
  type LifecycleRule,
  type S3Client,
} from "@aws-sdk/client-s3";
import type {
  BucketLifecycleRule,
  BucketSettings,
  BucketVersioning,
  Inspection,
  ObjectTag,
} from "../shared/contracts.js";

async function inspect<T>(
  run: () => Promise<T>,
  missing?: { code: string; data: T },
): Promise<Inspection<T>> {
  try {
    return { status: "available", data: await run() };
  } catch (error) {
    const { name, $metadata } = (error ?? {}) as {
      name?: string;
      $metadata?: { httpStatusCode?: number };
    };
    const code = $metadata?.httpStatusCode;
    if (missing && name === missing.code) return { status: "available", data: missing.data };
    if (code === 403 || name === "AccessDenied") return { status: "denied" };
    if (code === 501 || name === "NotImplemented" || name === "NotSupported")
      return { status: "unsupported" };
    return { status: "unavailable" };
  }
}

function lifecycleRule(rule: LifecycleRule): BucketLifecycleRule {
  const filter = rule.Filter;
  const conditions = [];
  const prefix = filter?.Prefix ?? filter?.And?.Prefix ?? rule.Prefix;
  if (prefix) conditions.push({ label: "Prefix", value: prefix });
  for (const tag of filter?.And?.Tags ?? (filter?.Tag ? [filter.Tag] : [])) {
    conditions.push({ label: "Tag", value: `${tag.Key ?? ""} = ${tag.Value ?? ""}` });
  }
  const minimum = filter?.ObjectSizeGreaterThan ?? filter?.And?.ObjectSizeGreaterThan;
  const maximum = filter?.ObjectSizeLessThan ?? filter?.And?.ObjectSizeLessThan;
  if (minimum !== undefined)
    conditions.push({ label: "Size greater than", value: `${minimum} bytes` });
  if (maximum !== undefined)
    conditions.push({ label: "Size less than", value: `${maximum} bytes` });

  const actions = [];
  const schedule = (days?: number, date?: Date) =>
    days !== undefined ? `after ${days} days` : date ? `on ${date.toISOString().slice(0, 10)}` : "";
  const expiration = schedule(rule.Expiration?.Days, rule.Expiration?.Date);
  if (expiration) actions.push({ label: "Expire current objects", value: expiration });
  if (rule.Expiration?.ExpiredObjectDeleteMarker)
    actions.push({ label: "Remove expired delete markers", value: "Enabled" });
  for (const transition of rule.Transitions ?? []) {
    actions.push({
      label: "Transition current objects",
      value: [transition.StorageClass, schedule(transition.Days, transition.Date)]
        .filter(Boolean)
        .join(" · "),
    });
  }
  const retention = (versions?: number) =>
    versions === undefined ? "" : `retain ${versions} newer versions`;
  const noncurrent = rule.NoncurrentVersionExpiration;
  if (noncurrent)
    actions.push({
      label: "Expire noncurrent versions",
      value: [schedule(noncurrent.NoncurrentDays), retention(noncurrent.NewerNoncurrentVersions)]
        .filter(Boolean)
        .join(" · "),
    });
  for (const transition of rule.NoncurrentVersionTransitions ?? []) {
    actions.push({
      label: "Transition noncurrent versions",
      value: [
        transition.StorageClass,
        schedule(transition.NoncurrentDays),
        retention(transition.NewerNoncurrentVersions),
      ]
        .filter(Boolean)
        .join(" · "),
    });
  }
  const incomplete = rule.AbortIncompleteMultipartUpload?.DaysAfterInitiation;
  if (incomplete !== undefined)
    actions.push({ label: "Abort incomplete multipart uploads", value: schedule(incomplete) });
  return { id: rule.ID, state: rule.Status, conditions, actions };
}

export async function inspectBucket(client: S3Client, bucket: string): Promise<BucketSettings> {
  const signal = AbortSignal.timeout(15000);
  const [versioning, lifecycle] = await Promise.all([
    inspect<BucketVersioning>(async () => {
      const result = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }), {
        abortSignal: signal,
      });
      return { state: result.Status ?? "Unversioned", mfaDelete: result.MFADelete };
    }),
    inspect(
      async () => {
        const result = await client.send(
          new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }),
          { abortSignal: signal },
        );
        return (result.Rules ?? []).map(lifecycleRule);
      },
      { code: "NoSuchLifecycleConfiguration", data: [] },
    ),
  ]);
  return { versioning, lifecycle };
}

export function inspectTags(
  client: S3Client,
  bucket: string,
  key: string,
  versionId?: string,
): Promise<Inspection<ObjectTag[]>> {
  return inspect(async () => {
    const result = await client.send(
      new GetObjectTaggingCommand({
        Bucket: bucket,
        Key: key,
        VersionId: versionId,
      }),
      { abortSignal: AbortSignal.timeout(15000) },
    );
    return (result.TagSet ?? []).flatMap(({ Key, Value }) =>
      Key !== undefined && Value !== undefined ? [{ key: Key, value: Value }] : [],
    );
  });
}
