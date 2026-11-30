import { useEffect, useState } from "react";
import { type PrefixReport, prefixReportLimits } from "../../../shared/contracts";
import { api, bucketPath, date } from "../api";
import { Dialog } from "../Dialog";
import { prefixReportCsv } from "../prefixReportCsv";

const reason = {
  object_limit: "The object limit was reached.",
  page_limit: "The page limit was reached.",
  time_limit: "The scan timed out.",
  storage_error: "Storage stopped returning pages.",
};

export function PrefixReportDialog({
  serverId,
  revision,
  bucket,
  prefix,
  onClose,
}: {
  serverId: string;
  revision: string;
  bucket: string;
  prefix: string;
  onClose: () => void;
}) {
  const [report, setReport] = useState<PrefixReport>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<PrefixReport>(
      `${bucketPath(bucket)}/prefix-report?${new URLSearchParams({ prefix })}`,
      { headers: { "x-s3-server-revision": revision }, signal: controller.signal },
      serverId,
    )
      .then((value) => {
        if (!controller.signal.aborted) setReport(value);
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setError(error.message);
      });
    return () => controller.abort();
  }, [bucket, prefix, revision, serverId]);

  function download(value: PrefixReport) {
    const url = URL.createObjectURL(
      new Blob(["\uFEFF", prefixReportCsv(value, prefix)], { type: "text/csv;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "stiva-prefix-report.csv";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <Dialog title="Prefix report" subtitle={`${bucket}/${prefix}`} onClose={onClose}>
      <div className="inspection-body">
        <p>
          Scans up to {prefixReportLimits.objects.toLocaleString()} current objects in{" "}
          {prefixReportLimits.pages} pages or {prefixReportLimits.seconds} seconds.
        </p>
        {error ? (
          <p className="error-text" role="alert">
            {error}
          </p>
        ) : !report ? (
          <p role="status">Scanning storage…</p>
        ) : (
          <>
            <p role="status">
              {report.incomplete
                ? `Partial report. ${reason[report.incomplete]}`
                : "Scan complete."}
            </p>
            <dl className="metadata">
              <dt>Objects scanned</dt>
              <dd>{report.objects.length.toLocaleString()}</dd>
              <dt>Known size</dt>
              <dd>{BigInt(report.totalBytes).toLocaleString()} bytes</dd>
              <dt>Unknown sizes</dt>
              <dd>{report.unknownSizes.toLocaleString()}</dd>
              <dt>Generated</dt>
              <dd>{date(report.generatedAt)}</dd>
            </dl>
            <button
              className="button primary"
              type="button"
              disabled={!report.objects.length}
              onClick={() => download(report)}
            >
              Download CSV
            </button>
          </>
        )}
      </div>
    </Dialog>
  );
}
