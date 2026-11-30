import { useState } from "react";
import type { CopyBatchResult } from "../../../shared/contracts";
import { Dialog } from "../Dialog";

const labels = {
  copied: "Copied",
  conflict: "Conflict",
  failed: "Failed",
  unconfirmed: "Unconfirmed",
  "not-attempted": "Skipped",
} satisfies Record<CopyBatchResult["items"][number]["outcome"], string>;

export function CopyBatchModal({
  sourceBucket,
  sourcePrefix,
  keys,
  destinations,
  onClose,
  onCopy,
}: {
  sourceBucket: string;
  sourcePrefix: string;
  keys: string[];
  destinations: string[];
  onClose: () => void;
  onCopy: (destination: { bucket: string; prefix: string }) => Promise<CopyBatchResult>;
}) {
  const [bucket, setBucket] = useState(
    destinations.includes(sourceBucket) ? sourceBucket : (destinations[0] ?? ""),
  );
  const [prefix, setPrefix] = useState(sourcePrefix);
  const [result, setResult] = useState<CopyBatchResult>();
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const copied = result?.items.filter(({ outcome }) => outcome === "copied").length ?? 0;
  const invalid =
    !bucket ||
    (prefix !== "" && !prefix.endsWith("/")) ||
    (bucket === sourceBucket && prefix === sourcePrefix);
  return (
    <Dialog
      title="Copy selected files"
      subtitle="Paths relative to the current folder are preserved under the destination prefix."
      wide
      onClose={onClose}
    >
      {result ? (
        <>
          <p role="status">
            {copied} of {result.items.length} copied to {bucket}.
          </p>
          {result.items.some(({ outcome }) => outcome === "unconfirmed") && (
            <p>Check unconfirmed destinations before retrying.</p>
          )}
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Source key</th>
                  <th>Destination key</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {result.items.map((item) => (
                  <tr key={item.sourceKey}>
                    <td>{item.sourceKey}</td>
                    <td>{item.destinationKey}</td>
                    <td>{labels[item.outcome]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <form
          className="server-form"
          onSubmit={async (event) => {
            event.preventDefault();
            if (invalid || working) return;
            setWorking(true);
            setError("");
            try {
              setResult(await onCopy({ bucket, prefix }));
            } catch (error) {
              setError((error as Error).message);
            } finally {
              setWorking(false);
            }
          }}
        >
          <fieldset disabled={working}>
            <label>
              Destination bucket
              <select value={bucket} onChange={(event) => setBucket(event.target.value)}>
                {destinations.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
            <label>
              Destination prefix
              <input
                value={prefix}
                onChange={(event) => setPrefix(event.target.value)}
                placeholder="Bucket root"
              />
              <small>Leave blank for the bucket root. Folder prefixes end with /.</small>
            </label>
            <details>
              <summary>{keys.length} selected files</summary>
              <ul>
                {keys.map((key) => (
                  <li key={key}>{key}</li>
                ))}
              </ul>
            </details>
            {error && (
              <p className="error-text" role="alert">
                {error}
              </p>
            )}
            <button className="button primary" type="submit" disabled={invalid}>
              {working ? "Copying…" : `Copy ${keys.length} files`}
            </button>
          </fieldset>
        </form>
      )}
    </Dialog>
  );
}
