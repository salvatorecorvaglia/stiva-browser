# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Update Electron to `45.8.3` and the S3 client to `3.1200.0`.
- Use the Playwright `1.66.1` image for browser tests.
- Exclude local credentials and environment files from the Docker build context.
- Update pnpm to `12.31.0` and Biome to `2.6.12`.
- Configure Dependabot cooldowns, grouped minor and patch updates, and scoped
  commit messages.

## [1.4.1] - 2026-12-23

### Added

- Suggest downloads on the website based on the visitor’s operating system
  and CPU architecture.
- Add a GitHub Pages site with a gallery of the S3 workspace and an overview of
  desktop and self-hosted options.

### Changed

- Require Node.js `24.15.0` or later for the server and desktop packages.
- Update TypeScript to `7.1.2`.
- Deploy the GitHub Pages site from `site/` with GitHub Actions.
- Require successful CI for the tagged commit before building release artifacts, skip ordinary CI jobs during release builds, and run desktop unit tests only in branch CI.
- Update the S3 client and presigner packages to AWS SDK `3.1194.0` on the server and `3.1192.0` on the desktop. Update Electron to `45.8.1`, Helmet to `9.0.0`, Lucide to `1.94.0`, Biome to `2.6.11`, Playwright to `1.66.0`, and Vite to `8.4.4`.
- Add weekly Dependabot checks for Docker Compose files under `tests/oidc`.
- Expand `.dockerignore` to keep local data, secrets, desktop packaging output,
  caches, test artifacts, and agent tooling out of the server image build
  context, and update `.gitignore` for runtime state, Playwright caches, and
  agent tooling directories.
- Rename the Docker Compose file to `compose.yaml` and update the deployment
  scripts and tests to use it.

### Fixed

- Include `libatomic` in the container and run the readiness check directly
  with Node.js so it works without a shell.

### Security

- Build the production image from a shell-free `scratch` runtime that keeps Alpine package metadata for vulnerability scanning.

## [1.4.0] - 2026-12-09

### Added

- Let desktop users and authenticated workspace administrators inspect inactive resumable uploads and remove local records after checking the original storage provider.

### Changed

- Load inactive sidebar bucket groups on expansion and limit concurrent folder-prefix verification. Deployments can disable verification with `STIVA_VERIFY_FOLDER_PREFIXES=false` after confirming provider behavior.
- Bound the browser transfer queue and release canceled queued files immediately.

### Fixed

- Reject browser storage actions when the reviewed connection revision is stale. Stop remaining deletion batches if the connection changes mid-operation.
- Let unrelated resumable upload sessions proceed independently. Expired and detached records stop consuming active quota, and expired uploads on matching connections receive bounded cleanup.
- Allow large backend uploads through the OIDC Nginx example while enforcing a 16 MiB limit on resumable parts.
- Restore ordinary browser uploads over plain HTTP, show the actual expiration of signed links, and keep pending create and delete dialogs open until their results are available.

### Security

- Make the Kubernetes base internal-only, provide authenticated ingress and proxy network policy examples, and pin the default Compose and Kubernetes images to a published digest. Existing installations must explicitly remove or secure any previously applied Ingress.
- Require manual updates for ad-hoc-signed macOS builds and update the Electron packaging `minimatch` overrides to `11.0.10`.

## [1.3.2] - 2026-12-01

### Added

- Configure direct buckets and starting prefixes for connections without permission to list all buckets. Search recursively by key prefix across pages, and save favorite buckets and folders on web and desktop.
- Enable optional workspace identity behind an OIDC proxy, with viewer, operator, and administrator roles scoped by connection or bucket. Global administrators can review an audit log that distinguishes signed-link issuance, partial results, and unconfirmed operations.
- Configure managed Amazon S3 connections with AWS STS web identity. Sessions renew from a projected token file, and presigned URLs expire within the signing session's lifetime.
- Enable conditional uploads, folder creation, and recursive deletion on compatible managed connections. Add protected server-side copy for individual objects and batches of up to 50, plus same-bucket rename with separate reporting when source removal fails or remains unconfirmed.
- Resume backend downloads using a single byte range with a strong ETag or immutable version ID. Pause and resume multipart uploads on web and desktop by reselecting the original file and reconciling saved parts with S3.
- Enable optional SHA-256 verification for backend uploads and full downloads where supported. The object inspector can verify a stored full-object checksum for objects up to 64 MiB.
- Read object tags, bucket versioning, MFA Delete, and lifecycle rules. Generate bounded prefix reports with CSV export and an explicit partial status, and browse verified Amazon S3 Inventory manifests with links to the original data files.
- Add live provider probes, an AWS STS and Inventory acceptance test, and a disposable Keycloak, OAuth2 Proxy, and Nginx login fixture.

### Changed

- Add database migrations for direct bucket configurations and workspace audit records. Staging verifies backup restoration when rolling back across schema versions.
- Stabilize managed connection revisions across restarts when the configuration and credential source remain the same.
- Update the S3 client and presigner packages to AWS SDK `3.1182.0` on the server and desktop. Update Electron to `45.5.0` and Lucide to `1.85.0`.
- Publish verified container images exclusively to Docker Hub.
- Isolate Playwright artifacts from staging reports.
- Verify the generated TLS certificate in the local OIDC fixture readiness checks.

### Fixed

- Restore the Biome quality gate by aligning its schema with the installed version and documenting the CSS cascade exceptions.
- Write the staging rollback baseline archive directly to disk.

### Security

- Pin affected `minimatch` versions in Electron packaging to `11.0.1`.
- Remove Alpine OpenSSL libraries from the runtime image while retaining system CA certificates and Node.js's bundled OpenSSL.

### Compatibility

- The MinIO community fixture verifies versioning, ranged reads, multipart upload resume, and SHA-256. Keep conditional options disabled on this fixture because it accepted conflicting copy and deletion requests.
- Local PostgreSQL, OIDC, Docker staging, and Electron smoke tests passed. Live AWS S3 and Ceph RGW acceptance tests require dedicated test environments.

## [1.3.1] - 2026-11-20

### Added

- Add a **View deleted items** option to list objects whose current version is a delete marker, including deleted files in subfolders, with pagination.
- Open a deleted object's version history through **Choose version to restore** to recover a retained data version as a new current version while preserving its history.
- Add declarative S3 server configuration through `SERVERS_CONFIG_FILE`, with credentials loaded from separate files for Kubernetes ConfigMap/Secret mounts or Docker volumes.
- Keep managed servers read-only in the UI and API alongside user-created connections; apply configuration changes, credential rotation, and connection removal on restart without modifying S3 objects.
- Add Kubernetes configuration examples and reject invalid managed configuration at startup with redacted errors.
- Add Linux ARM64 desktop builds and a separate `latest-linux-arm64.yml` update feed for ARM64 AppImage updates.
- Display the application version in the footer with a responsive layout.

### Changed

- Update application and desktop dependencies, including AWS SDK `3.1171.0`, better-sqlite3 `13.2.0`, Electron `45.3.4`, express-rate-limit `8.7.4`, and Lucide `1.75.0`.
- Upgrade TypeScript to `7.0.2` and refresh frontend tooling, including Vite `8.3.8`, Tailwind CSS `4.3.5`, and Biome `2.6.8`, along with application and desktop lockfiles.
- Align the pinned Playwright dependency, CI browser image, and local browser test image at `1.65.1`.
- Install pinned pnpm `12.16.1` explicitly in the container build.
- Refresh pinned CI actions and exclude withdrawn advisory `GHSA-fc5q-39xc-vjpf` from application and desktop dependency audits.

### Fixed

- Retry macOS installer builds up to three times only when DMG detachment fails because the device is busy.
- Delete empty folders with a single-object request and add a signed Content-MD5 checksum to bulk deletions for compatibility with S3 providers that require it.
- Preserve storage service error codes in deletion results instead of reporting every failure as `UnconfirmedDeletion`.
- Exclude folder prefixes containing only deleted versions from listings while retaining empty folder markers and folders with current nested objects.

### Security

- Upgrade inherited Alpine runtime packages and require zlib `1.4-r0` or newer in the container image.
- Require container OpenSSL libraries `libcrypto3` and `libssl3` at `3.5.9-r1` or newer.

## [1.3.0] - 2026-11-01

### Added

- Add controlled Compose image updates with health checks, a persistent image journal, and recovery to previous images.
- Add Kubernetes updates with explicit context, immutable image digests, readiness checks, and automatic rollout recovery.
- Add desktop update checks, download and restart dialogs, verified in-place macOS updates, and release update feeds for macOS, Windows, and Linux AppImage.
- Add a standalone Electron desktop app with local SQLite storage and a private authenticated backend.
- Build macOS Apple Silicon/Intel, Windows x64, and Linux x64 installers, with desktop smoke tests and release attachments.
- Add light and dark workspace visual checks, browser coverage for upload queues and persistent deletion results, and CI checks for documentation links and desktop dependency vulnerabilities.

### Changed

- Split CI into independent workflow validation, quality, dependency audit, integration, browser and container checks, with a final required aggregate check.
- Cache Docker builds and scan CI and native release images for high and critical vulnerabilities before publication.
- Update AWS SDK, Lucide and Biome dependencies and refresh the project logo.
- Extract workspace navigation, upload scheduling, and folder deletion into dedicated hooks and components.
- Cache bucket listings briefly per server configuration, tighten workspace spacing, and consolidate dark theme surface colors.

### Fixed

- Update the Docker `latest` tag and GitHub latest-release marker only for the highest stable version, preventing older releases from replacing them.
- Limit uploads to four active workers, confirm replacement of existing objects, and reject stale server configurations before contacting storage.
- Keep complete partial-deletion failures available in a dialog until dismissed and retain error notifications until dismissed.
- Reject missing or repeated object pagination tokens and handle missing object size and content type safely in metadata and previews.
- Keep request cancellation scoped to each S3 request without modifying the underlying client, while allowing multipart cleanup after disconnection.
- Preserve website redirects and server-side encryption settings when restoring object versions with a single copy.
- Validate desktop update readiness before stopping the backend, relaunch if the installer fails to start, and stop stalled or interrupted macOS update downloads.

## [1.2.0] - 2026-10-26

### Added

- Add light, dark, and system themes with a persistent preference and live updates when the system theme changes.

### Changed

- Group sidebar buckets by server and switch connections automatically when opening a bucket from another server.

### Fixed

- Preserve the browser's Host header through the Vite development proxy so same-origin API changes are accepted.
- Close the server manager after saving and select the saved server in the workspace.

## [1.1.0] - 2026-10-24

### Added

- Support PostgreSQL configuration storage through `DB_URI`, with migrations and SQLite retained as the default.
- Add recursive folder deletion with a bounded preview, typed confirmation, and partial-failure reporting.
- Browse object versions and delete markers, download historical versions, restore them as new current versions, and permanently delete specific versions with typed confirmation.
- Restore objects larger than 5 GiB with multipart copy while preserving metadata and tags and cleaning up failed copies.
- Add a tag-triggered release workflow that validates the package version, extracts changelog release notes, and runs CI before publishing.
- Build and smoke-test Linux amd64 and arm64 container images on native runners, then publish multi-platform images from the tested digests to Docker Hub and GHCR.

### Fixed

- Preserve raw upload bytes across accepted route variants; settle multipart work and confirm cleanup on failure or cancellation.
- Retain partial deletion results, bound request sizes, and prevent stale credential updates.
- Enforce upstream deadlines, disconnect cancellation, API throttling, and operation concurrency limits.
- Preserve active transfers on bucket refresh; repair mobile focus, contrast, copied S3 URIs, and lazy previews.
- Preserve opaque S3 version markers, including MinIO pagination state, and order delete markers with their history.
- Repair native dialog keyboard containment, accessible inspector tabs, active-navigation contrast, and Safari local HTTP asset loading.
- Apply a shared per-client rate limit to static assets and dashboard fallback routes before filesystem access.

### Changed

- Adopt pnpm with a pinned package-manager version and Biome for linting, formatting, and import checks.
- Extract shared contracts, transfer services, credential encryption, schema migrations, workspace components, file-drop handling, and feature styles.
- Enforce a warning-free lint gate; scan representative UI states with axe across three browser engines.
- Add bounded-label Prometheus metrics, tested alert rules, and an isolated HTTPS staging drill for concurrent transfer performance, cleanup faults, and SQLite/PostgreSQL rollback.
- Add conditional configuration updates, configurable proxy trust and resource limits, coverage gates, and disposable S3 integration fixtures.

## [1.0.0] - 2026-10-23

### Added

- First implementation of Stiva Browser.
