import { readFile } from "node:fs/promises";
import { fromWebToken } from "@aws-sdk/credential-provider-web-identity";
import { HttpError } from "./errors.js";

export interface TemporaryCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
}

export type WebIdentityProvider = () => Promise<TemporaryCredentials>;

export function awsPartition(region: string) {
  if (region.startsWith("cn-")) return { name: "aws-cn", dns: "amazonaws.com.cn" };
  if (region.startsWith("us-gov-")) return { name: "aws-us-gov", dns: "amazonaws.com" };
  return { name: "aws", dns: "amazonaws.com" };
}

export function createAwsWebIdentity(
  options: { region: string; roleArn: string; tokenFile: string; sessionName: string },
  provider: typeof fromWebToken = fromWebToken,
): WebIdentityProvider {
  const { region, roleArn, tokenFile, sessionName } = options;
  let credentials: TemporaryCredentials | undefined;
  let refreshing: Promise<TemporaryCredentials> | undefined;

  const refresh = async () => {
    const token = await readFile(tokenFile, "utf8").catch(() => "");
    if (!token.trim()) {
      throw new HttpError(
        502,
        "AWS web identity token file is missing or unreadable.",
        "AWS_STS_TOKEN_UNAVAILABLE",
      );
    }
    let result: Awaited<ReturnType<ReturnType<typeof fromWebToken>>>;
    try {
      result = await provider({
        roleArn,
        roleSessionName: sessionName,
        webIdentityToken: token.trim(),
        clientConfig: {
          region,
          endpoint: `https://sts.${region}.${awsPartition(region).dns}`,
          maxAttempts: 2,
          requestHandler: {
            connectionTimeout: 3000,
            requestTimeout: 5000,
            throwOnRequestTimeout: true,
          },
        },
      })();
    } catch (error) {
      const name = (error as { name?: string } | undefined)?.name;
      if (
        [
          "ExpiredTokenException",
          "InvalidIdentityToken",
          "IDPRejectedClaim",
          "AccessDenied",
          "AccessDeniedException",
        ].includes(name ?? "")
      ) {
        throw new HttpError(
          502,
          "AWS STS rejected the token or role. Check the projected token, its audience and the IAM role trust policy.",
          "AWS_STS_IDENTITY_REJECTED",
        );
      }
      throw new HttpError(
        502,
        "AWS STS could not establish a session. Check regional STS availability and connectivity.",
        "AWS_STS_UNAVAILABLE",
      );
    }
    if (
      !result.accessKeyId ||
      !result.secretAccessKey ||
      !result.sessionToken ||
      !result.expiration ||
      !(result.expiration.getTime() > Date.now())
    ) {
      throw new HttpError(
        502,
        "AWS STS returned an invalid or expired session.",
        "AWS_STS_INVALID_SESSION",
      );
    }
    credentials = { ...result, sessionToken: result.sessionToken, expiration: result.expiration };
    return credentials;
  };

  return () => {
    if (credentials && credentials.expiration.getTime() - Date.now() > 300000)
      return Promise.resolve(credentials);
    refreshing ??= refresh().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };
}
