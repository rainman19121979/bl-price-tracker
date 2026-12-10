-- Mengengewichtete Marktdurchschnitte im Lot-Cache (fuer die Wert-Kacheln)
ALTER TABLE "user_watchlists" ADD COLUMN "market_stock_avg" DECIMAL(10,4);
ALTER TABLE "user_watchlists" ADD COLUMN "market_sold_avg" DECIMAL(10,4);
