import assert from "node:assert/strict";
import { test } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { scanPrefix } from "../server/prefix-report.js";
import { prefixReportCsv } from "../web/src/prefixReportCsv.js";
import { mockSend } from "./helpers.js";

test("prefix report CSV keeps quoted keys and prevents formula interpretation", () => {
  const generatedAt = "2026-11-29T10:00:00.000Z";
  const csv = prefixReportCsv(
    {
      generatedAt,
      incomplete: "object_limit",
      totalBytes: "4",
      unknownSizes: 1,
      objects: [
        { key: "  =1+1", size: 4, modified: generatedAt, storageClass: "STANDARD" },
        { key: 'folder/a,"b"\n.txt', size: null, modified: null, storageClass: null },
      ],
    },
    "",
  );
  assert.ok(
    csv.startsWith(
      '"key","size_bytes","last_modified","storage_class","scanned_prefix","report_status","generated_at"\r\n',
    ),
  );
  assert.ok(
    csv.includes(
      `"'  =1+1","4","${generatedAt}","STANDARD","","object_limit","${generatedAt}"\r\n`,
    ),
  );
  assert.ok(csv.includes('"folder/a,""b""\n.txt","","","","","object_limit",'));
});

test("prefix report stops at the configured object and page limits", async () => {
  const client = new S3Client({ region: "us-east-1" });
  let pages = 0;
  let pageSize = 1000;
  mockSend(client, (call) => {
    assert.equal(call.name, "ListObjectsV2Command");
    const page = ++pages;
    return {
      IsTruncated: true,
      NextContinuationToken: String(page),
      Contents: Array.from({ length: pageSize }, (_, index) => ({
        Key: `team/${page}/${index}`,
        Size: 1,
      })),
    };
  });
  try {
    const objects = await scanPrefix(client, "documents", "team/");
    assert.equal(objects.incomplete, "object_limit");
    assert.equal(objects.objects.length, 5000);
    assert.equal(pages, 5);
    pages = 0;
    pageSize = 1;
    const paged = await scanPrefix(client, "documents", "team/");
    assert.equal(paged.incomplete, "page_limit");
    assert.equal(paged.totalBytes, "20");
    assert.equal(pages, 20);
  } finally {
    client.destroy();
  }
});
