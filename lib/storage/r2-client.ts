import { S3Client } from '@aws-sdk/client-s3'

let r2ClientInstance: S3Client | null = null

export function getR2BucketName(): string {
  const bucket = process.env.R2_BUCKET_NAME?.trim()
  if (!bucket) {
    throw new Error('R2_BUCKET_NAME is not configured. Refusing to fall back to a default bucket.')
  }
  return bucket
}

export function getR2Endpoint(): string {
  if (process.env.R2_ENDPOINT) {
    return process.env.R2_ENDPOINT
  }
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID
  if (accountId) {
    return `https://${accountId}.r2.cloudflarestorage.com`
  }
  return ''
}

export function isR2Configured(): boolean {
  const hasBucket = Boolean(process.env.R2_BUCKET_NAME?.trim())
  const hasKeys = Boolean(process.env.R2_ACCESS_KEY_ID?.trim() && process.env.R2_SECRET_ACCESS_KEY?.trim())
  const hasEndpoint = Boolean(process.env.R2_ENDPOINT?.trim() || process.env.CLOUDFLARE_ACCOUNT_ID?.trim())
  return hasBucket && hasKeys && hasEndpoint
}

export function getR2Client(): S3Client {
  if (!isR2Configured()) {
    throw new Error('Cloudflare R2 credentials or endpoint not configured in environment variables.')
  }

  if (!r2ClientInstance) {
    r2ClientInstance = new S3Client({
      region: 'auto',
      endpoint: getR2Endpoint(),
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      },
    })
  }

  return r2ClientInstance
}
