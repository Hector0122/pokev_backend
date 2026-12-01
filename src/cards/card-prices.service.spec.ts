import {
  CardPricesService,
  pickPrice,
  tcgdexIdCandidates,
} from './card-prices.service';
import type { PrismaService } from '../prisma/prisma.service';

const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );

describe('pickPrice', () => {
  it('prefiere el precio normal de TCGplayer en USD', () => {
    expect(
      pickPrice({
        tcgplayer: {
          unit: 'USD',
          normal: { marketPrice: 0.26 },
          'reverse-holofoil': { marketPrice: 0.4 },
        },
        cardmarket: { trend: 0.14 },
      }),
    ).toEqual({ amount: 0.26, currency: 'USD' });
  });

  it('usa el holo si no hay normal, y Cardmarket (EUR) si no hay TCGplayer', () => {
    expect(
      pickPrice({ tcgplayer: { holofoil: { marketPrice: 12.5 } } }),
    ).toEqual({ amount: 12.5, currency: 'USD' });
    expect(pickPrice({ cardmarket: { trend: 0, avg: 0.8 } })).toEqual({
      amount: 0.8,
      currency: 'EUR',
    });
    expect(pickPrice(undefined)).toBeNull();
  });
});

describe('tcgdexIdCandidates', () => {
  const sets = [{ id: 'sv01', name: 'Escarlata y Púrpura' }];

  it('usa el tcgdexId si lo tiene', () => {
    expect(
      tcgdexIdCandidates(
        { tcgdexId: 'cel25-5', setName: '', cardNumber: '' },
        sets,
      ),
    ).toEqual(['cel25-5']);
  });

  it('cruza expansión + número, con y sin ceros', () => {
    expect(
      tcgdexIdCandidates(
        {
          tcgdexId: null,
          setName: ' escarlata y púrpura ',
          cardNumber: '5',
        },
        sets,
      ),
    ).toEqual(['sv01-5', 'sv01-005']);
    expect(
      tcgdexIdCandidates(
        { tcgdexId: null, setName: 'Otra', cardNumber: '5' },
        sets,
      ),
    ).toEqual([]);
  });
});

describe('CardPricesService', () => {
  const card = {
    id: 'c1',
    tcgdexId: 'sv01-5',
    setName: 'Escarlata y Púrpura',
    cardNumber: '5',
  };
  let update: jest.Mock;
  let findMany: jest.Mock;
  let fetchMock: jest.SpyInstance;
  let service: CardPricesService;

  beforeEach(() => {
    update = jest.fn().mockResolvedValue({});
    findMany = jest.fn().mockResolvedValue([card]);
    service = new CardPricesService({
      card: { update, findMany },
    } as unknown as PrismaService);
    fetchMock = jest.spyOn(globalThis, 'fetch');
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('guarda el precio encontrado', async () => {
    fetchMock.mockReturnValue(
      json({ pricing: { tcgplayer: { normal: { marketPrice: 3.1 } } } }),
    );
    const fields = await service.refreshCard(card);
    expect(fields).toMatchObject({
      marketPrice: 3.1,
      marketPriceCurrency: 'USD',
    });
    expect(update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: fields });
  });

  it('si TCGdex no la tiene, guarda "sin precio" (para no preguntar en cada apertura)', async () => {
    fetchMock.mockReturnValue(json({}, 404));
    const fields = await service.refreshCard(card);
    expect(fields).toMatchObject({
      marketPrice: null,
      marketPriceCurrency: null,
    });
    expect(fields?.marketPriceAt).toBeInstanceOf(Date);
  });

  it('si TCGdex falla no toca la carta (se reintenta después) y no lanza', async () => {
    fetchMock.mockReturnValue(json({}, 503));
    await expect(service.refreshCard(card)).resolves.toBeNull();
    fetchMock.mockRejectedValue(new Error('sin red'));
    await expect(service.refreshCard(card)).resolves.toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('carta vieja sin tcgdexId: busca la expansión una sola vez y prueba con ceros', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/sets'))
        return json([{ id: 'sv01', name: 'Escarlata y Púrpura' }]);
      if (url.endsWith('/cards/sv01-005'))
        return json({ pricing: { cardmarket: { trend: 1.2 } } });
      return json({}, 404);
    });
    const old = { ...card, tcgdexId: null };
    await service.refreshCard(old);
    await service.refreshCard({ ...old, id: 'c2' });
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.filter((u) => u.endsWith('/sets'))).toHaveLength(1);
    const [[lastCall]] = update.mock.calls.slice(-1) as [[{ data: object }]];
    expect(lastCall.data).toMatchObject({
      marketPrice: 1.2,
      marketPriceCurrency: 'EUR',
    });
  });

  it('refreshStale no arranca dos refrescos a la vez', async () => {
    fetchMock.mockReturnValue(json({}));
    const a = service.refreshStale();
    const b = service.refreshStale();
    expect(a).toBe(b);
    await a;
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('refreshCardWithin no espera más del tope', async () => {
    fetchMock.mockReturnValue(new Promise(() => {})); // TCGdex colgado
    const started = Date.now();
    await expect(service.refreshCardWithin(card, 50)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
