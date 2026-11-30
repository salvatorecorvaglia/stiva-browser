import { useEffect, useRef, useState } from "react";
import type { StorageInventory } from "../../../shared/contracts";
import { api, bucketPath, bytes, date, streamUrl } from "../api";
import { Dialog } from "../Dialog";

const pageSize = 50;

export function InventoryDialog({
  serverId,
  revision,
  source,
  buckets,
  onClose,
}: {
  serverId: string;
  revision: string;
  source: string;
  buckets: string[];
  onClose: () => void;
}) {
  const [destination, setDestination] = useState(source);
  const [key, setKey] = useState("");
  const [report, setReport] = useState<StorageInventory>();
  const [page, setPage] = useState(0);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);
  async function load() {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setReport(undefined);
    setWorking(true);
    setError("");
    setPage(0);
    try {
      const result = await api<StorageInventory>(
        `${bucketPath(source)}/inventory?${new URLSearchParams({ bucket: destination, key })}`,
        { signal: controller.signal, headers: { "x-s3-server-revision": revision } },
        serverId,
      );
      if (!controller.signal.aborted) setReport(result);
    } catch (error) {
      if (!controller.signal.aborted) setError((error as Error).message);
    } finally {
      if (!controller.signal.aborted) setWorking(false);
    }
  }

  return (
    <Dialog title="S3 Inventory" subtitle={source} wide onClose={onClose}>
      <div className="inspection-body">
        <form
          className="server-form"
          onSubmit={(event) => {
            event.preventDefault();
            void load();
          }}
        >
          <fieldset disabled={working}>
            <label>
              Inventory destination bucket
              <input
                list="inventory-buckets"
                required
                value={destination}
                onChange={(event) => setDestination(event.target.value)}
              />
              <datalist id="inventory-buckets">
                {buckets.map((bucket) => (
                  <option key={bucket} value={bucket} />
                ))}
              </datalist>
            </label>
            <label>
              Manifest key
              <input
                required
                value={key}
                onChange={(event) => setKey(event.target.value)}
                placeholder={`${source}/configuration/YYYY-MM-DDTHH-MMZ/manifest.json`}
              />
            </label>
            <button type="submit" className="button primary">
              Read manifest
            </button>
          </fieldset>
        </form>
        {working && <p role="status">Reading S3 Inventory manifest…</p>}
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {report && (
          <>
            <dl className="metadata">
              <dt>Snapshot</dt>
              <dd>
                <time dateTime={report.snapshotAt}>{date(report.snapshotAt)}</time>
              </dd>
              <dt>Destination</dt>
              <dd>{report.destinationBucket}</dd>
              <dt>Format</dt>
              <dd>{report.format}</dd>
              <dt>Files</dt>
              <dd>{report.files.length.toLocaleString()}</dd>
            </dl>
            <details>
              <summary>File schema</summary>
              <pre className="text-preview">{report.schema}</pre>
            </details>
            {report.files.length > 0 && (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Inventory file</th>
                      <th>Size</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.files.slice(page * pageSize, (page + 1) * pageSize).map((file) => (
                      <tr key={file.key}>
                        <td>
                          <a href={streamUrl(serverId, report.destinationBucket, file.key)}>
                            {file.key}
                          </a>
                        </td>
                        <td>{bytes(file.size)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {report.files.length > pageSize && (
              <nav aria-label="Inventory file pages">
                <button
                  type="button"
                  className="button secondary"
                  disabled={page === 0}
                  onClick={() => setPage(page - 1)}
                >
                  Previous files
                </button>
                <span> Page {page + 1} </span>
                <button
                  type="button"
                  className="button secondary"
                  disabled={(page + 1) * pageSize >= report.files.length}
                  onClick={() => setPage(page + 1)}
                >
                  Next files
                </button>
              </nav>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
