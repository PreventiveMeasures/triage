// SRI `sha512-<base64>`, shared by the create and verify sides of bundle
// storage: any drift would make freshly-fetched bundles fail their re-hash.
export async function computeSha512Integrity(bytes) {
  const hashBuf = await crypto.subtle.digest('SHA-512', bytes)
  return `sha512-${new Uint8Array(hashBuf).toBase64()}`
}
