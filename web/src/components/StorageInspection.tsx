import { Fragment, useEffect, useRef, useState } from "react";
import type { BucketSettings, Inspection, ObjectTag } from "../../../shared/contracts";
import { api, bucketPath } from "../api";
import { Dialog } from "../Dialog";

const message = {
  denied: "The storage credentials do not have permission to read this information.",
  unsupported: "This storage provider does not support this operation.",
  unavailable: "This information could not be loaded.",
};

function Fields({ rows }: { rows: { label: string; value: string }[] }) {
  return (
    <dl className="metadata">
      {rows.map(({ label, value }) => (
        <Fragment key={JSON.stringify([label, value])}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

export function BucketSettingsDialog({
  serverId,
  bucket,
  onClose,
  onInventory,
}: {
  serverId: string;
  bucket: string;
  onClose: () => void;
  onInventory: () => void;
}) {
  const [settings, setSettings] = useState<BucketSettings>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<BucketSettings>(
      `${bucketPath(bucket)}/settings`,
      { signal: controller.signal },
      serverId,
    )
      .then((result) => {
        if (!controller.signal.aborted) setSettings(result);
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setError(error.message);
      });
    return () => controller.abort();
  }, [bucket, serverId]);
  return (
    <Dialog title="Bucket settings" subtitle={bucket} wide onClose={onClose}>
      <div className="inspection-body">
        <button type="button" className="button secondary" onClick={onInventory}>
          Open S3 Inventory
        </button>
        {error ? (
          <p role="alert">{error}</p>
        ) : !settings ? (
          <p role="status">Loading bucket settings…</p>
        ) : (
          <>
            <section aria-label="Versioning">
              <h3>Versioning</h3>
              {settings.versioning.status === "available" ? (
                <Fields
                  rows={[
                    { label: "State", value: settings.versioning.data.state },
                    ...(settings.versioning.data.mfaDelete
                      ? [{ label: "MFA delete", value: settings.versioning.data.mfaDelete }]
                      : []),
                  ]}
                />
              ) : (
                <p>{message[settings.versioning.status]}</p>
              )}
            </section>
            <section aria-label="Lifecycle rules">
              <h3>Lifecycle rules</h3>
              {settings.lifecycle.status !== "available" ? (
                <p>{message[settings.lifecycle.status]}</p>
              ) : settings.lifecycle.data.length ? (
                settings.lifecycle.data.map((rule) => (
                  <details key={rule.id || JSON.stringify(rule)}>
                    <summary>
                      {rule.id || "Unnamed rule"}
                      {rule.state ? ` · ${rule.state}` : ""}
                    </summary>
                    {rule.conditions.length ? (
                      <Fields rows={rule.conditions} />
                    ) : (
                      <p>Applies to the entire bucket.</p>
                    )}
                    <Fields rows={rule.actions} />
                  </details>
                ))
              ) : (
                <p>No lifecycle rules configured.</p>
              )}
            </section>
          </>
        )}
      </div>
    </Dialog>
  );
}

export function ObjectTags({
  serverId,
  bucket,
  objectKey,
}: {
  serverId: string;
  bucket: string;
  objectKey: string;
}) {
  const [result, setResult] = useState<Inspection<ObjectTag[]> | "loading">();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function load() {
    const controller = new AbortController();
    request.current = controller;
    setResult("loading");
    try {
      const tags = await api<Inspection<ObjectTag[]>>(
        `${bucketPath(bucket)}/objects/tags?${new URLSearchParams({ key: objectKey })}`,
        { signal: controller.signal },
        serverId,
      );
      if (!controller.signal.aborted) setResult(tags);
    } catch {
      if (!controller.signal.aborted) setResult({ status: "unavailable" });
    }
  }
  return (
    <section className="inspection-body" aria-label="Object tags">
      <button
        className="button secondary"
        type="button"
        onClick={() => void load()}
        disabled={result === "loading"}
      >
        {result === undefined ? "Show object tags" : "Refresh object tags"}
      </button>
      {result === "loading" ? (
        <p role="status">Loading object tags…</p>
      ) : result?.status === "available" ? (
        result.data.length ? (
          <Fields rows={result.data.map(({ key, value }) => ({ label: key, value }))} />
        ) : (
          <p>No tags on this object.</p>
        )
      ) : (
        result && <p>{message[result.status]}</p>
      )}
    </section>
  );
}
