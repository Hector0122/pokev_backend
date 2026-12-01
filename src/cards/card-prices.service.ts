import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

const TCGDEX = 'https://api.tcgdex.net/v2/es';
const STALE_MS = 12 * 60 * 60 * 1000; // TCGdex actualiza precios ~1 vez al día
const SETS_TTL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;

export interface MarketPrice {
  amount: number;
  currency: 'USD' | 'EUR';
}

export interface PriceFields {
  marketPrice: number | null;
  marketPriceCurrency: string | null;
  marketPriceAt: Date;
}

interface TcgPricing {
  tcgplayer?: Record<string, unknown>;
  cardmarket?: { trend?: number | null; avg?: number | null };
}

type PriceLookup = {
  id: string;
  tcgdexId: string | null;
  setName: string;
  cardNumber: string;
};

/**
 * Precio de referencia (misma regla que la app, pokev_frontend/src/services/tcgdex.ts):
 * precio de mercado de TCGplayer en USD prefiriendo el acabado normal; si no
 * hay, la tendencia de Cardmarket en EUR. Null si ninguna fuente tiene precio.
 */
export function pickPrice(pricing: TcgPricing | undefined): MarketPrice | null {
  const tcg = pricing?.tcgplayer;
  if (tcg) {
    for (const key of [
      'normal',
      'holofoil',
      'reverse-holofoil',
      ...Object.keys(tcg),
    ]) {
      const entry = tcg[key] as { marketPrice?: number | null } | undefined;
      if (typeof entry === 'object' && entry?.marketPrice) {
        return { amount: entry.marketPrice, currency: 'USD' };
      }
    }
  }
  const eur = pricing?.cardmarket?.trend || pricing?.cardmarket?.avg;
  return eur ? { amount: eur, currency: 'EUR' } : null;
}

/**
 * Ids de TCGdex candidatos (misma regla que la app): las cartas nuevas traen
 * `tcgdexId`; las viejas solo nombre de expansión + número, que se cruza con
 * la lista de sets. TCGdex rellena con ceros en sets nuevos ("sv01-005") y no
 * en otros ("cel25-5"), por eso van las dos formas.
 */
export function tcgdexIdCandidates(
  card: Omit<PriceLookup, 'id'>,
  sets: { id: string; name: string }[],
): string[] {
  if (card.tcgdexId) return [card.tcgdexId];
  const wanted = card.setName.trim().toLowerCase();
  const set = sets.find((s) => s.name.trim().toLowerCase() === wanted);
  const number = card.cardNumber.trim();
  if (!set || !number) return [];
  const padded = /^\d+$/.test(number) ? number.padStart(3, '0') : number;
  return Array.from(new Set([`${set.id}-${number}`, `${set.id}-${padded}`]));
}

/**
 * Guarda en `cards` el precio de mercado de TCGdex, para que la app no tenga
 * que pedir un precio por carta cada vez que se abre.
 */
@Injectable()
export class CardPricesService {
  private readonly logger = new Logger(CardPricesService.name);
  private sets: {
    at: number;
    list: Promise<{ id: string; name: string }[]>;
  } | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Consulta TCGdex y guarda el precio (o "sin precio" si TCGdex no la tiene).
   * Nunca lanza: si TCGdex no responde, la carta queda como estaba y se
   * reintenta en el próximo refresco.
   */
  async refreshCard(card: PriceLookup): Promise<PriceFields | null> {
    try {
      const price = await this.fetchPrice(card);
      const fields: PriceFields = {
        marketPrice: price?.amount ?? null,
        marketPriceCurrency: price?.currency ?? null,
        marketPriceAt: new Date(),
      };
      await this.prisma.card.update({ where: { id: card.id }, data: fields });
      return fields;
    } catch (error) {
      this.logger.warn(`Sin precio para la carta ${card.id}: ${String(error)}`);
      return null;
    }
  }

  /** `refreshCard` con tope: si TCGdex tarda, devuelve null y el precio se guarda igual cuando llegue. */
  async refreshCardWithin(
    card: PriceLookup,
    ms: number,
  ): Promise<PriceFields | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    });
    try {
      return await Promise.race([this.refreshCard(card), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Refresca los precios viejos (>12 h o nunca consultados), de a uno para no
   * saturar TCGdex. Si ya hay un refresco corriendo, devuelve ese. Nunca lanza.
   */
  refreshStale(): Promise<void> {
    this.refreshing ??= this.runRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async runRefresh() {
    try {
      const stale = await this.prisma.card.findMany({
        where: {
          OR: [
            { marketPriceAt: null },
            { marketPriceAt: { lt: new Date(Date.now() - STALE_MS) } },
          ],
        },
        select: { id: true, tcgdexId: true, setName: true, cardNumber: true },
      });
      for (const card of stale) await this.refreshCard(card);
    } catch (error) {
      this.logger.warn(
        `No se pudieron refrescar los precios: ${String(error)}`,
      );
    }
  }

  private async fetchPrice(card: PriceLookup): Promise<MarketPrice | null> {
    const sets = card.tcgdexId ? [] : await this.setsList();
    for (const id of tcgdexIdCandidates(card, sets)) {
      const response = await fetch(
        `${TCGDEX}/cards/${encodeURIComponent(id)}`,
        {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (response.status === 404) continue;
      if (!response.ok)
        throw new Error(`TCGdex respondió ${response.status} para ${id}`);
      const detail = (await response.json()) as { pricing?: TcgPricing };
      return pickPrice(detail.pricing);
    }
    return null;
  }

  /** Lista de expansiones (~150), en memoria un día; si falla, el próximo intento vuelve a pedirla. */
  private setsList() {
    if (!this.sets || Date.now() - this.sets.at > SETS_TTL_MS) {
      const list = fetch(`${TCGDEX}/sets`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).then(async (response) => {
        if (!response.ok)
          throw new Error(`TCGdex respondió ${response.status} al listar sets`);
        return (await response.json()) as { id: string; name: string }[];
      });
      list.catch(() => {
        this.sets = null;
      });
      this.sets = { at: Date.now(), list };
    }
    return this.sets.list;
  }
}
