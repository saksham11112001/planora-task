/**
 * Cloudflare R2 storage client (S3-compatible, zero egress fees).
 *
 * Required env vars (all must be set to activate R2):
 *   R2_ACCOUNT_ID          – Cloudflare account ID (found in dashboard URL)
 *   R2_ACCESS_KEY_ID       – R2 API token "Access Key ID"
 *   R2_SECRET_ACCESS_KEY   – R2 API token "Secret Access Key"
 *   R2_BUCKET_NAME         – bucket name (default: upfloat-attachments)
 *
 * When env vars are absent the helper functions throw with a clear message
 * so callers can detect R2 as unconfigured and fall back gracefully.
 */
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

export { PutObjectCommand }

// ── Configuration ─────────────────────────────────────────────────────────────

const R2_ACCOUNT_ID       = process.env.R2_ACCOUNT_ID
const R2_ACCESS_KEY_ID    = process.env.R2_ACCESS_KEY_ID
const R2_SECRET_ACCESS_KEY= process.env.R2_SECRET_ACCESS_KEY
export const R2_BUCKET    = process.env.R2_BUCKET_NAME ?? 'upfloat-attachments'

/**
 * True when all required R2 environment variables are present.
 * Use this in upload routes to decide whether to use R2 or a fallback.
 */
export const R2_CONFIGURED =
  Boolean(R2_ACCOUNT_ID) &&
  Boolean(R2_ACCESS_KEY_ID) &&
  Boolean(R2_SECRET_ACCESS_KEY)

// ── Client (lazy — only constructed when vars are present) ────────────────────

function getR2Client(): S3Client {
  if (!R2_CONFIGURED) {
    throw new Error(
      'R2 is not configured. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY in your environment.'
    )
  }
  return new S3Client({
    region:   'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId:     R2_ACCESS_KEY_ID!,
      secretAccessKey: R2_SECRET_ACCESS_KEY!,
    },
  })
}

// Singleton — created once on first use (after env is verified)
let _r2: S3Client | null = null
function r2(): S3Client {
  if (!_r2) _r2 = getR2Client()
  return _r2
}

// ── Operations ────────────────────────────────────────────────────────────────

/**
 * Upload a file buffer to R2. Throws if R2 is not configured.
 */
export async function uploadToR2(
  key:         string,
  body:        Buffer | Uint8Array,
  contentType: string,
): Promise<void> {
  await r2().send(new PutObjectCommand({
    Bucket:      R2_BUCKET,
    Key:         key,
    Body:        body,
    ContentType: contentType,
  }))
}

/**
 * Delete an object from R2. Silently ignores missing keys.
 * No-ops if R2 is not configured.
 */
export async function deleteFromR2(key: string): Promise<void> {
  if (!R2_CONFIGURED) return
  try {
    await r2().send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }))
  } catch {
    // Key not found — nothing to delete
  }
}

/**
 * List every object key under a prefix.
 *
 * Paged, because R2 (like S3) returns at most 1000 keys per call and reports
 * the truncation in `IsTruncated` rather than erroring. Reading one page would
 * silently see only the first thousand keys.
 *
 * `maxKeys` is a stop so a runaway prefix cannot page for ever. Hitting it
 * returns what was found rather than throwing — callers that need
 * completeness should pass a ceiling they know covers the prefix.
 */
export async function listR2Keys(prefix: string, maxKeys = 10_000): Promise<string[]> {
  const out: string[] = []
  let token: string | undefined

  do {
    const res = await r2().send(new ListObjectsV2Command({
      Bucket:            R2_BUCKET,
      Prefix:            prefix,
      ContinuationToken: token,
    }))
    for (const o of res.Contents ?? []) {
      if (o.Key) out.push(o.Key)
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined
  } while (token && out.length < maxKeys)

  return out
}

/**
 * Generate a presigned PUT URL so the browser can upload directly to R2,
 * bypassing Vercel entirely (zero Vercel bandwidth used for the upload).
 *
 * Requires R2 CORS to allow PUT from your domain. Set once in Cloudflare
 * dashboard → R2 → bucket → Settings → CORS:
 *   AllowedOrigins: ["https://upfloat.co"]
 *   AllowedMethods: ["PUT"]
 *   AllowedHeaders: ["Content-Type"]
 */
export async function r2PresignedPutUrl(
  key:         string,
  contentType: string,
  expiresIn =  300,
): Promise<string> {
  const cmd = new PutObjectCommand({
    Bucket:      R2_BUCKET,
    Key:         key,
    ContentType: contentType,
  })
  return getSignedUrl(r2(), cmd, { expiresIn })
}

/**
 * Generate a time-limited presigned download URL.
 *
 * @param key        R2 object key (= storage_path stored in DB)
 * @param expiresIn  Seconds until URL expires (default 300, max 604800 = 7 days)
 * @param fileName   When set, adds Content-Disposition: attachment header
 */
export async function r2SignedUrl(
  key:       string,
  expiresIn = 300,
  fileName?: string,
): Promise<string> {
  const cmd = new GetObjectCommand({
    Bucket: R2_BUCKET,
    Key:    key,
    ...(fileName
      ? { ResponseContentDisposition: `attachment; filename="${fileName.replace(/"/g, '')}"` }
      : {}),
  })
  return getSignedUrl(r2(), cmd, { expiresIn })
}
