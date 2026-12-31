import { PokemonService } from './pokemon.service';
import type { PrismaService } from '../prisma/prisma.service';

type MockPokemonRow = {
  id: number;
  name: string;
  primaryType: string;
  secondaryType: string | null;
  region: string | null;
  heightCm: number | null;
  weightHg: number | null;
  spriteUrl: string | null;
  description: string | null;
  evolvesFromId: number | null;
};

function buildMockPrisma(initialRows: MockPokemonRow[] = []) {
  const rows = new Map<number, MockPokemonRow>(
    initialRows.map((r) => [r.id, r]),
  );

  const pokemon = {
    findUnique: jest.fn(({ where: { id } }: { where: { id: number } }) =>
      Promise.resolve(rows.get(id) ?? null),
    ),
    findUniqueOrThrow: jest.fn(({ where: { id } }: { where: { id: number } }) =>
      Promise.resolve({ ...rows.get(id)!, evolvesFrom: null, evolvesTo: [] }),
    ),
    // Como `ON CONFLICT DO NOTHING`: si el id ya existe no lo toca.
    createMany: jest.fn(({ data }: { data: MockPokemonRow }) => {
      if (rows.has(data.id)) return Promise.resolve({ count: 0 });
      rows.set(data.id, {
        ...data,
        secondaryType: data.secondaryType ?? null,
        evolvesFromId: data.evolvesFromId ?? null,
      });
      return Promise.resolve({ count: 1 });
    }),
    updateMany: jest.fn(
      ({
        where,
        data,
      }: {
        where: Partial<MockPokemonRow> & { id: number };
        data: Partial<MockPokemonRow>;
      }) => {
        const row = rows.get(where.id);
        const matches =
          row &&
          Object.entries(where).every(
            ([key, value]) => row[key as keyof MockPokemonRow] === value,
          );
        if (matches) rows.set(where.id, { ...row, ...data });
        return Promise.resolve({ count: matches ? 1 : 0 });
      },
    ),
  };

  return { pokemon, rows };
}

describe('PokemonService.enrich', () => {
  it('crea el registro completo cuando el Pokémon todavía no existe', async () => {
    const { pokemon, rows } = buildMockPrisma();
    const service = new PokemonService({ pokemon } as unknown as PrismaService);

    await service.enrich(25, {
      name: 'pikachu',
      primaryType: 'Eléctrico',
      heightCm: 40,
      weightHg: 60,
      spriteUrl: 'https://example.com/25.png',
      description: 'Un Pokémon eléctrico',
    });

    expect(rows.get(25)).toMatchObject({
      name: 'pikachu',
      primaryType: 'Eléctrico',
      heightCm: 40,
      weightHg: 60,
    });
  });

  it('no pisa un campo que ya tiene valor', async () => {
    const { pokemon, rows } = buildMockPrisma([
      {
        id: 25,
        name: 'pikachu',
        primaryType: 'Eléctrico',
        secondaryType: null,
        region: 'Kanto',
        heightCm: null,
        weightHg: null,
        spriteUrl: null,
        description: null,
        evolvesFromId: null,
      },
    ]);
    const service = new PokemonService({ pokemon } as unknown as PrismaService);

    await service.enrich(25, {
      name: 'pikachu',
      primaryType: 'Eléctrico',
      region: 'Johto', // no debería pisar "Kanto"
      heightCm: 40, // sí debería completar, estaba en null
    });

    expect(rows.get(25)).toMatchObject({ region: 'Kanto', heightCm: 40 });
  });

  it('agrega los eslabones de la cadena evolutiva sin pisar los que ya existen', async () => {
    const { pokemon, rows } = buildMockPrisma([
      {
        id: 26,
        name: 'raichu',
        primaryType: 'Eléctrico',
        secondaryType: null,
        region: null,
        heightCm: null,
        weightHg: null,
        spriteUrl: 'https://example.com/26-ya-guardado.png',
        description: null,
        evolvesFromId: 25,
      },
    ]);
    const service = new PokemonService({ pokemon } as unknown as PrismaService);

    await service.enrich(25, {
      name: 'pikachu',
      primaryType: 'Eléctrico',
      evolutionChain: [
        { id: 172, name: 'pichu', spriteUrl: 'https://example.com/172.png' },
        { id: 25, name: 'pikachu', spriteUrl: 'https://example.com/25.png' },
        {
          id: 26,
          name: 'raichu',
          spriteUrl: 'https://example.com/26-nuevo.png',
          evolvesFromId: 25,
        },
      ],
    });

    expect(rows.get(172)).toMatchObject({
      name: 'pichu',
      primaryType: 'desconocido',
    });
    // 26 ya existía — no se pisa con el dato "pobre" de la cadena aplanada.
    expect(rows.get(26)?.spriteUrl).toBe(
      'https://example.com/26-ya-guardado.png',
    );
  });

  it('guarda sin enlace si la pre-evolución no existe, y lo completa cuando ya existe', async () => {
    const { pokemon, rows } = buildMockPrisma();
    const service = new PokemonService({ pokemon } as unknown as PrismaService);
    const raichu = {
      name: 'raichu',
      primaryType: 'Eléctrico',
      evolvesFromId: 25,
    };

    await service.enrich(26, raichu);
    expect(rows.get(26)?.evolvesFromId).toBeNull();

    await service.enrich(26, {
      ...raichu,
      evolutionChain: [{ id: 25, name: 'pikachu' }],
    });
    expect(rows.get(26)?.evolvesFromId).toBe(25);
  });

  it('cambia el tipo "desconocido" por el real, y después ya no lo toca', async () => {
    const { pokemon, rows } = buildMockPrisma();
    const service = new PokemonService({ pokemon } as unknown as PrismaService);
    await service.enrich(5, {
      name: 'charmeleon',
      primaryType: 'Fuego',
      evolutionChain: [{ id: 6, name: 'charizard', evolvesFromId: 5 }],
    });
    expect(rows.get(6)?.primaryType).toBe('desconocido');

    const charizard = { name: 'charizard', secondaryType: 'Volador' };
    await service.enrich(6, { ...charizard, primaryType: 'Fuego' });
    await service.enrich(6, { ...charizard, primaryType: 'Agua' });

    expect(rows.get(6)).toMatchObject({
      primaryType: 'Fuego',
      secondaryType: 'Volador',
    });
  });

  it('enlaza toda la cadena aunque un eslabón venga antes que su pre-evolución, sin pisar enlaces', async () => {
    const { pokemon, rows } = buildMockPrisma();
    const service = new PokemonService({ pokemon } as unknown as PrismaService);
    const enrichPikachu = (raichuFrom: number) =>
      service.enrich(25, {
        name: 'pikachu',
        primaryType: 'Eléctrico',
        evolvesFromId: 172,
        evolutionChain: [
          { id: 26, name: 'raichu', evolvesFromId: raichuFrom },
          { id: 25, name: 'pikachu', evolvesFromId: 172 },
          { id: 172, name: 'pichu', evolvesFromId: 999 }, // no existe: se ignora
        ],
      });

    await enrichPikachu(25);
    expect(rows.get(26)?.evolvesFromId).toBe(25);
    expect(rows.get(25)?.evolvesFromId).toBe(172);
    expect(rows.get(172)?.evolvesFromId).toBeNull();

    await enrichPikachu(172); // un dato distinto no cambia el enlace guardado
    expect(rows.get(26)?.evolvesFromId).toBe(25);
  });
});
