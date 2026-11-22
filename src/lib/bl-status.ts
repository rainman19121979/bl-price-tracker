import { redis } from './redis'
import { BrickLinkApiError } from './bricklink-api'

// ---------------------------------------------------------------------------
// BrickLink-Ausfall erkennen und abfangen.
// Gemeinsamer Zustand in Redis fuer Crawler, Externe API, Refresh-Knopf und
// Dashboard. Bei einem Ausfall (Wartungsseite, 5xx, Timeout) wird mit
// wachsenden Pausen erneut versucht: 30 s, 1, 2, 4, 8 Min ... (verdoppelt), max. 6 h. Waehrend
// der Pause fragt niemand BL -- die Externe API antwortet mit alten Daten.
// ---------------------------------------------------------------------------

const KEY = 'bl:status'
const BASE_BACKOFF_MS = 30_000
const MAX_BACKOFF_MS = 6 * 60 * 60_000  // 6 h -- ein Ausfall ist kein Weltuntergang

export interface BlOutage {
  since: string        // erster Fehlschlag
  lastError: string
  failures: number
  nextTryAt: string    // vorher nicht erneut fragen
}

export function isBlUnavailable(err: unknown): err is BrickLinkApiError {
  return err instanceof BrickLinkApiError && err.unavailable
}

export async function getBlOutage(): Promise<BlOutage | null> {
  try {
    const raw = await redis.get(KEY)
    return raw ? JSON.parse(raw) as BlOutage : null
  } catch {
    return null
  }
}

/** true = BL ist gerade als ausgefallen bekannt und die Pause laeuft noch. */
export async function blInBackoff(): Promise<BlOutage | null> {
  const o = await getBlOutage()
  return o && Date.parse(o.nextTryAt) > Date.now() ? o : null
}

/** Fehlschlag merken; liefert den neuen Stand (inkl. naechstem Versuch). */
export async function markBlDown(err: unknown): Promise<BlOutage> {
  const prev = await getBlOutage()
  const failures = (prev?.failures ?? 0) + 1
  const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (failures - 1))
  const o: BlOutage = {
    since: prev?.since ?? new Date().toISOString(),
    lastError: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    failures,
    nextTryAt: new Date(Date.now() + backoff).toISOString(),
  }
  try { await redis.set(KEY, JSON.stringify(o), 'EX', 30 * 24 * 3600) } catch { /* ignore */ }
  return o
}

/** Erfolgreicher Abruf: Ausfall vorbei. Liefert den alten Stand (fuer Log), sonst null. */
export async function markBlUp(): Promise<BlOutage | null> {
  const prev = await getBlOutage()
  if (prev) { try { await redis.del(KEY) } catch { /* ignore */ } }
  return prev
}
