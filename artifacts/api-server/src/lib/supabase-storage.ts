// Supabase Storage remains the default for existing environments.
// Tenant POS DEV can explicitly select a private, persistent VPS filesystem bucket.
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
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
if (useLocalStorage && (!Number.isSafeInteger(localStorageMaxBytes) || localStorageMaxBytes < 1 || localStorageMaxBytes > 100 * 1024 * 1024)) {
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
  return segments.join("/");
}

async function getLocalRoot(): Promise<string> {
  if (!localStorageRoot || !path.isAbsolute(localStorageRoot) || path.resolve(localStorageRoot) === "/") {
    throw new Error("TENANT_POS_LOCAL_STORAGE_ROOT_INVALID");
  }
  const resolved = path.resolve(localStorageRoot);
  await fs.mkdir(resolved, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("TENANT_POS_LOCAL_STORAGE_ROOT_NOT_PRIVATE_DIRECTORY");
  }
  await fs.chmod(resolved, 0o700);
  const real = await fs.realpath(resolved);
  if (real !== resolved) {
    throw new Error("TENANT_POS_LOCAL_STORAGE_ROOT_SYMLINK_REFUSED");
  }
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

async function createAtomicFile(filePath: string, buffer: Buffer): Promise<void> {
  const tempPath = `${filePath}.tmp-${randomUUID()}`;
  const handle = await fs.open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(buffer);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    // Hard-link publication is atomic and does not overwrite an existing bucket policy.
    await fs.link(tempPath, filePath);
  } finally {
    await fs.rm(tempPath, { force: true });
  }
}

async function getLocalBucketDirectory(bucketName: string, isPublic?: boolean): Promise<string> {
  const bucket = assertBucketName(bucketName);
  const root = await getLocalRoot();
  const directory = path.join(root, bucket);
  await assertRealDirectory(directory);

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
    if (typeof isPublic !== "boolean") throw new Error("STORAGE_BUCKET_NOT_INITIALIZED");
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
  const bucketDirectory = await getLocalBucketDirectory(bucket, isPublic);
  const segments = safePath.split("/");
  let parent = bucketDirectory;
  for (const segment of segments.slice(0, -1)) {
    parent = path.join(parent, segment);
    if (createParents) await assertRealDirectory(parent);
    else {
      const stat = await fs.lstat(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("STORAGE_DIRECTORY_SYMLINK_REFUSED");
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
  const tempPath = `${filePath}.tmp-${randomUUID()}`;
  const handle = await fs.open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(buffer);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tempPath, filePath);
    await fs.chmod(filePath, 0o600);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

async function readLocalObject(
  bucket: string,
  filePath: string,
  requirePublic: boolean,
): Promise<{ buffer: Buffer; contentType: string }> {
  const safe = await getLocalObjectPath(bucket, filePath, requirePublic ? true : undefined);
  const [objectStat, metadataStat] = await Promise.all([
    fs.lstat(safe.objectPath),
    fs.lstat(safe.metadataPath),
  ]);
  if (!objectStat.isFile() || objectStat.isSymbolicLink() || !metadataStat.isFile() || metadataStat.isSymbolicLink()) {
    throw new Error("STORAGE_OBJECT_TYPE_INVALID");
  }
  if ((objectStat.mode & 0o077) !== 0 || (metadataStat.mode & 0o077) !== 0) {
    throw new Error("STORAGE_OBJECT_PERMISSION_INVALID");
  }
  const metadata = JSON.parse(await fs.readFile(safe.metadataPath, "utf8")) as {
    version: number;
    contentType: string;
    isPublic: boolean;
  };
  if (metadata.version !== 1 || typeof metadata.contentType !== "string" || typeof metadata.isPublic !== "boolean") {
    throw new Error("STORAGE_OBJECT_METADATA_INVALID");
  }
  if (requirePublic && !metadata.isPublic) throw new Error("STORAGE_OBJECT_PRIVATE");
  const buffer = await fs.readFile(safe.objectPath);
  return { buffer, contentType: metadata.contentType };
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

// ─── Public API ───────────────────────────────────────────────────────────────
export async function uploadToStorage(
  bucket: string,
  filename: string,
  buffer: Buffer,
  contentType: string,
  isPublic = true,
  options: { compressImage?: boolean; imageMaxDimension?: number } = {},
): Promise<string> {
  const prepared =
    options.compressImage === false
      ? { buffer, contentType }
      : await compressImageForStorage(buffer, contentType, {
          maxDimension: options.imageMaxDimension,
        });

  if (useLocalStorage) {
    if (prepared.buffer.byteLength > localStorageMaxBytes) throw new Error("STORAGE_FILE_TOO_LARGE");
    const safe = await getLocalObjectPath(bucket, filename, isPublic, true);
    await writeAtomic(safe.objectPath, prepared.buffer);
    const metadata = Buffer.from(JSON.stringify({
      version: 1,
      contentType: prepared.contentType,
      isPublic,
      storedAt: new Date().toISOString(),
    }));
    await writeAtomic(safe.metadataPath, metadata);
    return isPublic
      ? getStoragePublicUrl(bucket, filename)
      : `${assertBucketName(bucket)}/${assertObjectPath(filename)}`;
  }

  const client = await getClient();
  await ensureBucket(client, bucket, isPublic);
  const { data, error } = await client.from(bucket).upload(filename, prepared.buffer, {
    contentType: prepared.contentType,
    cacheControl: prepared.contentType.startsWith("image/") ? "31536000" : undefined,
    upsert: true,
  });
  if (error) throw new Error(`Upload ke Supabase Storage gagal: ${error.message}`);
  const { data: urlData } = client.from(bucket).getPublicUrl(data.path);
  return urlData.publicUrl;
}

export async function deleteFromStorage(bucket: string, filePath: string): Promise<void> {
  if (useLocalStorage) {
    const safe = await getLocalObjectPath(bucket, filePath);
    const stat = await fs.lstat(safe.objectPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw new Error("STORAGE_OBJECT_TYPE_INVALID");
    await fs.rm(safe.objectPath, { force: true });
    await fs.rm(safe.metadataPath, { force: true });
    return;
  }
  if (!useSupabase) return;
  const client = await getClient();
  const { error } = await client.from(bucket).remove([filePath]);
  if (error) throw new Error(`Delete dari Supabase Storage gagal: ${error.message}`);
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
