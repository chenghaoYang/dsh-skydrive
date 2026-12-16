/**
 * Agent-pointer glide math.
 *
 * The pointer travels along a cubic Bézier that bows gently upward (a glide,
 * not a straight robotic line), eased so it leaves promptly and settles softly
 * onto the target. Duration scales with distance within a calm 320–880ms band.
 * While moving it leans a few degrees into its horizontal velocity and draws a
 * short fading trail; at rest it is perfectly upright.
 */

export interface Point {
  x: number
  y: number
}

export interface Glide {
  p0: Point
  p1: Point
  p2: Point
  p3: Point
  startMs: number
  durationMs: number
  length: number
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

export function planGlide(from: Point, to: Point, startMs: number): Glide {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  const inv = length > 0 ? 1 / length : 0
  // Unit normal; flip it so the arc bows toward the top of the screen.
  let nx = dy * inv
  let ny = -dx * inv
  if (ny > 0 || (ny === 0 && nx < 0)) {
    nx = -nx
    ny = -ny
  }
  const bow = clamp(length * 0.16, 0, 72)
  return {
    p0: from,
    p1: { x: from.x + dx * 0.28 + nx * bow, y: from.y + dy * 0.28 + ny * bow },
    p2: { x: from.x + dx * 0.78 + nx * bow * 0.45, y: from.y + dy * 0.78 + ny * bow * 0.45 },
    p3: to,
    startMs,
    durationMs: clamp(260 + length * 0.5, 320, 880),
    length,
  }
}

/** Blend of smootherstep and ease-out-cubic: brisk departure, soft landing. */
export function glideEase(u: number): number {
  const x = clamp(u, 0, 1)
  const smoother = x * x * x * (x * (x * 6 - 15) + 10)
  const out = 1 - Math.pow(1 - x, 3)
  return 0.4 * smoother + 0.6 * out
}

export function cubicPoint(g: Glide, e: number): Point {
  const m = 1 - e
  const a = m * m * m
  const b = 3 * m * m * e
  const c = 3 * m * e * e
  const d = e * e * e
  return {
    x: a * g.p0.x + b * g.p1.x + c * g.p2.x + d * g.p3.x,
    y: a * g.p0.y + b * g.p1.y + c * g.p2.y + d * g.p3.y,
  }
}

export function cubicTangent(g: Glide, e: number): Point {
  const m = 1 - e
  return {
    x: 3 * m * m * (g.p1.x - g.p0.x) + 6 * m * e * (g.p2.x - g.p1.x) + 3 * e * e * (g.p3.x - g.p2.x),
    y: 3 * m * m * (g.p1.y - g.p0.y) + 6 * m * e * (g.p2.y - g.p1.y) + 3 * e * e * (g.p3.y - g.p2.y),
  }
}

export interface GlideSample {
  point: Point
  /** Lean in degrees (clockwise positive), 0 at both ends of the glide. */
  tilt: number
  progress: number
  done: boolean
}

export function sampleGlide(g: Glide, nowMs: number): GlideSample {
  const u = g.durationMs > 0 ? clamp((nowMs - g.startMs) / g.durationMs, 0, 1) : 1
  const e = glideEase(u)
  const tan = cubicTangent(g, e)
  const speed = Math.hypot(tan.x, tan.y) || 1
  const lean = clamp((tan.x / speed) * 12, -12, 12) * Math.sin(Math.PI * u)
  return { point: cubicPoint(g, e), tilt: lean, progress: u, done: u >= 1 }
}

/**
 * SVG path for the trail: the stretch of curve covered in the last `spanMs`.
 * Returns null once the glide has landed (the trail fades out via CSS).
 */
export function trailPath(
  g: Glide,
  nowMs: number,
  spanMs = 150,
  samples = 10,
): { d: string; tail: Point; head: Point } | null {
  const uNow = g.durationMs > 0 ? (nowMs - g.startMs) / g.durationMs : 1
  if (uNow >= 1 || g.length < 24) return null
  const pts: Point[] = []
  for (let i = 0; i <= samples; i++) {
    const t = nowMs - spanMs * (1 - i / samples)
    const u = clamp((t - g.startMs) / g.durationMs, 0, 1)
    pts.push(cubicPoint(g, glideEase(u)))
  }
  const head = pts[pts.length - 1]
  const tail = pts[0]
  if (Math.hypot(head.x - tail.x, head.y - tail.y) < 2) return null
  const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
  return { d, tail, head }
}

export function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
  } catch {
    return false
  }
}
