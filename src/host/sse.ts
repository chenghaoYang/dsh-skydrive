/**
 * Incremental Server-Sent Events `data:` JSON decoder shared by the Chat Completions
 * and Messages streams.
 *
 * Ported from upstream PR #32 (Freefall `providers/_http.py`, "read JSON split
 * across SSE data lines"): one JSON object may span several `data:` lines of a
 * single event, while other servers send one object per line and omit the blank
 * separator. Both shapes decode here.
 *
 * It also decodes UTF-8 incrementally (`TextDecoder` stream mode). Calling
 * `Buffer#toString('utf8')` per network chunk turns a multi-byte character that
 * straddles two chunks (common with Chinese DeepSeek output) into U+FFFD.
 */

/** Stop buffering a multi-line event past this size (a broken server, not JSON). */
const MAX_PENDING_CHARS = 1_048_576

/**
 * True when `text` could still become valid JSON if more text were appended: it
 * opens an object/array that is not closed yet, or ends inside a string.
 */
export function isIncompleteJsonPrefix(text: string): boolean {
  const t = text.trimStart()
  if (!t.startsWith('{') && !t.startsWith('[')) return false
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{' || ch === '[') {
      depth++
    } else if (ch === '}' || ch === ']') {
      depth--
      // Closed (or over-closed) before the end: structurally complete, so a
      // parse failure means invalid JSON, not a missing continuation.
      if (depth <= 0) return false
    }
  }
  return depth > 0 || inString
}

/**
 * Whether `line` can be the next line of the multi-line JSON value started in
 * `pending`. A line break can never sit inside a JSON string, so a prefix that
 * ends inside a string was truncated. A line that is a complete JSON value on
 * its own continues `pending` only where a value is expected (after `[`, `:`
 * or an array `,`) and the joined text then closes into valid JSON.
 */
function continuesPending(pending: string, line: string): boolean {
  const stack: string[] = []
  let inString = false
  let escaped = false
  for (let i = 0; i < pending.length; i++) {
    const ch = pending[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') stack.push(ch)
    else if (ch === '}' || ch === ']') stack.pop()
  }
  if (inString) return false
  let standalone: unknown
  try {
    standalone = JSON.parse(line)
  } catch {
    return true // not a value of its own: let the join decide
  }
  if (standalone === null || typeof standalone !== 'object') return true
  const last = pending.trimEnd().slice(-1)
  const inArray = stack[stack.length - 1] === '['
  if (!(last === '[' || last === ':' || (last === ',' && inArray))) return false
  const closers = stack
    .slice()
    .reverse()
    .map((c) => (c === '{' ? '}' : ']'))
    .join('')
  try {
    JSON.parse(`${pending}\n${line}${closers}`)
    return true
  } catch {
    return false
  }
}

export class SseJsonDecoder {
  private readonly utf8 = new TextDecoder('utf-8')
  private lineBuffer = ''
  private pending: string[] = []
  private finished = false

  /** True once `data: [DONE]` was seen; later input is ignored. */
  get done(): boolean {
    return this.finished
  }

  /** Feed raw bytes (or already-decoded text); returns complete JSON events. */
  push(chunk: Uint8Array | string): unknown[] {
    const out: unknown[] = []
    if (this.finished) return out
    this.lineBuffer += typeof chunk === 'string' ? chunk : this.utf8.decode(chunk, { stream: true })
    let nl = this.lineBuffer.indexOf('\n')
    while (nl >= 0 && !this.finished) {
      const line = this.lineBuffer.slice(0, nl)
      this.lineBuffer = this.lineBuffer.slice(nl + 1)
      this.handleLine(line, out)
      nl = this.lineBuffer.indexOf('\n')
    }
    return out
  }

  /** End of stream: a missing final newline / blank line still closes the event. */
  end(): unknown[] {
    const out: unknown[] = []
    if (this.finished) return out
    this.lineBuffer += this.utf8.decode()
    const rest = this.lineBuffer
    this.lineBuffer = ''
    if (rest.length > 0) this.handleLine(rest, out)
    if (!this.finished) this.handleLine('', out)
    return out
  }

  private handleLine(rawLine: string, out: unknown[]): void {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      // Event boundary: decode what the event carried, or drop it if incomplete.
      if (this.pending.length > 0) {
        const joined = this.pending.join('\n')
        this.pending = []
        this.tryEmit(joined, out)
      }
      return
    }
    if (!line.startsWith('data:')) return // comments (`:`), `event:`, `id:`, `retry:`
    const data = line.slice(5).trim()
    if (data === '[DONE]') {
      this.finished = true
      this.pending = []
      return
    }
    if (!data) return

    if (this.pending.length > 0 && !continuesPending(this.pending.join('\n'), data)) {
      // In a stream without blank-line separators a truncated line would
      // otherwise stay pending forever and swallow every later event: when the
      // new line cannot continue it, drop the stale prefix and start over.
      this.pending = []
    }

    if (this.pending.length === 0) {
      if (this.tryEmit(data, out)) return
      if (isIncompleteJsonPrefix(data)) this.pending.push(data)
      return
    }

    this.pending.push(data)
    const joined = this.pending.join('\n')
    if (this.tryEmit(joined, out)) {
      this.pending = []
    } else if (!isIncompleteJsonPrefix(joined) || joined.length > MAX_PENDING_CHARS) {
      this.pending = []
    }
  }

  private tryEmit(text: string, out: unknown[]): boolean {
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      return false
    }
    if (value !== null && typeof value === 'object') out.push(value)
    return true
  }
}
