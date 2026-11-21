-- Cartas de Entrenador/Energía: sin Pokémon, con nombre y categoría propios.
-- Solo agrega columnas y relaja un NOT NULL: no toca datos existentes.
ALTER TABLE "cards" ALTER COLUMN "pokemon_id" DROP NOT NULL;
-- IF NOT EXISTS: se puede correr a mano en el editor SQL de Railway antes del
-- deploy y `prisma migrate deploy` después no truena al repetirla.
ALTER TABLE "cards" ADD COLUMN IF NOT EXISTS "name" TEXT;
ALTER TABLE "cards" ADD COLUMN IF NOT EXISTS "category" TEXT;
ALTER TABLE "cards" ADD COLUMN IF NOT EXISTS "tcgdex_id" TEXT;
