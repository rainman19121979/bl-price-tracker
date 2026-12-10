import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { redis } from "@/lib/redis";

interface ValueRow {
  lots: number;
  my_value: number;
  formula_value: number;
  sold_median_value: number;
  sold_qty_avg_value: number;
  stock_median_value: number;
  stock_qty_avg_value: number;
}

export const dynamic = "force-dynamic";

// Wert-Kacheln der Inventar-Seite. Liest NUR den Lot-Cache auf user_watchlists
// (suggestedPrice, market*-Felder, gefuellt von lot-pricing.ts) -- keine
// Live-Aggregation ueber price_sales/price_stock mehr. Vorher 90-165 s pro
// Aufruf, mehrere parallel haben den Prisma-Pool (5 Verbindungen) erschoepft.
// Der Formel-Wert ist jetzt derselbe wie in der Liste (vorher eigene
// Live-Rechnung ohne sold6mCount/soldIntl6m* -> falsche Werte).
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = parseInt(session.user.id);

  const cacheKey = `watchlist:value:${userId}`;
  try {
    const cached = await redis.get(cacheKey);
    if (cached) return NextResponse.json(JSON.parse(cached));
  } catch { /* redis down */ }

  const [row] = await prisma.$queryRawUnsafe<ValueRow[]>(
    `SELECT
       COUNT(*)::int AS lots,
       COALESCE(SUM(my_price * my_quantity), 0)::float AS my_value,
       COALESCE(SUM(CASE WHEN price_locked OR COALESCE(suggested_price, 0) <= 0 THEN my_price
                         ELSE suggested_price END * my_quantity), 0)::float AS formula_value,
       COALESCE(SUM(COALESCE(market_sold_median, 0) * my_quantity), 0)::float AS sold_median_value,
       COALESCE(SUM(COALESCE(market_sold_avg, 0) * my_quantity), 0)::float AS sold_qty_avg_value,
       COALESCE(SUM(COALESCE(market_stock_median, 0) * my_quantity), 0)::float AS stock_median_value,
       COALESCE(SUM(COALESCE(market_stock_avg, 0) * my_quantity), 0)::float AS stock_qty_avg_value
     FROM user_watchlists
     WHERE user_id = $1 AND my_price IS NOT NULL AND my_quantity > 0`,
    userId,
  );

  const hasRules = !!(await prisma.user.findUnique({ where: { id: userId }, select: { pricingFormulas: true } }))?.pricingFormulas;
  const r2 = (n: number) => Math.round((n ?? 0) * 100) / 100;
  const responseData = {
    myValue: r2(row.my_value),
    soldMedianValue: r2(row.sold_median_value),
    soldQtyAvgValue: r2(row.sold_qty_avg_value),
    stockMedianValue: r2(row.stock_median_value),
    stockQtyAvgValue: r2(row.stock_qty_avg_value),
    formulaValue: hasRules ? r2(row.formula_value) : null,
  };

  try {
    await redis.set(cacheKey, JSON.stringify(responseData), 'EX', 300);
  } catch { /* redis down */ }

  return NextResponse.json(responseData);
}
