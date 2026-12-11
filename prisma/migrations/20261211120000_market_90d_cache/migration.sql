-- Marktverkaeufe der letzten 90 Tage im Lot-Cache (Dashboard: Ladenhueter, Durchsatz)
ALTER TABLE "user_watchlists" ADD COLUMN "market_sold_90d_qty" INTEGER;
ALTER TABLE "user_watchlists" ADD COLUMN "market_sold_90d_avg" DECIMAL(10,4);
