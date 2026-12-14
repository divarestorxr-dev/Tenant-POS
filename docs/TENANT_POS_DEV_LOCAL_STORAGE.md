# Tenant POS DEV — local VPS storage

**Scope:** isolated Tenant POS DEV only. PROD continues to use its existing Supabase Storage configuration.

## Runtime configuration

- `TENANT_POS_STORAGE_DRIVER=local`
- `TENANT_POS_LOCAL_STORAGE_ROOT=/var/lib/tenant-pos/storage`
- Host bind mount: `/var/lib/tenant-pos-dev/storage:/var/lib/tenant-pos/storage:rw`
- Host storage root and bucket directories: `0700`; object and metadata files: `0600`. The isolated API runs as unprivileged UID/GID `21951:21951` with all Linux capabilities dropped and `no-new-privileges`; the host storage root is owned by UID/GID `21951:21951`. These permissions do not provide application-level encryption at rest; backup encryption and key custody remain separate operational requirements.
- Local driver refuses to start when `NODE_ENV=production` or `APP_ENV` is not exactly `development`.
- Supabase Storage remains the default when the local driver is not explicitly selected. There is no automatic local fallback in PROD.

## Buckets and access

- `payment-proofs` is private. Upload references are stored as `payment-proofs/<object-path>` and are read only through the existing authenticated/tenant/site-scoped proof routes. The proof handlers also understand private `expense-receipts` references for the POS manual-payment flow.
- `contract-docs` and `expense-receipts` are private. They are exposed only through `/api/storage/private/:bucket?path=...`, which checks a matching booking/expense database reference and the active site before reading. Booking and expense list/detail APIs rewrite legacy Supabase URLs to the authenticated route when using Supabase; the local DEV deployment stores the same-origin private route directly.
- Tenant logo proxy is restricted to public `tenant-logos` objects only. It never attaches a service-role credential, rejects redirects, validates image MIME, and enforces a 5 MiB streaming limit. Local DEV logo URLs are read through the same public bucket helper.
- Public buckets (for example tenant logos) are served only through `/api/storage/public/:bucket?path=...`. The endpoint checks both bucket and object metadata before streaming.
- Bucket privacy is fixed at creation. A private bucket cannot be promoted to public through the API.
- The helper rejects path traversal, backslashes, reserved metadata filenames, hidden metadata paths and symlinked path components. Public reads are strictly read-only: they cannot create or chmod the storage root, initialize buckets, or change bucket policy. Bucket policy metadata is atomically published (safe for concurrent first uploads).
- Each object is written as a unique immutable data generation; a single atomic mode-0600 sidecar rename publishes the generation pointer together with content type/privacy metadata. Temporary names are independent of user filenames to stay below filesystem component limits, and temporary files are cleaned on failed writes. Readers, uploads and deletes take a PostgreSQL transaction-scoped advisory lock per bucket/object key, serializing operations across API processes. Superseded generations are retained so in-flight readers are not raced by cleanup; offline garbage collection requires a defined reader/backup grace period. Directory fsync is attempted after publication/deletion; unsupported fsync emits a warning and remains a durability/backup acceptance consideration.

## Persistence and backup

The container root filesystem is read-only. Only the dedicated host bind mount is writable. The storage directory is not inside the source worktree and therefore survives a source checkout/redeploy. Before DEV deployment, create the host directory owned by UID/GID `21951:21951` with mode `0700`, then include it in the server backup/restore test. Do not copy payment proofs into Git or expose the host directory through Nginx static file serving.

## Acceptance gates

1. Unit tests prove private/public bucket semantics, path traversal refusal, symlink and permissive-directory refusal, object permissions, atomic generation publication, cross-process lock semantics, private route reference/site authorization, logo proxy allowlisting, tenant membership filtering, and production fail-closed behavior.
2. Disposable DEV smoke test uploads synthetic files to `payment-proofs`, `contract-docs` and `expense-receipts`; verifies authenticated/site-scoped reads, cross-site and public denial, local logo proxy, and restart persistence.
3. Public logo test verifies only an explicitly public bucket can be fetched.
4. Verify backup/restore for the local bucket.
5. Do not enable this source in the running container until independent review, exact-SHA CI and a separately approved DEV rollout.
