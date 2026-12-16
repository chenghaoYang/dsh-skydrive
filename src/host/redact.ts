/**
 * Mask credentials in text that came from an upstream service (response
 * bodies, error strings) before it lands in an Error message, a run record or
 * the status endpoint. Upstreams sometimes echo the request back, including the
 * `Authorization` header or the key that was rejected.
 */

const MASK = '[redacted]'

const SECRET_PATTERNS: readonly RegExp[] = [
  // `Authorization: Bearer <token>` / `bearer <token>`
  /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // OpenAI / Anthropic / LiteLLM style keys: sk-..., sk-ant-..., sk_live_...
  /\bsk[-_][A-Za-z0-9_-]{8,}/g,
  // JWT-shaped strings: three base64url segments, the first one a JSON header.
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  // `x-api-key: ...`, `api_key=...`, `"apiKey": "..."`
  /\b((?:x-)?api[-_]?key["']?\s*[:=]\s*["']?)[^\s"',;}&]{6,}/gi,
]

/**
 * Return `text` with bearer tokens, `sk-...` keys, JWTs, `api_key=...` values
 * and every value in `secrets` (configured keys, at least 6 characters)
 * replaced by `[redacted]`. Never logs or returns the secret values.
 */
export function redactSecrets(
  text: string,
  secrets: Iterable<string | null | undefined> = [],
): string {
  if (typeof text !== 'string' || text.length === 0) return typeof text === 'string' ? text : ''
  let out = text
  for (const raw of secrets) {
    const secret = typeof raw === 'string' ? raw.trim() : ''
    if (secret.length < 6) continue
    out = out.split(secret).join(MASK)
  }
  out = out.replace(SECRET_PATTERNS[0], `$1 ${MASK}`)
  out = out.replace(SECRET_PATTERNS[1], MASK)
  out = out.replace(SECRET_PATTERNS[2], MASK)
  out = out.replace(SECRET_PATTERNS[3], `$1${MASK}`)
  return out
}
