// Zero-dependency Set-of-Mark (SoM) bitmap overlay renderer & fast frame-diff fingerprinter
// for Atrium Live and Global OS Desktop Computer Use screenshots.
// Operates directly on raw BGRA (Electron NativeImage.toBitmap()) or RGBA pixel buffers so
// models see crisp [d1], [d2], ... control badges on their screenshot copy while the user's
// real screen stays completely untouched.

export interface SomElementBox {
  ref: string
  role: string
  x: number
  y: number
  width: number
  height: number
  isPassword?: boolean
}

export interface SomRenderOptions {
  /** Electron `NativeImage.toBitmap()` returns BGRA; browser canvas returns RGBA. Default `'bgra'`. */
  pixelFormat?: 'bgra' | 'rgba'
  /** Maximum number of element tags stamped onto a single frame (default 36). */
  maxTags?: number
}

interface RgbColor {
  r: number
  g: number
  b: number
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

// 5x7 crisp bitmap font (5 bits per row, MSB on left) for ref labels like "d1", "d24".
const GLYPHS_5X7: Record<string, readonly number[]> = {
  d: [0b00001, 0b00001, 0b01111, 0b10001, 0b10001, 0b10001, 0b01111],
  e: [0b00000, 0b00000, 0b01110, 0b10001, 0b11111, 0b10000, 0b01110],
  '0': [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  '1': [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  '2': [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  '3': [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  '4': [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  '5': [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  '6': [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  '7': [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  '8': [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  '9': [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
}

const COLOR_ACCENT: RgbColor = { r: 217, g: 107, b: 67 } // Atrium terracotta
const COLOR_EDIT: RgbColor = { r: 47, g: 125, b: 246 } // Input / text box blue
const COLOR_PASSWORD: RgbColor = { r: 220, g: 69, b: 59 } // Credential warning red
const COLOR_PILL_BG: RgbColor = { r: 24, g: 23, b: 21 } // Dark charcoal pill
const COLOR_WHITE: RgbColor = { r: 255, g: 255, b: 255 }

function accentForElement(el: SomElementBox): RgbColor {
  const role = el.role.toLowerCase()
  if (el.isPassword || role === 'passwordedit') return COLOR_PASSWORD
  if (role === 'edit' || role === 'combobox' || role === 'document') return COLOR_EDIT
  return COLOR_ACCENT
}

function rectsOverlap(a: Rect, b: Rect, pad = 1): boolean {
  return (
    a.x < b.x + b.w + pad &&
    a.x + a.w + pad > b.x &&
    a.y < b.y + b.h + pad &&
    a.y + a.h + pad > b.y
  )
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}

function blendPixel(
  buf: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  color: RgbColor,
  alpha: number,
  bgra: boolean,
): void {
  if (x < 0 || y < 0 || x >= width || y >= height) return
  const idx = (y * width + x) * 4
  const c0 = bgra ? color.b : color.r
  const c1 = color.g
  const c2 = bgra ? color.r : color.b
  if (alpha >= 0.999) {
    buf[idx] = c0
    buf[idx + 1] = c1
    buf[idx + 2] = c2
    buf[idx + 3] = 255
    return
  }
  const inv = 1 - alpha
  buf[idx] = Math.round(buf[idx]! * inv + c0 * alpha)
  buf[idx + 1] = Math.round(buf[idx + 1]! * inv + c1 * alpha)
  buf[idx + 2] = Math.round(buf[idx + 2]! * inv + c2 * alpha)
  buf[idx + 3] = 255
}

function drawOutlineRect(
  buf: Uint8Array,
  width: number,
  height: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  color: RgbColor,
  alpha: number,
  bgra: boolean,
): void {
  if (rw < 2 || rh < 2) return
  const x0 = clamp(Math.round(rx), 0, width - 1)
  const y0 = clamp(Math.round(ry), 0, height - 1)
  const x1 = clamp(Math.round(rx + rw - 1), 0, width - 1)
  const y1 = clamp(Math.round(ry + rh - 1), 0, height - 1)
  for (let x = x0; x <= x1; x++) {
    blendPixel(buf, width, height, x, y0, color, alpha, bgra)
    blendPixel(buf, width, height, x, y1, color, alpha, bgra)
  }
  for (let y = y0 + 1; y < y1; y++) {
    blendPixel(buf, width, height, x0, y, color, alpha, bgra)
    blendPixel(buf, width, height, x1, y, color, alpha, bgra)
  }
}

function drawFilledRect(
  buf: Uint8Array,
  width: number,
  height: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  color: RgbColor,
  alpha: number,
  bgra: boolean,
): void {
  const x0 = clamp(Math.round(rx), 0, width)
  const y0 = clamp(Math.round(ry), 0, height)
  const x1 = clamp(Math.round(rx + rw), 0, width)
  const y1 = clamp(Math.round(ry + rh), 0, height)
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      blendPixel(buf, width, height, x, y, color, alpha, bgra)
    }
  }
}

function drawBitmapText(
  buf: Uint8Array,
  width: number,
  height: number,
  text: string,
  startX: number,
  startY: number,
  color: RgbColor,
  bgra: boolean,
): void {
  let cx = startX
  for (const ch of text.toLowerCase()) {
    const rows = GLYPHS_5X7[ch]
    if (rows) {
      for (let ry = 0; ry < 7; ry++) {
        const bits = rows[ry]!
        for (let rx = 0; rx < 5; rx++) {
          if ((bits >> (4 - rx)) & 1) {
            blendPixel(buf, width, height, cx + rx, startY + ry, color, 1, bgra)
          }
        }
      }
    }
    cx += 6
  }
}

/**
 * Stamps compact high-contrast Set-of-Mark (`d1`, `d2`, ...) badges and subtle bounding boxes
 * onto a raw screenshot pixel buffer in-place. Returns the count of rendered element badges.
 */
export function renderSetOfMarkOverlay(
  bitmap: Uint8Array,
  width: number,
  height: number,
  elements: SomElementBox[],
  opts?: SomRenderOptions,
): { renderedCount: number } {
  if (width < 32 || height < 32 || bitmap.length < width * height * 4 || elements.length === 0) {
    return { renderedCount: 0 }
  }
  const bgra = (opts?.pixelFormat ?? 'bgra') === 'bgra'
  const maxTags = Math.max(1, Math.min(48, opts?.maxTags ?? 36))
  const placedBadges: Rect[] = []
  let renderedCount = 0

  for (const el of elements) {
    if (renderedCount >= maxTags) break
    const ref = el.ref.trim().toLowerCase()
    if (!ref || ref.length > 5) continue
    const ex = Math.round(el.x)
    const ey = Math.round(el.y)
    const ew = Math.round(el.width)
    const eh = Math.round(el.height)
    if (ew < 8 || eh < 8) continue
    if (ex >= width - 2 || ey >= height - 2 || ex + ew <= 2 || ey + eh <= 2) continue

    const accent = accentForElement(el)
    // Skip full-window mega containers from getting a distracting huge outline, still badge them.
    if (ew < width * 0.85 || eh < height * 0.85) {
      drawOutlineRect(bitmap, width, height, ex, ey, ew, eh, accent, 0.52, bgra)
    }

    const textWidth = ref.length * 6 - 1
    const bw = textWidth + 6
    const bh = 13
    const candidates: Rect[] = [
      { x: ex, y: ey - bh - 1, w: bw, h: bh },
      { x: ex + 1, y: ey + 1, w: bw, h: bh },
      { x: ex + ew - bw, y: ey - bh - 1, w: bw, h: bh },
      { x: ex, y: ey + eh + 1, w: bw, h: bh },
      { x: ex + ew - bw - 1, y: ey + 1, w: bw, h: bh },
    ]

    let chosen: Rect | null = null
    for (const c of candidates) {
      if (c.x < 1 || c.y < 1 || c.x + c.w > width - 1 || c.y + c.h > height - 1) continue
      if (!placedBadges.some((p) => rectsOverlap(c, p, 1))) {
        chosen = c
        break
      }
    }
    if (!chosen) {
      const fallback: Rect = {
        x: clamp(ex, 1, Math.max(1, width - bw - 1)),
        y: clamp(ey - bh, 1, Math.max(1, height - bh - 1)),
        w: bw,
        h: bh,
      }
      if (placedBadges.some((p) => rectsOverlap(fallback, p, 0))) {
        // Skip stamping an unreadable completely colliding badge.
        continue
      }
      chosen = fallback
    }

    placedBadges.push(chosen)
    drawFilledRect(bitmap, width, height, chosen.x, chosen.y, chosen.w, chosen.h, COLOR_PILL_BG, 0.9, bgra)
    drawOutlineRect(bitmap, width, height, chosen.x, chosen.y, chosen.w, chosen.h, accent, 0.96, bgra)
    drawBitmapText(bitmap, width, height, ref, chosen.x + 3, chosen.y + 3, COLOR_WHITE, bgra)
    renderedCount += 1
  }

  return { renderedCount }
}

/**
 * Computes a tiny uniform luminance grid fingerprint from a raw BGRA/RGBA bitmap for
 * fast frame-change detection (<0.2ms on 1280x720).
 */
export function computeFrameFingerprint(
  bitmap: Uint8Array,
  width: number,
  height: number,
  opts?: { pixelFormat?: 'bgra' | 'rgba'; cols?: number; rows?: number },
): Uint8Array {
  const cols = Math.max(2, opts?.cols ?? 16)
  const rows = Math.max(2, opts?.rows ?? 12)
  const out = new Uint8Array(cols * rows)
  if (width <= 0 || height <= 0 || bitmap.length < width * height * 4) return out
  const bgra = (opts?.pixelFormat ?? 'bgra') === 'bgra'
  let k = 0
  for (let r = 0; r < rows; r++) {
    const py = Math.min(height - 1, Math.floor(((r + 0.5) * height) / rows))
    for (let c = 0; c < cols; c++) {
      const px = Math.min(width - 1, Math.floor(((c + 0.5) * width) / cols))
      const idx = (py * width + px) * 4
      const red = bgra ? bitmap[idx + 2]! : bitmap[idx]!
      const green = bitmap[idx + 1]!
      const blue = bgra ? bitmap[idx]! : bitmap[idx + 2]!
      out[k++] = Math.round(0.299 * red + 0.587 * green + 0.114 * blue)
    }
  }
  return out
}

/** Returns the mean absolute luminance difference (0..255) between two fingerprints. */
export function computeFingerprintDiff(
  a: Uint8Array | null | undefined,
  b: Uint8Array | null | undefined,
): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 255
  let sum = 0
  for (let i = 0; i < a.length; i++) {
    sum += Math.abs(a[i]! - b[i]!)
  }
  return sum / a.length
}

/** True when two captured desktop frames have virtually identical pixel luminance across the grid. */
export function isFrameEffectivelyUnchanged(
  prev: Uint8Array | null | undefined,
  next: Uint8Array | null | undefined,
  threshold = 1.5,
): boolean {
  return computeFingerprintDiff(prev, next) < threshold
}
