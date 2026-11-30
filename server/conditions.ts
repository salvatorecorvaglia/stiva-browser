import type { Request } from "express";
import { HttpError } from "./errors.js";

export const strongETag = /^"[\x21\x23-\x2b\x2d-\x7e]{1,256}"$/;

export function writeCondition(req: Request, required: boolean) {
  const match = req.get("if-match");
  const absent = req.get("if-none-match");
  if (!required) {
    if (match !== undefined || absent !== undefined)
      throw new HttpError(400, "Conditional writes are disabled for this connection.");
    return {};
  }
  if (absent === "*" && match === undefined) return { IfNoneMatch: "*" };
  if (absent === undefined && match && strongETag.test(match)) return { IfMatch: match };
  throw new HttpError(400, "Send If-None-Match: * or one strong If-Match ETag for this upload.");
}
