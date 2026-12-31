/**
 * Integración: PATCH /pokemon/:id (enriquecer) contra una Postgres de prueba
 * real (nunca producción). Misma BD que card-prices.e2e-spec.ts — ver ahí cómo
 * levantarla.
 *
 * Bug que cubre: enriquecer un Pokémon cuya pre-evolución todavía no estaba en
 * la BD (p. ej. Raichu sin Pikachu) daba 500 por la FK evolves_from_id.
 *
 * También crear el mismo Pokémon a la vez con POST /cards (la app hace las dos
 * peticiones sin esperar): daba 500 por P2002 y la carta no se guardaba.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { PrismaService as PrismaServiceType } from '../src/prisma/prisma.service';

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  'postgresql://postgres:test@127.0.0.1:54329/pokev_test';
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(TEST_DB)) {
  throw new Error(
    'Estas pruebas borran Pokémon: solo corren contra una BD local de prueba.',
  );
}
process.env.DATABASE_URL = TEST_DB;
process.env.APP_API_KEY = 'test-key-0123456789';
process.env.NODE_ENV = 'test';

// Ids altos para no chocar con los del seed.
const BASE = 9001;
const MIDDLE = 9002;
const FINAL = 9003;
const IDS = [BASE, MIDDLE, FINAL];
// Una carrera no falla siempre: se repite para que el fallo salga seguro.
const ROUNDS = 25;

describe('Enriquecer Pokémon (integración)', () => {
  let app: INestApplication;
  let base: string;
  let prisma: PrismaServiceType;

  const realFetch: typeof fetch = globalThis.fetch;

  const send = async (method: string, path: string, body: unknown) => {
    const response = await realFetch(`${base}${path}`, {
      method,
      headers: {
        'x-app-key': process.env.APP_API_KEY!,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: (await response.json()) as {
        evolvesFrom?: { id: number } | null;
        region?: string | null;
      },
    };
  };
  const enrich = (id: number, body: Record<string, unknown>) =>
    send('PATCH', `/pokemon/${id}`, body);
  const addCard = (
    id: number,
    name: string,
    type: { primaryType: string; secondaryType?: string } = {
      primaryType: 'Eléctrico',
    },
  ) =>
    send('POST', '/cards', {
      pokemon: { id, name, ...type },
      setName: 'Prueba',
      cardNumber: '1',
      tcgdexId: 'prueba-1',
    });

  const cleanup = () =>
    // Cartas primero, e hijos antes que padres, por las FK.
    prisma.card
      .deleteMany({ where: { pokemonId: { in: IDS } } })
      .then(() => prisma.pokemon.deleteMany({ where: { id: FINAL } }))
      .then(() => prisma.pokemon.deleteMany({ where: { id: MIDDLE } }))
      .then(() => prisma.pokemon.deleteMany({ where: { id: BASE } }));

  beforeAll(async () => {
    // Sin salir a internet: TCGdex no tiene precio para estas cartas.
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(new Response('{}', { status: 404 })),
      );
    // Las repeticiones pasan de las 120 peticiones por minuto permitidas.
    jest.spyOn(ThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);

    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AppModule } =
      require('../src/app.module') as typeof import('../src/app.module');
    const { PrismaService } =
      require('../src/prisma/prisma.service') as typeof import('../src/prisma/prisma.service');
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
  });

  beforeEach(cleanup);

  afterAll(async () => {
    await cleanup();
    await app.close();
    jest.restoreAllMocks();
  });

  it('crea la pre-evolución que falta y deja la cadena enlazada', async () => {
    const res = await enrich(MIDDLE, {
      name: 'medio',
      primaryType: 'Eléctrico',
      description: 'etapa 1',
      evolvesFromId: BASE,
      evolutionChain: [
        { id: BASE, name: 'base' },
        { id: MIDDLE, name: 'medio' },
        { id: FINAL, name: 'final' },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.evolvesFrom).toMatchObject({ id: BASE });
    const rows = await prisma.pokemon.findMany({
      where: { id: { in: IDS } },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((p) => p.id)).toEqual(IDS);
    const middle = rows.find((p) => p.id === MIDDLE)!;
    expect(middle.evolvesFromId).toBe(BASE);
    expect(middle.description).toBe('etapa 1');
  });

  it('si la pre-evolución no viene en la cadena, guarda el Pokémon sin el enlace en vez de dar 500', async () => {
    const res = await enrich(MIDDLE, {
      name: 'medio',
      primaryType: 'Eléctrico',
      evolvesFromId: BASE,
    });

    expect(res.status).toBe(200);
    const row = await prisma.pokemon.findUniqueOrThrow({
      where: { id: MIDDLE },
    });
    expect(row.evolvesFromId).toBeNull();

    // Al volver a enriquecer con la cadena completa, el enlace se completa.
    await enrich(MIDDLE, {
      name: 'medio',
      primaryType: 'Eléctrico',
      evolvesFromId: BASE,
      evolutionChain: [{ id: BASE, name: 'base' }],
    });
    const again = await prisma.pokemon.findUniqueOrThrow({
      where: { id: MIDDLE },
    });
    expect(again.evolvesFromId).toBe(BASE);
  });

  it('enriquecer y guardar cartas del mismo Pokémon a la vez: nada falla y se guarda todo', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      await cleanup();
      const evolutionChain = [
        { id: BASE, name: 'base' },
        { id: MIDDLE, name: 'medio', evolvesFromId: BASE },
        { id: FINAL, name: 'final', evolvesFromId: MIDDLE },
      ];
      const responses = await Promise.all([
        enrich(MIDDLE, {
          name: 'medio',
          primaryType: 'Eléctrico',
          region: 'Kanto',
          description: 'etapa 1',
          evolvesFromId: BASE,
          evolutionChain,
        }),
        addCard(MIDDLE, 'medio'),
        addCard(MIDDLE, 'medio'),
        enrich(FINAL, {
          name: 'final',
          primaryType: 'Eléctrico',
          evolvesFromId: MIDDLE,
          evolutionChain,
        }),
      ]);
      statuses.push(...responses.map((r) => r.status));
      if (responses.some((r) => r.status >= 400)) continue;

      const middle = await prisma.pokemon.findUniqueOrThrow({
        where: { id: MIDDLE },
        include: { cards: true },
      });
      expect(middle).toMatchObject({
        name: 'medio',
        // El otro PATCH pudo crearlo primero como "desconocido".
        primaryType: 'Eléctrico',
        region: 'Kanto',
        description: 'etapa 1',
        evolvesFromId: BASE,
      });
      expect(middle.cards).toHaveLength(2);
      const final = await prisma.pokemon.findUniqueOrThrow({
        where: { id: FINAL },
      });
      expect(final.evolvesFromId).toBe(MIDDLE);
    }
    expect(statuses.filter((status) => status >= 400)).toEqual([]);
  }, 60_000);

  it('dos enriquecimientos a la vez con datos distintos: el primero que se guarda no se pisa', async () => {
    let overwritten = 0;
    for (let i = 0; i < ROUNDS; i++) {
      await cleanup();
      await prisma.pokemon.create({
        data: { id: MIDDLE, name: 'medio', primaryType: 'Eléctrico' },
      });
      const responses = await Promise.all(
        ['Kanto', 'Johto', 'Hoenn'].map((region) =>
          enrich(MIDDLE, { name: 'medio', primaryType: 'Eléctrico', region }),
        ),
      );
      const { region } = await prisma.pokemon.findUniqueOrThrow({
        where: { id: MIDDLE },
      });
      // Cada respuesta se lee de la BD después de guardar: si alguna vio otra
      // región, es que ese dato ya guardado se pisó.
      if (responses.some((r) => r.body.region !== region)) overwritten++;
    }
    expect(overwritten).toBe(0);
  }, 60_000);

  const chain = [
    { id: BASE, name: 'base' },
    { id: MIDDLE, name: 'medio', evolvesFromId: BASE },
    { id: FINAL, name: 'final', evolvesFromId: MIDDLE },
  ];
  const enrichMiddle = (evolutionChain: unknown[]) =>
    enrich(MIDDLE, {
      name: 'medio',
      primaryType: 'Eléctrico',
      evolvesFromId: BASE,
      evolutionChain,
    });
  const find = (id: number) =>
    prisma.pokemon.findUniqueOrThrow({ where: { id } });

  it('un eslabón "desconocido" toma el tipo real al guardar su carta o al enriquecerlo, y ya no cambia', async () => {
    await enrichMiddle(chain);
    expect((await find(BASE)).primaryType).toBe('desconocido');
    expect((await find(FINAL)).primaryType).toBe('desconocido');

    // Por su carta (sin tipo todavía, como cuando la app está sin PokeAPI; luego con él).
    await addCard(FINAL, 'final', { primaryType: 'desconocido' });
    expect((await find(FINAL)).primaryType).toBe('desconocido');
    const saved = await addCard(FINAL, 'final', {
      primaryType: 'Fuego',
      secondaryType: 'Volador',
    });
    expect(saved.status).toBe(201);
    // Por su propio enrich.
    await enrich(BASE, { name: 'base', primaryType: 'Agua' });
    // Otro tipo después no pisa el real, por ninguno de los dos caminos.
    for (const id of [BASE, FINAL]) {
      await addCard(id, 'x', { primaryType: 'Roca', secondaryType: 'Hada' });
      await enrich(id, { name: 'x', primaryType: 'Hielo' });
    }

    expect(await find(FINAL)).toMatchObject({
      primaryType: 'Fuego',
      secondaryType: 'Volador',
    });
    expect(await find(BASE)).toMatchObject({
      primaryType: 'Agua',
      secondaryType: null,
    });
  });

  it('al enriquecer una etapa enlaza también la siguiente, incluso si ya estaba guardada sin enlace', async () => {
    await enrichMiddle(chain);
    expect((await find(FINAL)).evolvesFromId).toBe(MIDDLE);

    // Como quedaron las filas guardadas antes de este arreglo.
    await prisma.pokemon.update({
      where: { id: FINAL },
      data: { evolvesFromId: null },
    });
    await enrichMiddle(chain);
    expect((await find(FINAL)).evolvesFromId).toBe(MIDDLE);

    // Un enlace guardado no se pisa y una pre-evolución inexistente no truena.
    const res = await enrichMiddle([
      { id: BASE, name: 'base', evolvesFromId: 9999 },
      { id: FINAL, name: 'final', evolvesFromId: BASE },
    ]);
    expect(res.status).toBe(200);
    expect((await find(FINAL)).evolvesFromId).toBe(MIDDLE);
    expect((await find(BASE)).evolvesFromId).toBeNull();
  });
});
