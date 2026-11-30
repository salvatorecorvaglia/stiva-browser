# Contributing to Stiva Browser 🖼️

Thanks for helping improve Stiva Browser. Bug reports, features, documentation, and tests are welcome.

## Local setup

```sh
git switch -c fix/describe-your-change
pnpm install --frozen-lockfile
pnpm dev
```

Open http://localhost:5173. Vite proxies `/api` requests to Express on port 3000.
Use disposable S3 buckets and development credentials when testing uploads, restores, or deletion.

The default database is SQLite in `./data`. Set `DATA_DIR` to use a separate development data
directory, or `DB_URI` to use PostgreSQL. Keep credentials, database files, `master.key`, and presigned
URLs out of commits, logs, issue reports, and screenshots.

## Project layout

- `web/`: React interface, styles, and API client.
- `server/`: Express API, S3 services, resource admission, persistence, encryption, and versioned migrations.
- `shared/`: API contracts and validation shared between frontend and backend.
- `tests/`: API, persistence, integration, and browser tests.
- `k8s/` and `Dockerfile`: deployment configuration.
- `.github/workflows/`: CI and release automation.

## Making changes

Keep each pull request focused and follow the surrounding TypeScript patterns. Biome controls
formatting, lint rules, and import organization; use `pnpm check:fix` for safe automatic fixes.
Review the resulting diff and avoid unrelated formatting changes. The check command rejects warnings;
keep any necessary suppressions narrow and explain their behavior.

Add or update tests for behavior changes, especially credential handling, persistence, S3 operations,
and destructive actions. Update the README when configuration, API behavior, or user workflows change.
For dependency changes, use pnpm and commit the updated `pnpm-lock.yaml` with `package.json`.

## Validation

Run the core checks before submitting code changes:

```sh
pnpm check
pnpm typecheck
pnpm test:coverage
pnpm build
```

For interface changes, install both configured browser engines and run the browser suite. Playwright builds and starts its
own production test server on port 4173:

```sh
pnpm exec playwright install chromium webkit
pnpm test:browser
```

On Linux, Playwright may also require system dependencies via
`pnpm exec playwright install --with-deps chromium webkit`.
For a reproducible Linux environment on another host, run:

```sh
docker build -f tests/browser/Dockerfile -t stiva-browser:test-engines .
docker run --rm --init --ipc=host stiva-browser:test-engines
```

This image contains test browsers and compiler tools and is separate from the production image.

CI also runs the following Docker-backed checks. These require a running Docker daemon:

```sh
node tests/run-postgres.mjs
pnpm test:s3
docker build --tag stiva-browser .
node tests/container-smoke.mjs
pnpm test:staging
```

The PostgreSQL runner provisions a temporary database and tests persistence and migration. The
container smoke test checks security and persistence using the image built above. Staging measures
concurrent transfers and read latency, exercises monitoring fault injection, and verifies promotion,
rollback and backup restoration with production images. Keep two revisions available in shallow
checkouts (`git fetch --depth=2`) or provide an explicit baseline image.

Some tests are conditional: PostgreSQL tests require `STIVA_TEST_DB_URI` (set by the runner), and live
versioned S3 tests require `STIVA_TEST_VERSIONED_S3`, with optional `STIVA_TEST_ACCESS_KEY` and
`STIVA_TEST_SECRET_KEY`. Use a disposable endpoint for live tests; they create and delete resources.
Mention skipped or unavailable checks in your pull request.

## Provider and identity acceptance tests

`pnpm test:s3` runs the versioned MinIO fixture and a compatibility probe. Probe output identifies
the provider and distinguishes verified capabilities from results that need investigation. To
probe AWS S3 or Ceph RGW, run `pnpm test:provider` with these settings:

- `STIVA_PROVIDER_ENDPOINT`, `STIVA_PROVIDER_LABEL` (include the version), `STIVA_PROVIDER_REGION`
  and `STIVA_PROVIDER_BUCKET` (a disposable, unversioned bucket).
- `STIVA_TEST_ACCESS_KEY`, `STIVA_TEST_SECRET_KEY` and, if needed, `STIVA_PROVIDER_SESSION_TOKEN`.
- `STIVA_PROVIDER_PATH_STYLE=false` for virtual-host addressing. To fail on a required capability,
  set `STIVA_PROVIDER_REQUIRE` to a comma-separated list of names printed by the probe.

The probe creates uniquely named keys and attempts to clean them up before exiting. Check its
output before enabling conditional writes, copy, or checksum options.

`pnpm test:aws:live` checks a managed AWS web-identity connection with a pre-existing nonempty
test object and an AWS-generated Inventory snapshot. Set `STIVA_AWS_LIVE_CONFIG`,
`STIVA_AWS_LIVE_SERVER_ID`, `STIVA_AWS_LIVE_BUCKET`, `STIVA_AWS_LIVE_KEY`,
`STIVA_AWS_LIVE_INVENTORY_BUCKET` and `STIVA_AWS_LIVE_MANIFEST`. It reads these resources.

`pnpm test:oidc` runs interactive login against a staging deployment using the Nginx, OAuth2 Proxy
and Keycloak configuration. Set `STIVA_OIDC_URL` plus `STIVA_OIDC_VIEWER_USER`,
`STIVA_OIDC_VIEWER_PASSWORD`, `STIVA_OIDC_ADMIN_USER` and `STIVA_OIDC_ADMIN_PASSWORD` for
dedicated test users. The test configuration disables traces, videos, and screenshots. To create a
disposable local identity stack instead, first build the `stiva-browser` image and then run
`pnpm test:oidc:local` with Docker running and port 18443 free.

### Local acceptance baseline

| Environment                                      | Verified                                                                                                                  | Open                                                                                                                                                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MinIO community fixture `RELEASE.2025-10-15`     | Listing, version history, Range, multipart, Stiva upload resume and SHA-256                                               | Conditional copy and deletion accepted conflicting requests. Conditional PUT and multipart completion did not meet the probe expectations. Keep the conditional options disabled for this fixture. |
| Keycloak 26.4.7, OAuth2 Proxy 7.12.0, Nginx 1.28 | Viewer and admin browser login, role enforcement and admin audit access                                                   | Deployment-specific settings on external installations                                                                                                                                             |
| Docker staging, baseline `342886e`               | Production container smoke, SQLite and PostgreSQL promotion and recovery, storage cancellation, monitoring and load gates | AWS S3 and Ceph RGW require dedicated external fixtures                                                                                                                                            |

On the local MinIO fixture, a listing with 12 folder prefixes issued 13 `ListObjectsV2` calls.
The local staging run reached about 10.5 ms maximum read p95 across the three load profiles and
about 277 MiB peak memory. These measurements describe the isolated fixture workload.

## Pull requests

Open a pull request against `main` and complete the repository's pull request template. Include:

- The problem and the resulting behavior, with a related issue link when available.
- Tests and manual checks performed, including any limitations.
- Screenshots for visible interface changes.
- Any compatibility, configuration, migration, or deployment impact.

Review your diff for accidental secrets and generated files before submitting. Keep discussion
respectful, respond to review feedback, and ensure CI passes before merge.

---

Happy coding! 🖼️
