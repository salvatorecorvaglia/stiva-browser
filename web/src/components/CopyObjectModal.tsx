import { useState } from "react";
import { Dialog } from "../Dialog";

export function CopyObjectModal({
  source,
  rename = false,
  destinations,
  onClose,
  onCopy,
}: {
  source: { bucket: string; key: string };
  rename?: boolean;
  destinations: string[];
  onClose: () => void;
  onCopy: (destination: { bucket: string; key: string }) => Promise<void>;
}) {
  const [bucket, setBucket] = useState(
    rename || destinations.includes(source.bucket) ? source.bucket : (destinations[0] ?? ""),
  );
  const [key, setKey] = useState(source.key);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  return (
    <Dialog
      title={rename ? "Rename object" : "Copy object"}
      subtitle={
        rename
          ? "Stiva copies to the new key, then removes the source only if its ETag still matches."
          : "S3 copies the object only if the destination is free."
      }
      onClose={onClose}
    >
      <form
        className="server-form"
        onSubmit={async (event) => {
          event.preventDefault();
          setError("");
          setWorking(true);
          try {
            await onCopy({ bucket, key });
          } catch (error) {
            setError((error as Error).message);
          } finally {
            setWorking(false);
          }
        }}
      >
        <fieldset disabled={working}>
          {!rename && (
            <label>
              Destination bucket
              <select value={bucket} onChange={(event) => setBucket(event.target.value)} required>
                {destinations.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
          )}
          <label>
            Destination key
            <input value={key} onChange={(event) => setKey(event.target.value)} required />
          </label>
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
          <button
            type="submit"
            className="button primary"
            disabled={!bucket || !key || (bucket === source.bucket && key === source.key)}
          >
            {rename
              ? working
                ? "Renaming…"
                : "Rename object"
              : working
                ? "Copying…"
                : "Copy object"}
          </button>
        </fieldset>
      </form>
    </Dialog>
  );
}
