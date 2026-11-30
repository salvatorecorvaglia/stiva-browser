import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import type { ServerInput } from "./store.js";

export function makeS3(
  input: Pick<ServerInput, "endpoint_url" | "region" | "force_path_style">,
  credentials: NonNullable<S3ClientConfig["credentials"]>,
  maxAttempts = 2,
) {
  const options: S3ClientConfig = {
    endpoint: input.endpoint_url,
    region: input.region,
    forcePathStyle: input.force_path_style,
    credentials,
    maxAttempts,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: {
      connectionTimeout: 5000,
      requestTimeout: 120000,
      throwOnRequestTimeout: true,
      socketTimeout: 60000,
    },
  };
  return new S3Client(options);
}
