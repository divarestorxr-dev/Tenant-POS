// Supabase Storage remains the default for existing environments.
// Tenant POS DEV can explicitly select a private, persistent VPS filesystem bucket.
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { assertPrivateReceiptObjectPath, PRIVATE_RECEIPT_BUCKET, signDevPrivateReceipt } from "./dev-private-receipt-link";
import { pool } from "@workspace/db";
import { logger } from "./logger";
import { compressImageForStorage } from "./image-compression";

const isProduction = process.env["NODE_ENV"] === "production";
const requestedDriver = (process.env["TENANT_POS_STORAGE_DRIVER"] ?? "supabase").trim().toLowerCase();
const localStorageRequested = requestedDriver === "local";

if (localStorageRequested && (isProduction || process.env["APP_ENV"] !== "development")) {
  throw new Error("TENANT_POS_LOCAL_STORAGE_IS_DEV_ONLY");
}
if (requestedDriver !== "supabase" && requestedDriver !== "local") {
  throw new Error("TENANT_POS_STORAGE_DRIVER_INVALID");
}

const useLocalStorage = localStorageRequested;
const localStorageRoot = process.env["TENANT_POS_LOCAL_STORAGE_ROOT"]?.trim() ?? "";
const localStorageMaxBytes = Number(process.env["TENANT_POS_LOCAL_STORAGE_MAX_FILE_BYTES"] ?? 10 * 1024 * 1024);
if (useLocalStorage && (!Number.isSafeInteger(localStorageMaxBytes) || localStorageMaxBytes < 1 || localStorageMaxBytes > 10 * 1024 * 1024)) {
  throw new Error("TENANT_POS_LOCAL_STORAGE_MAX_FILE_BYTES_INVALID");
}

const supabaseUrl = isProduction
  ? (process.env["SUPABASE_URL"] ?? "")
  : (process.env["SUPABASE_URL_DEV"] ?? process.env["SUPABASE_URL"] ?? "");

const supabaseKey = isProduction
  ? (process.env["SUPABASE_SERVICE_ROLE_KEY"] ?? "")
  : (
      process.env["SUPABASE_SERVICE_ROLE_KEY_DEV"] ??
      process.env["SUPABASE_SERVICE_ROLE_KEY"] ??
      ""
    );

const useSupabase = !useLocalStorage && Boolean(supabaseUrl && supabaseKey);

if (!useSupabase && !useLocalStorage) {
  logger.warn(
    "[supabase-storage] SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY tidak dikonfigurasi. " +
    "Upload file akan gagal; tidak ada fallback penyimpanan lokal."
  );
}

export function getStorageDriver(): "local" | "supabase" {
  return useLocalStorage ? "local" : "supabase";
}

function assertBucketName(bucket: string): string {
  const value = bucket.trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(value)) {
    throw new Error("STORAGE_BUCKET_NAME_INVALID");
  }
  return value;
}

function assertObjectPath(filePath: string): string {
  if (!filePath || filePath.includes("\\") || filePath.includes("\0") || path.posix.isAbsolute(filePath)) {
    throw new Error("STORAGE_OBJECT_PATH_INVALID");
  }
  const segments = filePath.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.startsWith("."))) {
    throw new Error("STORAGE_OBJECT_PATH_INVALID");
  }
  if (segments.some((segment) => !/^[A-Za-z0-9._-]{1,180}$/.test(segment))) {
    throw new Error("STORAGE_OBJECT_PATH_INVALID");
  }
  // Internal sidecars and bucket policy files are not valid user object names.
  if (segments.some((segment) => segment.endsWith(".meta.json") || segment.endsWith(".bucket.json"))) {
    throw new Error("STORAGE_OBJECT_PATH_INVALID");
  }
  return segments.join("/");
}

async function getLocalRoot(createIfMissing = false): Promise<string> {
  if (!localStorageRoot || !path.isAbsolute(localStorageRoot) || path.resolve(localStorageRoot) === "/") {
    throw new Error("TENANT_POS_LOCAL_STORAGE_ROOT_INVALID");
  }
  const resolved = path.resolve(localStorageRoot);
  const root = path.parse(resolved).root;
  let current = root;
  for (const segment of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!createIfMissing) throw new Error("TENANT_POS_LOCAL_STORAGE_ROOT_NOT_INITIALIZED");
      // Create one component only after its parent has been verified as a real directory.
      try {
        await fs.mkdir(current, { mode: 0o700 });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
      }
      stat = await fs.lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("TENANT_POS_LOCAL_STORAGE_ROOT_SYMLINK_REFUSED");
    }
  }
  const real = await fs.realpath(resolved);
  if (real !== resolved) throw new Error("TENANT_POS_LOCAL_STORAGE_ROOT_SYMLINK_REFUSED");
  const rootStat = await fs.lstat(resolved);
  if (createIfMissing) await fs.chmod(resolved, 0o700);
  else if ((rootStat.mode & 0o077) !== 0) throw new Error("TENANT_POS_LOCAL_STORAGE_ROOT_PERMISSION_INVALID");
  return real;
}

async function assertRealDirectory(directory: string): Promise<void> {
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("STORAGE_DIRECTORY_SYMLINK_REFUSED");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      await fs.mkdir(directory, { mode: 0o700 });
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
    }
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("STORAGE_DIRECTORY_SYMLINK_REFUSED");
    }
  }
  await fs.chmod(directory, 0o700);
}

async function withLocalObjectLock<T>(bucket: string, filePath: string, operation: () => Promise<T>): Promise<T> {
  const lockKey = `tenant-pos-storage:${assertBucketName(bucket)}:${assertObjectPath(filePath)}`;
  const client = await pool.connect();
  let transactionOpen = false;
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
    const result = await operation();
    await client.query("COMMIT");
    transactionOpen = false;
    return result;
  } catch (error) {
    if (!transactionOpen) {
      // BEGIN failed: do not reuse a client with uncertain transaction state.
      releaseError = error instanceof Error ? error : new Error("TENANT_POS_STORAGE_LOCK_BEGIN_FAILED");
    } else {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        // A client with an uncertain transaction state must be destroyed, not
        // returned to the shared pool where a later request could reuse it.
        releaseError = rollbackError instanceof Error
          ? rollbackError
          : new Error("TENANT_POS_STORAGE_LOCK_ROLLBACK_FAILED");
      }
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

async function syncDirectoryBestEffort(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(directory, "r");
    await handle.sync();
  } catch (error) {
    process.emitWarning(`TENANT_POS_STORAGE_DIRECTORY_FSYNC_UNCONFIRMED:${directory}:${error instanceof Error ? error.message : "unknown"}`);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function createAtomicFile(filePath: string, buffer: Buffer): Promise<void> {
  const tempPath = path.join(path.dirname(filePath), `.tmp-${randomUUID()}`);
  try {
    const handle = await fs.open(tempPath, "wx", 0o600);
    try {
      await handle.writeFile(buffer);
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Hard-link publication is atomic and does not overwrite an existing bucket policy.
    await fs.link(tempPath, filePath);
    await syncDirectoryBestEffort(path.dirname(filePath));
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function getLocalBucketDirectory(
  bucketName: string,
  isPublic?: boolean,
  createIfMissing = false,
): Promise<string> {
  const bucket = assertBucketName(bucketName);
  const root = await getLocalRoot(createIfMissing);
  const directory = path.join(root, bucket);
  if (createIfMissing) {
    await assertRealDirectory(directory);
  } else {
    const directoryStat = await fs.lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new Error("STORAGE_BUCKET_NOT_INITIALIZED");
      throw error;
    });
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error("STORAGE_DIRECTORY_SYMLINK_REFUSED");
    }
    if ((directoryStat.mode & 0o077) !== 0) throw new Error("STORAGE_DIRECTORY_PERMISSION_INVALID");
  }

  const bucketMetadataPath = path.join(directory, ".bucket.json");
  let metadata: { version: number; isPublic: boolean };
  try {
    const stat = await fs.lstat(bucketMetadataPath);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
      throw new Error("STORAGE_BUCKET_METADATA_INVALID");
    }
    metadata = JSON.parse(await fs.readFile(bucketMetadataPath, "utf8")) as { version: number; isPublic: boolean };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Reads must never provision a bucket or decide its privacy policy.
    if (!createIfMissing || typeof isPublic !== "boolean") {
      throw new Error("STORAGE_BUCKET_NOT_INITIALIZED");
    }
    metadata = { version: 1, isPublic };
    try {
      await createAtomicFile(bucketMetadataPath, Buffer.from(JSON.stringify(metadata)));
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") throw writeError;
      const existingStat = await fs.lstat(bucketMetadataPath);
      if (!existingStat.isFile() || existingStat.isSymbolicLink() || (existingStat.mode & 0o077) !== 0) {
        throw new Error("STORAGE_BUCKET_METADATA_INVALID");
      }
      metadata = JSON.parse(await fs.readFile(bucketMetadataPath, "utf8")) as { version: number; isPublic: boolean };
    }
  }

  if (metadata.version !== 1 || typeof metadata.isPublic !== "boolean") {
    throw new Error("STORAGE_BUCKET_METADATA_INVALID");
  }
  if (typeof isPublic === "boolean" && metadata.isPublic !== isPublic) {
    throw new Error("STORAGE_BUCKET_PRIVACY_MISMATCH");
  }
  return directory;
}

async function getLocalObjectPath(
  bucket: string,
  filePath: string,
  isPublic?: boolean,
  createParents = false,
): Promise<{ bucketDirectory: string; objectPath: string; metadataPath: string }> {
  const safePath = assertObjectPath(filePath);
  const bucketDirectory = await getLocalBucketDirectory(bucket, isPublic, createParents);
  const segments = safePath.split("/");
  let parent = bucketDirectory;
  for (const segment of segments.slice(0, -1)) {
    parent = path.join(parent, segment);
    if (createParents) await assertRealDirectory(parent);
    else {
      const stat = await fs.lstat(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("STORAGE_DIRECTORY_SYMLINK_REFUSED");
      if ((stat.mode & 0o077) !== 0) throw new Error("STORAGE_DIRECTORY_PERMISSION_INVALID");
    }
  }
  const objectPath = path.join(bucketDirectory, ...segments);
  const metadataPath = `${objectPath}.meta.json`;
  if (createParents) {
    try {
      const stat = await fs.lstat(objectPath);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("STORAGE_OBJECT_TYPE_INVALID");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return { bucketDirectory, objectPath, metadataPath };
}

async function writeAtomic(filePath: string, buffer: Buffer): Promise<void> {
  const tempPath = path.join(path.dirname(filePath), `.tmp-${randomUUID()}`);
  let published = false;
  try {
    const handle = await fs.open(tempPath, "wx", 0o600);
    try {
      await handle.writeFile(buffer);
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tempPath, filePath);
    published = true;
    await syncDirectoryBestEffort(path.dirname(filePath));
  } finally {
    if (!published) await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

function assertGenerationFilename(objectPath: string, dataFile: unknown): string {
  const base = path.basename(objectPath);
  const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (typeof dataFile !== "string" || !new RegExp(`^${escapedBase}\\.data-[0-9a-f-]{36}$`).test(dataFile)) {
    throw new Error("STORAGE_OBJECT_METADATA_INVALID");
  }
  return path.join(path.dirname(objectPath), dataFile);
}

async function readLocalObject(
  bucket: string,
  filePath: string,
  requirePublic: boolean,
): Promise<{ buffer: Buffer; contentType: string }> {
  return withLocalObjectLock(bucket, filePath, async () => {
    const safe = await getLocalObjectPath(bucket, filePath, requirePublic ? true : undefined);
    const metadataStat = await fs.lstat(safe.metadataPath);
    if (!metadataStat.isFile() || metadataStat.isSymbolicLink() || (metadataStat.mode & 0o077) !== 0) {
      throw new Error("STORAGE_OBJECT_TYPE_INVALID");
    }
    const metadata = JSON.parse(await fs.readFile(safe.metadataPath, "utf8")) as {
      version: number;
      contentType: string;
      isPublic: boolean;
      dataFile: string;
    };
    if (metadata.version !== 1 || typeof metadata.contentType !== "string" || typeof metadata.isPublic !== "boolean") {
      throw new Error("STORAGE_OBJECT_METADATA_INVALID");
    }
    if (requirePublic && !metadata.isPublic) throw new Error("STORAGE_OBJECT_PRIVATE");
    if (!requirePublic && metadata.isPublic) throw new Error("STORAGE_OBJECT_PUBLIC_ROUTE_REQUIRED");
    const dataPath = assertGenerationFilename(safe.objectPath, metadata.dataFile);
    const objectStat = await fs.lstat(dataPath);
    if (!objectStat.isFile() || objectStat.isSymbolicLink()) throw new Error("STORAGE_OBJECT_TYPE_INVALID");
    if ((objectStat.mode & 0o077) !== 0) throw new Error("STORAGE_OBJECT_PERMISSION_INVALID");
    const buffer = await fs.readFile(dataPath);
    return { buffer, contentType: metadata.contentType };
  });
}

// ─── Supabase Storage client ──────────────────────────────────────────────────
let _supabaseModule: typeof import("@supabase/storage-js") | null = null;

async function getSupabaseModule() {
  if (!_supabaseModule) _supabaseModule = await import("@supabase/storage-js");
  return _supabaseModule;
}

let _client: InstanceType<typeof import("@supabase/storage-js").StorageClient> | null = null;

async function getClient() {
  if (!useSupabase) {
    throw new Error("Supabase Storage tidak dikonfigurasi.");
  }
  if (!_client) {
    const { StorageClient } = await getSupabaseModule();
    _client = new StorageClient(`${supabaseUrl}/storage/v1`, {
      apikey: supabaseKey,
      Authorization: `Bearer ${supabaseKey}`,
    });
  }
  return _client;
}

const ensuredBuckets = new Set<string>();

async function ensureBucket(
  client: Awaited<ReturnType<typeof getClient>>,
  bucket: string,
  isPublic = true,
): Promise<void> {
  if (ensuredBuckets.has(bucket) && isPublic) return;
  const { data: existing, error: getErr } = await client.getBucket(bucket);
  if (getErr && !getErr.message.toLowerCase().includes("not found")) {
    throw new Error(`Gagal memeriksa bucket "${bucket}": ${getErr.message}`);
  }
  if (!existing) {
    const { error: createErr } = await client.createBucket(bucket, {
      public: isPublic,
      fileSizeLimit: 10 * 1024 * 1024,
    });
    if (createErr && !createErr.message.includes("already exists")) {
      throw new Error(`Gagal membuat bucket "${bucket}": ${createErr.message}`);
    }
  } else if (!isPublic && existing.public) {
    const { error: updateErr } = await client.updateBucket(bucket, {
      public: false,
      fileSizeLimit: 10 * 1024 * 1024,
    });
    if (updateErr) {
      throw new Error(`Gagal mengatur bucket "${bucket}" menjadi privat: ${updateErr.message}`);
    }
  }
  ensuredBuckets.add(bucket);
}

/**
 * The delivery bucket must be provisioned privately through the approved
 * deployment process. Never create, change visibility, or fall back to a
 * public bucket here. Only the Gateway gets the expiring signed object URL.
 */
export async function assertPrivateReceiptStorageReady(objectPath: string): Promise<void> {
  assertPrivateReceiptObjectPath(objectPath);
  if (useLocalStorage) {
    signDevPrivateReceipt(objectPath);
    return;
  }
  const bucket = process.env.TENANT_PRIVATE_RECEIPT_BUCKET?.trim();
  if (bucket !== PRIVATE_RECEIPT_BUCKET) throw new Error("PRIVATE_RECEIPT_BUCKET_REQUIRED");
  const client = await getClient();
  const { data: existing, error: bucketError } = await client.getBucket(bucket);
  if (bucketError || !existing || existing.public) throw new Error("PRIVATE_RECEIPT_BUCKET_NOT_PRIVATE");
}

export async function stagePrivateReceiptPdf(objectPath: string, pdf: Buffer): Promise<string> {
  assertPrivateReceiptObjectPath(objectPath);
  if (pdf.length === 0 || pdf.length > 1024 * 1024 ||
      pdf.subarray(0, 5).toString() !== "%PDF-") throw new Error("PRIVATE_RECEIPT_INVALID_FILE");
  if (useLocalStorage) {
    // Validate the dedicated DEV signer before writing any bytes.
    const url = signDevPrivateReceipt(objectPath);
    await uploadToStorage(PRIVATE_RECEIPT_BUCKET, objectPath, pdf, "application/pdf", false,
      { compressImage: false, upsert: false });
    return url;
  }
  const bucket = process.env.TENANT_PRIVATE_RECEIPT_BUCKET?.trim();
  if (!bucket || bucket !== "tenant-receipt-pdfs-private") throw new Error("PRIVATE_RECEIPT_BUCKET_REQUIRED");
  const client = await getClient();
  const { data: existing, error: bucketError } = await client.getBucket(bucket);
  if (bucketError || !existing || existing.public) throw new Error("PRIVATE_RECEIPT_BUCKET_NOT_PRIVATE");
  const { error: uploadError } = await client.from(bucket).upload(objectPath, pdf, {
    contentType: "application/pdf", upsert: false,
  });
  if (uploadError) throw new Error("PRIVATE_RECEIPT_UPLOAD_FAILED");
  const { data, error } = await client.from(bucket).createSignedUrl(objectPath, 900);
  if (error || !data?.signedUrl || new URL(data.signedUrl).protocol !== "https:")
    throw new Error("PRIVATE_RECEIPT_SIGNING_FAILED");
  return data.signedUrl;
}

// ─── Public API ───────────────────────────────────────────────────────────────
export async function uploadToStorage(
  bucket: string,
  filename: string,
  buffer: Buffer,
  contentType: string,
  isPublic = true,
  options: { compressImage?: boolean; imageMaxDimension?: number; upsert?: boolean } = {},
): Promise<string> {
  if (useLocalStorage && buffer.byteLength > localStorageMaxBytes) {
    throw new Error("STORAGE_FILE_TOO_LARGE");
  }
  const prepared =
    options.compressImage === false
      ? { buffer, contentType }
      : await compressImageForStorage(buffer, contentType, {
          maxDimension: options.imageMaxDimension,
        });

  if (useLocalStorage) {
    if (prepared.buffer.byteLength > localStorageMaxBytes) throw new Error("STORAGE_FILE_TOO_LARGE");
    return withLocalObjectLock(bucket, filename, async () => {
      const safe = await getLocalObjectPath(bucket, filename, isPublic, true);
      if (options.upsert === false) {
        try {
          await fs.lstat(safe.metadataPath);
          throw new Error("STORAGE_OBJECT_ALREADY_EXISTS");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      const dataFile = `${path.basename(safe.objectPath)}.data-${randomUUID()}`;
      const dataPath = path.join(path.dirname(safe.objectPath), dataFile);
      await writeAtomic(dataPath, prepared.buffer);
      const metadata = Buffer.from(JSON.stringify({
        version: 1,
        contentType: prepared.contentType,
        isPublic,
        dataFile,
        storedAt: new Date().toISOString(),
      }));
      try {
        await writeAtomic(safe.metadataPath, metadata);
      } catch (error) {
        await fs.rm(dataPath, { force: true });
        throw error;
      }
      // Superseded generations are retained until offline GC after a reader/backup grace period.
      return isPublic
        ? getStoragePublicUrl(bucket, filename)
        : `${assertBucketName(bucket)}/${assertObjectPath(filename)}`;
    });
  }

  const client = await getClient();
  await ensureBucket(client, bucket, isPublic);
  const { data, error } = await client.from(bucket).upload(filename, prepared.buffer, {
    contentType: prepared.contentType,
    cacheControl: prepared.contentType.startsWith("image/") ? "31536000" : undefined,
    upsert: options.upsert !== false,
  });
  if (error) throw new Error(`Upload ke Supabase Storage gagal: ${error.message}`);
  if (!isPublic) return `${assertBucketName(bucket)}/${assertObjectPath(data.path)}`;
  const { data: urlData } = client.from(bucket).getPublicUrl(data.path);
  return urlData.publicUrl;
}

export async function deleteFromStorage(bucket: string, filePath: string): Promise<void> {
  if (useLocalStorage) {
    return withLocalObjectLock(bucket, filePath, async () => {
      assertBucketName(bucket);
      const safeFilePath = assertObjectPath(filePath);
      let safe: Awaited<ReturnType<typeof getLocalObjectPath>>;
      try {
        safe = await getLocalObjectPath(bucket, safeFilePath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const message = error instanceof Error ? error.message : "";
        if (code === "ENOENT" || message === "STORAGE_BUCKET_NOT_INITIALIZED" || message === "TENANT_POS_LOCAL_STORAGE_ROOT_NOT_INITIALIZED") return;
        throw error;
      }

      let metadataStat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
      try {
        metadataStat = await fs.lstat(safe.metadataPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (metadataStat) {
        if (!metadataStat.isFile() || metadataStat.isSymbolicLink() || (metadataStat.mode & 0o077) !== 0) {
          throw new Error("STORAGE_OBJECT_METADATA_INVALID");
        }
        const metadata = await fs.readFile(safe.metadataPath, "utf8").then((raw) => JSON.parse(raw) as { dataFile?: unknown });
        assertGenerationFilename(safe.objectPath, metadata.dataFile);
      }

      // Remove the logical pointer first. The advisory lock serializes reads/writes/deletes across API processes.
      await fs.rm(safe.metadataPath, { force: true });
      const base = path.basename(safe.objectPath);
      const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const generationPattern = new RegExp(`^${escapedBase}\\.data-[0-9a-f-]{36}$`);
      for (const entry of await fs.readdir(path.dirname(safe.objectPath))) {
        if (!generationPattern.test(entry)) continue;
        const generationPath = path.join(path.dirname(safe.objectPath), entry);
        const stat = await fs.lstat(generationPath);
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("STORAGE_OBJECT_TYPE_INVALID");
        await fs.rm(generationPath, { force: true });
      }
      await syncDirectoryBestEffort(path.dirname(safe.objectPath));
    });
  }
  if (!useSupabase) return;
  const client = await getClient();
  // Preserve the pre-existing Supabase behavior outside the DEV-only driver.
  await client.from(bucket).remove([filePath]);
}

export async function downloadFromStorage(
  bucket: string,
  filePath: string,
): Promise<{ buffer: Buffer; contentType: string }> {
  if (useLocalStorage) return readLocalObject(bucket, filePath, false);
  const client = await getClient();
  const { data, error } = await client.from(bucket).download(filePath);
  if (error || !data) {
    throw new Error(`Download dari Supabase Storage gagal: ${error?.message ?? "file tidak ditemukan"}`);
  }
  return {
    buffer: Buffer.from(await data.arrayBuffer()),
    contentType: data.type || "application/octet-stream",
  };
}

export async function downloadPublicFromStorage(
  bucket: string,
  filePath: string,
): Promise<{ buffer: Buffer; contentType: string }> {
  if (!useLocalStorage) throw new Error("LOCAL_PUBLIC_STORAGE_ROUTE_DISABLED");
  return readLocalObject(bucket, filePath, true);
}

export function getStoragePublicUrl(bucket: string, filePath: string): string {
  if (useLocalStorage) {
    const safeBucket = assertBucketName(bucket);
    const safePath = assertObjectPath(filePath);
    return `/api/storage/public/${encodeURIComponent(safeBucket)}?path=${encodeURIComponent(safePath)}`;
  }
  if (!_client) {
    return `${supabaseUrl}/storage/v1/object/public/${bucket}/${filePath}`;
  }
  const { data } = _client.from(bucket).getPublicUrl(filePath);
  return data.publicUrl;
}

export function getStoragePrivateUrl(bucket: string, filePath: string): string {
  const safeBucket = assertBucketName(bucket);
  const safePath = assertObjectPath(filePath);
  return `/api/storage/private/${encodeURIComponent(safeBucket)}?path=${encodeURIComponent(safePath)}`;
}

export function isAllowedLocalPublicStorageUrl(value: string, bucket: string): boolean {
  if (!useLocalStorage || !value.startsWith("/") || value.startsWith("//")) return false;
  try {
    const parsed = new URL(value, "https://tenant-pos.local");
    if (parsed.origin !== "https://tenant-pos.local") return false;
    if (parsed.pathname !== `/api/storage/public/${encodeURIComponent(assertBucketName(bucket))}`) return false;
    if (parsed.searchParams.size !== 1) return false;
    const objectPath = parsed.searchParams.get("path");
    if (!objectPath) return false;
    assertObjectPath(objectPath);
    return true;
  } catch {
    return false;
  }
}

export function isAllowedPublicStorageUrl(value: string, bucket: string): boolean {
  if (isAllowedLocalPublicStorageUrl(value, bucket)) return true;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return false;
    const hostname = parsed.hostname.toLowerCase();
    if (!(hostname.endsWith(".supabase.co") || hostname.endsWith(".supabase.in"))) return false;
    const prefix = `/storage/v1/object/public/${encodeURIComponent(assertBucketName(bucket))}/`;
    if (!parsed.pathname.startsWith(prefix)) return false;
    const remainder = parsed.pathname.slice(prefix.length);
    if (!remainder) return false;
    return remainder.split("/").every((segment) => {
      let decoded: string;
      try { decoded = decodeURIComponent(segment); } catch { return false; }
      return !!decoded && decoded !== "." && decoded !== ".." && !decoded.includes("/") && !decoded.includes("\\");
    });
  } catch {
    return false;
  }
}

export function getPaymentProofBucket(): string {
  const configuredBucket = process.env["SUPABASE_STORAGE_BUCKET"]?.trim();
  return configuredBucket && !/^https?:\/\//i.test(configuredBucket)
    ? configuredBucket
    : "payment-proofs";
}

export function getStorageObjectPath(storedUrl: string, expectedBucket: string): string | null {
  const value = storedUrl.trim();
  if (!value) return null;
  const normalizePath = (raw: string): string | null => {
    let decoded: string;
    try { decoded = decodeURIComponent(raw); } catch { return null; }
    decoded = decoded.replace(/^\/+/, "");
    if (!decoded || decoded.includes("..") || decoded.includes("\\")) return null;
    return decoded;
  };
  if (value.startsWith("/") && !value.startsWith("//")) {
    try {
      const parsed = new URL(value, "https://tenant-pos.local");
      const expectedRoute = `/api/storage/private/${encodeURIComponent(assertBucketName(expectedBucket))}`;
      if (parsed.origin !== "https://tenant-pos.local" || parsed.pathname !== expectedRoute || parsed.searchParams.size !== 1) return null;
      const rawPath = parsed.searchParams.get("path");
      return rawPath ? normalizePath(rawPath) : null;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(value);
    const match = parsed.pathname.match(/\/storage\/v1\/object\/(?:public|authenticated|sign)\/([^/]+)\/(.+)$/);
    if (match && decodeURIComponent(match[1]) === expectedBucket) return normalizePath(match[2]);
    return null;
  } catch {
    const bucketPrefix = `${expectedBucket}/`;
    const rawPath = value.startsWith(bucketPrefix) ? value.slice(bucketPrefix.length) : value;
    return normalizePath(rawPath);
  }
}

export { supabaseUrl };
