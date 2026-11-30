import type { S3Object, Signed } from "./api";
export type WorkspaceModal =
  | { type: "folder" }
  | { type: "bucket-settings" }
  | { type: "prefix-report" }
  | { type: "inventory" }
  | { type: "resumable-uploads" }
  | { type: "copy-batch"; keys: string[] }
  | { type: "copy-object" | "rename-object"; key: string }
  | { type: "folder-delete"; prefix: string }
  | { type: "versions"; key?: string; deleted?: boolean }
  | { type: "delete"; keys: string[] }
  | { type: "deletion-result"; deleted: number; errors: string[] }
  | { type: "inspect"; object: S3Object; preview: boolean }
  | { type: "link"; signed: Signed }
  | null;
