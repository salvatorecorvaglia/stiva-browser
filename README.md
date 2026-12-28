<p align="center">
  <img src="resources/stiva-browser.svg" alt="Stiva Browser logo" width="96" height="96">
</p>

<p align="center">
  <a href="https://github.com/salvatorecorvaglia/stiva-browser/releases/latest"><img src="https://img.shields.io/github/v/release/salvatorecorvaglia/stiva-browser?label=release&style=flat-square&labelColor=14161b&color=397dbf" alt="Release"></a>
  <a href="https://hub.docker.com/r/corvaglia91/stiva-browser"><img src="https://img.shields.io/docker/pulls/corvaglia91/stiva-browser?label=docker%20pulls&style=flat-square&labelColor=14161b&color=449160" alt="Docker pulls"></a>
  <a href="https://github.com/salvatorecorvaglia/stiva-browser"><img src="https://img.shields.io/github/stars/salvatorecorvaglia/stiva-browser?label=stars&logo=github&logoColor=white&style=flat-square&labelColor=14161b&color=af7928" alt="Stars"></a>
  <a href="https://github.com/salvatorecorvaglia/stiva-browser/commits/main"><img src="https://img.shields.io/github/last-commit/salvatorecorvaglia/stiva-browser?label=last%20commit&style=flat-square&labelColor=14161b&color=c3437b" alt="Last commit"></a>
  <a href="https://github.com/salvatorecorvaglia/stiva-browser/blob/main/LICENSE"><img src="https://img.shields.io/github/license/salvatorecorvaglia/stiva-browser?label=license&style=flat-square&labelColor=14161b&color=6850d8" alt="License"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-x64-397dbf?style=flat-square&labelColor=14161b" alt="Windows x64">
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon%20%7C%20Intel-c3437b?style=flat-square&labelColor=14161b&logo=apple&logoColor=white" alt="macOS Apple Silicon | Intel">
  <img src="https://img.shields.io/badge/Linux-x64%20%7C%20ARM64-af7928?style=flat-square&labelColor=14161b&logo=linux&logoColor=white" alt="Linux x64 | ARM64">
  <img src="https://img.shields.io/badge/built%20with-TypeScript%20%C2%B7%20React%20%C2%B7%20Electron-6850d8?style=flat-square&labelColor=14161b" alt="Built with TypeScript · React · Electron">
</p>

# Stiva Browser

**A shared internal dashboard for AWS S3, MinIO, and other S3-compatible servers**

**Stiva Browser** is a self-hosted web dashboard for managing files on AWS S3, MinIO, and other S3-compatible storage servers.

![Stiva Browser dark mode](images/overview.png)

---

## Desktop app

Install development dependencies for both runtimes, then start the desktop app:

```sh
pnpm install --frozen-lockfile
pnpm --dir desktop install --frozen-lockfile
pnpm desktop:dev
```

## Run locally

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open http://localhost:5173. Vite proxies `/api` to Express on port 3000. Select **Manage servers**, enter your endpoint, region, access key and secret key, test the connection, and save. AWS endpoints usually use virtual-host addressing; disable path style if your provider requires it. MinIO usually uses path-style addressing.

```sh
pnpm check
pnpm typecheck
pnpm test
pnpm build
pnpm start
```

Production serves both the dashboard and API at http://localhost:3000. Runtime settings are `PORT` (default `3000`), `DATA_DIR` (default `./data`), and optional `DB_URI` for PostgreSQL. Without `DB_URI`, SQLite is used. The encryption key always remains in the data directory, including with PostgreSQL.

## Direct bucket access

If your credentials cannot list all buckets, use **Direct buckets** in **Manage servers**. Enter one
`bucket` or `bucket/folder/` per line. Stiva opens the optional prefix and tests access by listing
one key in each configured destination. Clear the list to restore automatic bucket discovery.

Managed servers accept the same destinations as `"direct_buckets": [{"name":"documents","prefix":"team/"}]`
in `SERVERS_CONFIG_FILE`. These destinations guide navigation. S3 policies enforce which buckets
and prefixes the credentials can actually access.

This feature adds a database migration. Take a consistent backup of the database and its matching
`master.key` before upgrading. To return to an image that predates migration `002_direct_buckets`,
restore that backup with the previous image.

## Favorite locations

Use the star beside the S3 path to save a bucket or folder. Open or remove saved locations from
**Favorites** in the sidebar. The web dashboard saves favorites in the current browser profile. The
desktop app saves them locally alongside its application data, so they survive an app restart.
Stiva uses the current connection when you open a favorite.

## Finding objects

**Search this page** filters the rows already loaded. **Search folder tree** lists objects across all
pages under the current location whose relative keys start with the entered text. Key prefixes are
case-sensitive and can include slashes.

## Resource limits and proxy configuration

The shared workspace still requires an authentication proxy protecting both the dashboard and `/api`.
Configure `TRUST_PROXY` with the proxy's exact IP addresses or CIDRs (comma-separated) so throttling
uses the visitor's IP. It defaults to disabled; `true` is rejected. Ensure the proxy overwrites
forwarded headers and preserves the public Host header. Health probes are excluded from throttling.

| Setting                   | Default | Behavior                                  |
| ------------------------- | ------- | ----------------------------------------- |
| `API_RATE_LIMIT`          | `600`   | API requests per client IP per minute     |
| `MAX_CONCURRENT_UPLOADS`  | `4`     | Active backend uploads per process        |
| `MAX_CONCURRENT_RESTORES` | `2`     | Active version restores per process       |
| `MAX_CONCURRENT_PREVIEWS` | `2`     | Active recursive folder scans per process |

Limits must be positive integers. Excess work returns 429 with `Retry-After`; it is not queued.
Folder prefix verification is enabled by default and limited to two concurrent page scans. Set `STIVA_VERIFY_FOLDER_PREFIXES=false` only if all configured providers have been verified to exclude deleted-only prefixes.
Static assets retain a separate 300-request-per-minute budget. Keep one replica: limits and deletion
snapshots are process-local. Tune limits against available memory and monitor 429 responses before
raising them. Backend uploads use two concurrent parts, with 8–16 MiB parts selected from
Content-Length: known-length uploads support up to 156.25 GiB; unknown-length uploads up to
78.125 GiB. Larger files are rejected with an explicit limit error. An inactive connection closes
after 60 seconds; individual upstream requests enforce a 120-second deadline. Multipart failure or
cancellation settles active parts and attempts cleanup with an independent 15-second deadline.
Cleanup failures explicitly ask operators to inspect incomplete uploads. Shutdown stops accepting requests, closes remaining HTTP connections after 15 seconds, and waits for storage cleanup before closing the database. Kubernetes allows 45 seconds for this drain.

`GET /api/metrics` exports Prometheus request histograms, admission outcomes, cleanup failures,
process memory and uptime. Protect it with the same authentication boundary as the API or scrape
through a restricted internal network. See [monitoring](monitoring/alerts.yml) for alert rules.

Production logs contain route templates, status codes, operation durations, and admission activity;
they omit keys, endpoint URLs, credentials, request bodies, and presigned URLs.

## Managed AWS connections with temporary credentials

In `SERVERS_CONFIG_FILE`, configure an AWS connection with an IAM role and a projected OIDC token file:

```json
{
  "servers": [
    {
      "id": "aws-prod",
      "name": "AWS production",
      "auth": "aws_web_identity",
      "region": "eu-west-1",
      "role_arn": "arn:aws:iam::123456789012:role/stiva",
      "token_file": "/var/run/secrets/stiva/token",
      "direct_buckets": [{ "name": "documents", "prefix": "team/" }]
    }
  ]
}
```

For EKS, mount a read-only projected service account token with audience `sts.amazonaws.com`. In the
IAM role trust policy, authorize that audience and the service account's subject through the cluster
OIDC provider. Give the role only the S3 permissions needed for its configured buckets and actions.
Use the bucket's AWS region and make sure regional STS is available.

Stiva uses the regional AWS S3 and STS endpoints and reads the projected token again when refreshing
the session. The session stays in memory. Signed URLs can expire earlier than requested when the
signing session expires first. AWS web identity is a managed web-server setting. MinIO and other
compatible endpoints continue to use their configured static credentials.

## Conditional writes

Set `"conditional_writes": true` on a managed connection after verifying that the provider enforces
conditional PUT, multipart completion and object deletion. New uploads and folder markers use
`If-None-Match: *`. Replacing a file uses the ETag observed before confirmation. Direct signed
uploads require the signed precondition header and a bucket CORS rule that allows it.

For a recursive folder deletion, Stiva retains each ETag from the preview and passes it to the
storage service on deletion. Objects whose ETag changed are reported as `ObjectChanged`. These
protections compare ETags and apply to current objects. On AWS S3, conditional deletion also requires
`s3:GetObject`. Connections use their existing behavior when this option is omitted.

## Protected server-side copy

Enable `"conditional_copy": true` on a managed connection after verifying that the provider enforces
destination preconditions on both `CopyObject` and multipart completion. Use **Copy object** on a
file row and choose an available bucket and key in the same connection. Stiva checks the observed
source ETag, copies metadata and tags, and uses the destination bucket's default encryption. The
source remains in place. In the shared workspace, copy requires read access to the source and write
access to the destination.

Select multiple files and use **Copy** to copy up to 50 objects per batch, subject to the API request
size limit. Choose a destination bucket and prefix. Stiva preserves each key relative to the
current folder and reports the outcome for each object. Successful copies remain available if
another object conflicts or fails. Check unconfirmed destinations before retrying individual files.

## Protected rename

For managed connections with both `conditional_copy` and `conditional_writes` enabled, use
**Rename object** to change the key within its bucket. In the shared workspace, rename requires
bucket administrator permissions. The destination must be free. After the provider confirms the copy,
Stiva removes the current source using the ETag observed during the copy. In a versioned bucket,
this creates a delete marker and preserves previous source versions.

If source removal is rejected or its outcome is uncertain, Stiva reports both keys and keeps the
destination copy. Refresh and verify both keys before taking further action.

## Resuming downloads

Downloads through Stiva advertise byte-range support when the provider returns a strong ETag or
the URL selects an immutable object version. Clients can request one range with that version ID or
the original ETag in `If-Range` or `If-Match`. An unchanged object returns `206 Partial Content`.
If the `If-Range` ETag changed, the download restarts with a full `200` response. An explicit
`If-Match` mismatch returns `412`. Mutable objects require an ETag for partial requests, otherwise
the API returns `428`. Unsatisfiable ranges return `416`. Preview requests keep their
existing 1 MiB limit and supported media types.

## Resumable uploads

Open **Resumable uploads** in a bucket and select a nonempty file. To resume after a pause or app
or server restart, choose the same file from the saved entry. Stiva checks its content fingerprint, reconciles
confirmed parts with S3, and sends the missing parts. This requires multipart and ListParts access
on the storage provider.

The web dashboard requires HTTPS or localhost for file hashing. With workspace identity, saved
uploads belong to the authenticated account and each request checks bucket upload permissions.
In shared mode they belong to the current browser profile through a first-party cookie. Preserve
that cookie and `DATA_DIR` to resume sessions after a restart. Configure `TRUST_PROXY` for HTTPS
proxy deployments so Stiva can set the cookie as secure.

Sessions expire after 24 hours and stop counting toward the active upload quota. Starting an upload also attempts bounded cleanup of expired sessions on the matching connection. Use **Cancel saved upload** to abort its storage parts and clear
the record. If completion was interrupted, first check the destination. If the connection was
edited or removed, clean up the incomplete multipart upload using the original provider.
Desktop and authenticated global administrators can inspect inactive records at
`GET /api/resumable-uploads/inactive`. After checking the original provider, remove a local record with
`DELETE /api/resumable-uploads/inactive/:id` and JSON body `{"providerChecked":true}`. This only
removes the saved record. Shared proxy-only deployments can back up and reconcile
`resumable-uploads.json` while the service is stopped.
The ordinary upload path remains available.

## Transfer integrity

Enable `"verify_checksums": true` on a managed connection after checking provider support for
SHA-256. Ordinary uploads then use the backend, compare the returned checksum for simple uploads,
and verify SHA-256 part and composite checksums for multipart uploads. Transfers report missing
checksum support as unavailable. If storage acknowledges a write with a mismatched checksum, check
the destination before retrying.

Full downloads through Stiva verify a provider-supplied full-object SHA-256 when available. Stiva
interrupts a download if the bytes fail verification. A verified full download starts over after
an interruption so the entire file is checked. **Verify stored checksum** in the object
inspector runs a separate check for objects up to 64 MiB and displays the outcome. Ranged downloads,
previews, direct presigned transfers and the separate resumable upload flow do not display a
full-transfer checksum result. Resumable uploads continue to verify the selected file and each part
received by the backend before sending the part to storage.

## Inspecting bucket settings and object tags

Open **Bucket settings** to view versioning, MFA delete and lifecycle rules. Use **Show object tags**
in the object inspector to read the selected object's tags. The settings are read-only. Each section
reports its own status when the provider does not support a request or the connection lacks read
permissions. On AWS, these operations use `s3:GetBucketVersioning`, `s3:GetLifecycleConfiguration`,
and `s3:GetObjectTagging` or `s3:GetObjectVersionTagging` for a specific object version via the API.

## Prefix report and CSV export

Open **Prefix report** in a bucket or folder to scan current objects under that prefix. Stiva reports
the count and known bytes, and shows how many object sizes were unavailable. The scan stops at
5,000 objects, 20 provider pages, or 15 seconds. A partial result includes the reason.

CSV export includes each scanned key, size in bytes, last modified date, storage class, the selected
prefix, scan status and generation time. Formula-like text is prefixed with an apostrophe to prevent
spreadsheet evaluation. The report reflects the objects returned during the scan, which may change
as other clients write to the bucket.

## Amazon S3 Inventory snapshots

From **Bucket settings**, open **S3 Inventory** and enter the destination bucket and the complete
`manifest.json` key of an existing AWS Inventory snapshot for the selected source bucket. Stiva
checks the accompanying `manifest.checksum` and displays the snapshot time, file schema, and
download links for the CSV, ORC, or Parquet files. The manifest must be at the AWS-generated path.
The viewer accepts manifests of up to 2 MiB and 5,000 file entries. Shared workspace accounts need
read access to both buckets on the same connection.

## Shared workspace identity and audit

Set `STIVA_ACCESS_POLICY_FILE` to opt in to workspace roles. See the [policy example](examples/oidc/access-policy.json)
and [Nginx locations](examples/oidc/nginx-locations.conf). Restart Stiva after changing the policy.
Configure OAuth2 Proxy with `--provider=keycloak-oidc`, `--oidc-issuer-url` matching the policy issuer,
your Keycloak client and callback URL, `--set-xauthrequest=true`, and `--reverse-proxy=true`.
Use a single issuer and match each policy `subject` to the verified OIDC `sub`.

Restrict direct backend access at the network boundary. The immediate peer must match an address in
`proxyAddresses`. Nginx replaces `X-Stiva-OIDC-Subject` with the authenticated response header.
Keep OAuth2 Proxy private and admit the API, assets and dashboard through the authenticated proxy.
`TRUST_PROXY` still controls rate limiting independently. In this mode the metrics API requires a
global administrator and readiness/liveness checks are available for internal probes.

- `viewer` can browse, inspect and download through Stiva.
- `operator` adds backend upload and folder creation.
- `admin` adds deletion, version restoration and issuance of signed links.
- A global `admin` grant also permits connection management and access to **Workspace audit**.
  Other grants require a server ID and optionally restrict access to a single bucket.

Workspace audit shows the 100 most recent authorized writes and signed-link issuances within
`auditRetentionDays` (default 30). A signed-link event records issuance. To audit link usage, use
the provider's storage logs. Audit stores server and bucket identifiers, operation and correlation ID.
Expired events are filtered from the viewer and pruned during active use. The previous shared
workspace and desktop modes run when the policy is disabled.

Before a deployment containing database migration `003_audit`, back up the database and its matching
`master.key`. To return to an older image that predates the migration, restore the matching backup.

## Docker

```sh
docker pull corvaglia91/stiva-browser
docker volume create stiva-data
docker run --name stiva-browser --init -p 127.0.0.1:3000:3000 -v stiva-data:/data corvaglia91/stiva-browser
```

The image runs as UID 1000 and serves on port 3000. For bind mounts, pre-create a writable data directory for UID 1000. The host machine's `localhost` is not an S3 server inside a container: use a Docker-network service name, an accessible hostname, or `host.docker.internal` where supported.

## Kubernetes

The base deployment creates an internal ClusterIP service. The base pins the published multi-platform image digest. Update that digest when promoting a release. For external access, customize the [Ingress example](examples/kubernetes/authenticated-ingress.yaml) with your hostname, TLS secret, and authentication middleware. Adapt the [NetworkPolicy example](examples/kubernetes/proxy-network-policy.yaml) to your proxy namespace and pod labels. Verify the policy and health probes with your cluster network plugin. Apply the base manifests with:

```sh
kubectl apply -f k8s/
```

For an existing deployment, remove or secure the old Ingress explicitly. Applying the base does not remove previously created resources.

The manifests use a 2 GiB ReadWriteOnce PVC, a single replica, `Recreate` upgrades, ClusterIP port 3000, and an optional Ingress example using the Traefik ingress class. Choose your cluster's ingress class and storage class as needed. SQLite requires local-filesystem-compatible locking; do not use unsuitable network filesystems or scale replicas against one SQLite volume. There is no S3 credential Secret manifest. `/api/health/live` reports process health; `/api/health/ready` checks database access.

---

## Contributing 🤝

Contributions are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## Changelog 📜

Detailed release history and version changes can be found in [CHANGELOG.md](CHANGELOG.md).

## Security 🔐

If you discover a security vulnerability, please see our [Security Policy](SECURITY.md).

## License 📝

Distributed under the MIT License. See [LICENSE](LICENSE) for more information.

## Author ✍️

[Salvatore Corvaglia](https://github.com/salvatorecorvaglia)
