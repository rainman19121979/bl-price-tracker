import { prisma } from './db'
import { redis } from './redis'

// ---------------------------------------------------------------------------
// Alte Angebots-Schnappschuesse aufraeumen (seit 2026-12-11).
// Gerechnet und angezeigt wird ueberall nur der NEUESTE Schnappschuss je
// (Teil, Zustand, Vollstaendigkeit, Land). Aeltere wurden nie gelesen, haben
// price_stock aber auf 12,7 Mio Zeilen wachsen lassen (Abfragen 80-165 s).
// Behalten wird der neueste je Schluessel -- auch wenn er alt ist, denn liefert
// BL keine Angebote, rechnet der Tracker mit dem letzten Stand, der Daten hatte.
// Laeuft einmal pro Tag und schaut nur Teile an, deren Angebote in den letzten
// 3 Tagen neu geholt wurden (nur dort koennen neue Ueberholte entstehen).
// ---------------------------------------------------------------------------

const DAY_KEY = 'stock:retention:day'

export async function pruneSupersededStockSnapshots(): Promise<number | null> {
  const today = new Date().toISOString().slice(0, 10)
  try {
    if ((await redis.get(DAY_KEY)) === today) return null
  } catch { /* redis down: trotzdem laufen */ }

  const deleted = await prisma.$executeRawUnsafe(`
    DELETE FROM price_stock s
    WHERE s.part_id IN (
        SELECT id FROM parts
        WHERE GREATEST(last_stock_crawl_n, last_stock_crawl_u) > now() - interval '3 days')
      AND EXISTS (
        SELECT 1 FROM price_stock n
        WHERE n.part_id = s.part_id AND n.new_or_used = s.new_or_used
          AND n.completeness IS NOT DISTINCT FROM s.completeness
          AND n.seller_country = s.seller_country
          AND n.fetched_at > s.fetched_at)`)

  try { await redis.set(DAY_KEY, today, 'EX', 3 * 86400) } catch { /* ignore */ }
  return deleted
}
