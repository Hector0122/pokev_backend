-- Precio de mercado de TCGdex guardado por el backend (ver CardPricesService).
ALTER TABLE "cards" ADD COLUMN     "market_price" DOUBLE PRECISION,
ADD COLUMN     "market_price_at" TIMESTAMPTZ(6),
ADD COLUMN     "market_price_currency" TEXT;
