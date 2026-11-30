import { Transform } from "node:stream";
import { HttpError } from "./errors.js";

export function parseDownloadRange(header: string) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  const invalid = () =>
    new HttpError(416, "Request one valid byte range.", "RANGE_NOT_SATISFIABLE");
  if (!match || (!match[1] && !match[2])) throw invalid();
  const start = match[1] ? Number(match[1]) : undefined;
  const end = match[2] ? Number(match[2]) : undefined;
  if (
    (start !== undefined && !Number.isSafeInteger(start)) ||
    (end !== undefined && !Number.isSafeInteger(end)) ||
    (start === undefined && end === 0) ||
    (start !== undefined && end !== undefined && start > end)
  )
    throw invalid();
  return { start, end, header: `bytes=${start ?? ""}-${end ?? ""}` };
}

export function validateContentRange(
  value: string | undefined,
  range: ReturnType<typeof parseDownloadRange>,
  contentLength?: number,
) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value ?? "");
  if (match) {
    const [start, end, size] = match.slice(1).map(Number);
    const expectedStart = range.start ?? Math.max(0, size - (range.end ?? 0));
    const expectedEnd =
      range.start === undefined ? size - 1 : Math.min(size - 1, range.end ?? size - 1);
    const length = end - start + 1;
    if (
      [start, end, size].every(Number.isSafeInteger) &&
      start <= end &&
      start === expectedStart &&
      end === expectedEnd &&
      (contentLength === undefined || contentLength === length)
    )
      return length;
  }
  throw new HttpError(
    502,
    "Storage returned a byte range that does not match the request.",
    "INVALID_STORAGE_RANGE",
  );
}

export function exactRangeLength(expected: number) {
  let length = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      length += chunk.length;
      if (length > expected) callback(new Error("Storage exceeded the requested byte range"));
      else callback(null, chunk);
    },
    flush(callback) {
      callback(length === expected ? null : new Error("Storage returned an incomplete byte range"));
    },
  });
}
