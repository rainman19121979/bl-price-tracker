import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

// Dashboard-Auswertung. Liest NUR den Lot-Cache auf user_watchlists (gefuellt
// von lot-pricing.ts, gleicher Laenderfilter wie die Preisberechnung):
//   - market_sold_90d_qty / _avg  -> Ladenhueter, Durchsatz
//   - suggested_price             -> Preisabweichung
// Vorher Live-Aggregation ueber price_sales/price_stock (80-100 s) und eine
// eigene Formel-Rechnung ohne sold6mCount/soldIntl6m* (falsche Empfehlungen).

interface LotRow {
  part_no: string; color_id: number; part_name: string | null;
  color_name: string | null; item_type: string; new_or_used: string;
  my_quantity: number; my_price: number; qty_sold: number; avg_price: number;
  suggested: number;
}

const COLS = `p.part_no, p.color_id, p.part_name, p.color_name, p.item_type, w.new_or_used,
  COALESCE(w.my_quantity, 0)::int AS my_quantity,
  COALESCE(w.my_price, 0)::float AS my_price,
  COALESCE(w.market_sold_90d_qty, 0)::int AS qty_sold,
  COALESCE(w.market_sold_90d_avg, 0)::float AS avg_price,
  COALESCE(w.suggested_price, 0)::float AS suggested`;

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = parseInt(session.user.id);

  // Preis nach Rabatt, so wie ihn der Kaeufer sieht
  const netPrice = "(w.my_price::float * (1 - COALESCE(w.sale_rate, 0) / 100.0))";
  const diffPct = `((${netPrice} - w.suggested_price::float) / w.suggested_price::float * 100)`;
  const marginBase = `FROM user_watchlists w JOIN parts p ON p.id = w.part_id
    WHERE w.user_id = $1 AND w.my_price > 0 AND NOT w.price_locked AND w.suggested_price > 0`;

  const [slowMovers, turnover, over, under] = await Promise.all([
    // Ladenhueter: am Markt (90 Tage) am wenigsten verkauft, viel eigener Bestand
    prisma.$queryRawUnsafe<LotRow[]>(
      `SELECT ${COLS} FROM user_watchlists w JOIN parts p ON p.id = w.part_id
       WHERE w.user_id = $1 AND COALESCE(w.my_quantity, 0) > 0 AND NOT w.price_locked
       ORDER BY COALESCE(w.market_sold_90d_qty, 0) ASC, w.my_quantity DESC
       LIMIT 25`, userId),
    // Durchsatz: am Markt (90 Tage) am meisten verkauft
    prisma.$queryRawUnsafe<LotRow[]>(
      `SELECT ${COLS} FROM user_watchlists w JOIN parts p ON p.id = w.part_id
       WHERE w.user_id = $1 AND COALESCE(w.my_quantity, 0) > 0 AND COALESCE(w.market_sold_90d_qty, 0) > 0
       ORDER BY w.market_sold_90d_qty DESC
       LIMIT 25`, userId),
    // Preisabweichung zur Empfehlung > +15 %
    prisma.$queryRawUnsafe<Array<LotRow & { net_price: number; diff_pct: number }>>(
      `SELECT ${COLS}, ${netPrice} AS net_price, ${diffPct} AS diff_pct ${marginBase}
         AND ${diffPct} > 15 ORDER BY ${diffPct} DESC LIMIT 30`, userId),
    // ... < -15 %
    prisma.$queryRawUnsafe<Array<LotRow & { net_price: number; diff_pct: number }>>(
      `SELECT ${COLS}, ${netPrice} AS net_price, ${diffPct} AS diff_pct ${marginBase}
         AND ${diffPct} < -15 ORDER BY ${diffPct} ASC LIMIT 30`, userId),
  ]);

  const base = (r: LotRow) => ({
    partNo: r.part_no, colorId: r.color_id, partName: r.part_name,
    colorName: r.color_name, itemType: r.item_type, newOrUsed: r.new_or_used,
  });
  const margin = (r: LotRow & { net_price: number; diff_pct: number }) => ({
    ...base(r), myPrice: r.net_price, marketAvg: r.suggested, diffPct: r.diff_pct,
  });

  return NextResponse.json({
    slowMovers: slowMovers.map(s => ({ ...base(s), myQuantity: s.my_quantity, myPrice: s.my_price, qtySold: s.qty_sold })),
    marginOverpriced: over.map(margin),
    marginUnderpriced: under.map(margin),
    turnoverRanking: turnover.map(t => ({
      ...base(t), myQuantity: t.my_quantity, qtySold: t.qty_sold,
      turnover: t.my_quantity > 0 ? t.qty_sold / t.my_quantity : 0, avgPrice: t.avg_price,
    })),
  });
}
