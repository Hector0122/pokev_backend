/**
 * Integración: PATCH /pokemon/:id (enriquecer) contra una Postgres de prueba
 * real (nunca producción). Misma BD que card-prices.e2e-spec.ts — ver ahí cómo
 * levantarla.
 *
 * Bug que cubre: enriquecer un Pokémon cuya pre-evolución todavía no estaba en
 * la BD (p. ej. Raichu sin Pikachu) daba 500 por la FK evolves_from_id.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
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

describe('Enriquecer Pokémon (integración)', () => {
  let app: INestApplication;
  let base: string;
  let prisma: PrismaServiceType;

  const enrich = async (id: number, body: Record<string, unknown>) => {
    const response = await fetch(`${base}/pokemon/${id}`, {
      method: 'PATCH',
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
      },
    };
  };

  const cleanup = () =>
    // Hijos antes que padres por la FK.
    prisma.pokemon
      .deleteMany({ where: { id: FINAL } })
      .then(() => prisma.pokemon.deleteMany({ where: { id: MIDDLE } }))
      .then(() => prisma.pokemon.deleteMany({ where: { id: BASE } }));

  beforeAll(async () => {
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
});
