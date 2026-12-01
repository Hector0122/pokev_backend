/**
 * Integración: precios de mercado guardados en `cards`, contra una Postgres de
 * prueba real (nunca producción). TCGdex se simula; todo lo demás es la API
 * de verdad: HTTP → validación → CardsService → Prisma → BD.
 *
 * Levantar la BD de prueba:
 *   docker run -d --rm --name pokev-test-db -e POSTGRES_PASSWORD=test -e POSTGRES_DB=pokev_test \
 *     -p 127.0.0.1:54329:5432 postgres:16-alpine
 *   DATABASE_URL=postgresql://postgres:test@127.0.0.1:54329/pokev_test npx prisma migrate deploy
 *   DATABASE_URL=postgresql://postgres:test@127.0.0.1:54329/pokev_test npx tsx prisma/seed.ts
 *   npm run test:e2e -- card-prices
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { PrismaService as PrismaServiceType } from '../src/prisma/prisma.service';
import type { CardPricesService as CardPricesServiceType } from '../src/cards/card-prices.service';

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  'postgresql://postgres:test@127.0.0.1:54329/pokev_test';
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(TEST_DB)) {
  throw new Error(
    'Estas pruebas borran cartas: solo corren contra una BD local de prueba.',
  );
}
process.env.DATABASE_URL = TEST_DB;
process.env.APP_API_KEY = 'test-key-0123456789';
process.env.NODE_ENV = 'test';

const KEY = { 'x-app-key': process.env.APP_API_KEY };

interface CardBody {
  id: string;
  marketPrice: number | null;
  marketPriceCurrency: string | null;
}
const PIKACHU = { id: 25, name: 'pikachu', primaryType: 'Eléctrico' };

/** TCGdex simulado: precios por id de carta, y un interruptor para "caído". */
const tcgdex = {
  down: false,
  prices: new Map<string, number>(),
  calls: [] as string[],
};

function fakeTcgdex(url: string): Response {
  tcgdex.calls.push(url);
  if (tcgdex.down) return new Response('caído', { status: 503 });
  if (url.endsWith('/sets')) {
    return Response.json([{ id: 'sv01', name: 'Escarlata y Púrpura' }]);
  }
  const id = decodeURIComponent(url.split('/cards/')[1] ?? '');
  const price = tcgdex.prices.get(id);
  if (price === undefined) return new Response('{}', { status: 404 });
  return Response.json({
    id,
    pricing: { tcgplayer: { unit: 'USD', normal: { marketPrice: price } } },
  });
}

describe('Precios de mercado guardados (integración)', () => {
  let app: INestApplication;
  let base: string;
  let prisma: PrismaServiceType;
  let prices: CardPricesServiceType;
  const realFetch: typeof fetch = globalThis.fetch; // el original, antes de simular TCGdex

  async function api<T = CardBody>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T }> {
    const response = await realFetch(`${base}${path}`, {
      method,
      headers: { ...KEY, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text ? JSON.parse(text) : null) as T,
    };
  }

  const createCard = (extra: Record<string, unknown>) =>
    api('POST', '/cards', {
      pokemon: PIKACHU,
      setName: 'Escarlata y Púrpura',
      cardNumber: '5',
      ...extra,
    });

  /** Entre pruebas: que no quede un refresco en segundo plano a medias. */
  const settle = () => prices.refreshStale();

  /** Espera a que la BD cumpla `check` sin disparar nada (el refresco lo tiene que arrancar GET /cards). */
  async function waitForDb(check: () => Promise<boolean>) {
    for (let i = 0; i < 60; i++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('La BD no cambió: GET /cards no refrescó el precio');
  }
  const priceOf = async (id: string) =>
    (await prisma.card.findUniqueOrThrow({ where: { id } })).marketPrice;

  beforeAll(async () => {
    jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith('https://api.tcgdex.net/')) {
        return Promise.resolve(fakeTcgdex(url));
      }
      return realFetch(input, init);
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    // Después de fijar DATABASE_URL: AppModule lee el entorno al importarse.
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AppModule } =
      require('../src/app.module') as typeof import('../src/app.module');
    const { PrismaService } =
      require('../src/prisma/prisma.service') as typeof import('../src/prisma/prisma.service');
    const { CardPricesService } =
      require('../src/cards/card-prices.service') as typeof import('../src/cards/card-prices.service');
    /* eslint-enable @typescript-eslint/no-require-imports */
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    prisma = app.get(PrismaService);
    prices = app.get(CardPricesService);
  });

  beforeEach(async () => {
    await settle();
    await prisma.cardFavorite.deleteMany();
    await prisma.card.deleteMany();
    tcgdex.down = false;
    tcgdex.prices.clear();
    tcgdex.calls = [];
  });

  afterAll(async () => {
    await settle();
    await prisma.card.deleteMany();
    await app.close();
    jest.restoreAllMocks();
  });

  it('al agregar una carta guarda su precio y lo devuelve', async () => {
    tcgdex.prices.set('sv01-5', 3.1);
    const created = await createCard({ tcgdexId: 'sv01-5' });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      marketPrice: 3.1,
      marketPriceCurrency: 'USD',
    });
    const row = await prisma.card.findUniqueOrThrow({
      where: { id: created.body.id },
    });
    expect(row.marketPrice).toBe(3.1);
    expect(row.marketPriceAt).toBeInstanceOf(Date);
  });

  it('carta vieja sin tcgdexId: encuentra el precio por expansión + número con ceros', async () => {
    tcgdex.prices.set('sv01-005', 7.25);
    const created = await createCard({});
    expect(created.body.marketPrice).toBe(7.25);
  });

  it('si TCGdex está caído la carta se guarda igual, y el precio llega al pedir la colección', async () => {
    tcgdex.down = true;
    const created = await createCard({ tcgdexId: 'sv01-5' });
    expect(created.status).toBe(201);
    expect(created.body.marketPrice).toBeNull();
    expect(
      (await prisma.card.findUniqueOrThrow({ where: { id: created.body.id } }))
        .marketPriceAt,
    ).toBeNull(); // no se marcó como consultada: se reintenta

    tcgdex.down = false;
    tcgdex.prices.set('sv01-5', 2);
    await api('GET', '/cards');
    await waitForDb(async () => (await priceOf(created.body.id)) === 2);

    const list = await api<CardBody[]>('GET', '/cards');
    expect(list.body[0]).toMatchObject({
      marketPrice: 2,
      marketPriceCurrency: 'USD',
    });
  });

  it('GET /cards refresca solo los precios de más de 12 h', async () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
    const viejo = await createCard({ tcgdexId: 'sv01-1' });
    const nuevo = await createCard({ tcgdexId: 'sv01-2' });
    await prisma.card.update({
      where: { id: viejo.body.id },
      data: {
        marketPrice: 1,
        marketPriceCurrency: 'USD',
        marketPriceAt: hoursAgo(13),
      },
    });
    await prisma.card.update({
      where: { id: nuevo.body.id },
      data: {
        marketPrice: 1,
        marketPriceCurrency: 'USD',
        marketPriceAt: hoursAgo(1),
      },
    });
    tcgdex.prices.set('sv01-1', 9);
    tcgdex.prices.set('sv01-2', 9);
    tcgdex.calls = [];

    await api('GET', '/cards');
    await waitForDb(async () => (await priceOf(viejo.body.id)) === 9);
    await settle(); // que termine la pasada completa antes de mirar la carta nueva

    const rows = await prisma.card.findMany({ orderBy: { cardNumber: 'asc' } });
    const byId = new Map(rows.map((r) => [r.id, r.marketPrice]));
    expect(byId.get(viejo.body.id)).toBe(9);
    expect(byId.get(nuevo.body.id)).toBe(1);
    expect(tcgdex.calls.some((u) => u.endsWith('/cards/sv01-2'))).toBe(false);
  });

  it('corregir qué carta es actualiza el precio; editar otra cosa no consulta TCGdex', async () => {
    tcgdex.prices.set('sv01-5', 3);
    tcgdex.prices.set('sv01-6', 40);
    const created = await createCard({ tcgdexId: 'sv01-5' });
    tcgdex.calls = [];

    const memoria = await api('PATCH', `/cards/${created.body.id}`, {
      memory: 'La primera que abrió',
    });
    expect(memoria.body.marketPrice).toBe(3);
    expect(tcgdex.calls).toEqual([]);

    const corregida = await api('PATCH', `/cards/${created.body.id}`, {
      tcgdexId: 'sv01-6',
      cardNumber: '6',
    });
    expect(corregida.body).toMatchObject({ marketPrice: 40 });
    const row = await prisma.card.findUniqueOrThrow({
      where: { id: created.body.id },
    });
    expect(row.marketPrice).toBe(40);
  });
});
