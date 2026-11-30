import type { PrefixReport } from "../../shared/contracts";

function field(value: string | number | null) {
  const text = String(value ?? "");
  const trimmed = text.trimStart();
  const unsafe =
    typeof value === "string" &&
    (text.charCodeAt(0) < 32 || trimmed.charCodeAt(0) < 32 || /^[=+\-@＝＋－＠]/.test(trimmed));
  return `"${(unsafe ? `'${text}` : text).replaceAll('"', '""')}"`;
}

export function prefixReportCsv(report: PrefixReport, prefix: string) {
  const rows = [
    [
      "key",
      "size_bytes",
      "last_modified",
      "storage_class",
      "scanned_prefix",
      "report_status",
      "generated_at",
    ],
    ...report.objects.map((row) => [
      row.key,
      row.size,
      row.modified,
      row.storageClass,
      prefix,
      report.incomplete ?? "complete",
      report.generatedAt,
    ]),
  ];
  return `${rows.map((row) => row.map(field).join(",")).join("\r\n")}\r\n`;
}
