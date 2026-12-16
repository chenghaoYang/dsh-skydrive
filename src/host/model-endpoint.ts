/** User-selected model routes. A bare origin means the standard v1 API.
 * Preserve versioned gateways and accept the exact endpoint too. */
export function modelEndpoint(base: string | undefined, route: 'chat/completions' | 'messages' | 'systemone' | 'audio/transcriptions'): string {
  let url: URL
  try {
    url = new URL(base?.trim() || '')
  } catch {
    throw new Error('Set the model service URL in SkyDrive settings.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP(S) model URL without credentials, query or fragment.')
  }
  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/' + route) ? path : (path || '/v1') + '/' + route
  return url.href
}

export interface ModelCredential {
  apiKey?: string
  apiKeyEnv?: string
  env?: NodeJS.ProcessEnv
}

// The Host reads exactly the requested variable. A missing named key must not
// silently turn an authenticated request into an anonymous one.
export function modelKey(options: ModelCredential): string {
  if (options.apiKey?.trim()) return options.apiKey.trim()
  const variable = options.apiKeyEnv?.trim()
  if (!variable) return ''
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(variable)) throw new Error('Enter an environment variable name, not the key.')
  const value = (options.env ?? process.env)[variable]?.trim()
  if (!value) throw new Error('The configured key variable is unavailable in the DSH Host.')
  return value
}

export function modelName(id?: string): string {
  if (!id?.trim()) throw new Error('Set the model ID in SkyDrive settings.')
  return id.trim()
}
