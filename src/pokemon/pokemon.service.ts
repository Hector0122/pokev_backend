import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EnrichPokemonDto } from './dto/enrich-pokemon.dto';

/**
 * "Nuestros Pokémon" (§10) — NUNCA la Pokédex nacional completa. Solo
 * Pokémon que tienen al menos una carta en `cards` cuentan como
 * "descubiertos". Este servicio filtra por eso en todo momento; no expone
 * un listado de "todos los Pokémon existentes".
 */
@Injectable()
export class PokemonService {
  constructor(private readonly prisma: PrismaService) {}

  /** Pokémon descubiertos, agrupables por tipo en el cliente (§10). */
  async findDiscovered() {
    return this.prisma.pokemon.findMany({
      where: { cards: { some: {} } },
      orderBy: { id: 'asc' },
    });
  }

  async findOneIfDiscovered(id: number) {
    const pokemon = await this.prisma.pokemon.findFirst({
      where: { id, cards: { some: {} } },
      include: {
        evolvesFrom: true,
        evolvesTo: true,
      },
    });
    if (!pokemon) {
      throw new NotFoundException(
        `Todavía no hemos descubierto al Pokémon #${id}`,
      );
    }
    return pokemon;
  }

  countDiscovered() {
    return this.prisma.pokemon.count({ where: { cards: { some: {} } } });
  }

  /**
   * Completa el registro de un Pokémon con datos "ricos" de PokeAPI (altura,
   * peso, región, descripción, evoluciones) — ver design.md "Decisions" del
   * change add-v01-first-album. Nunca pisa un dato ya guardado, solo llena
   * columnas que todavía están en null, así una carta agregada offline-ish
   * (con lo mínimo de `PokemonRefDto`) se enriquece después sin perder nada.
   *
   * La app llama a esto sin esperar mientras guarda la carta, así que el mismo
   * Pokémon puede crearse a la vez desde `POST /cards`: por eso se inserta con
   * `createMany` + `skipDuplicates` (`ON CONFLICT DO NOTHING`). Un `upsert` con
   * `update: {}` no sirve: Prisma lo hace como SELECT + INSERT y da P2002.
   *
   * También agrega los demás eslabones de la cadena evolutiva con
   * lo mínimo (id/nombre/sprite/evolvesFromId) aunque todavía no tengan
   * carta propia — así `evolvesFrom`/`evolvesTo` resuelven la cadena
   * completa sin necesitar que cada etapa esté "descubierta".
   */
  async enrich(id: number, dto: EnrichPokemonDto) {
    // Primero los demás eslabones: `evolves_from_id` es FK, así que la
    // pre-evolución tiene que existir antes de apuntarle (si no, 500 al
    // enriquecer p. ej. Raichu sin Pikachu en la BD).
    for (const step of dto.evolutionChain ?? []) {
      if (step.id === id) continue; // se maneja abajo con datos completos
      await this.prisma.pokemon.createMany({
        data: {
          id: step.id,
          name: step.name,
          primaryType: 'desconocido', // se completa cuando esa etapa se consulte directamente
          spriteUrl: step.spriteUrl,
          evolvesFromId: await this.idIfExists(step.evolvesFromId),
        },
        skipDuplicates: true, // no pisar un registro que ya existe
      });
    }

    const details = {
      secondaryType: dto.secondaryType,
      region: dto.region,
      heightCm: dto.heightCm,
      weightHg: dto.weightHg,
      spriteUrl: dto.spriteUrl,
      description: dto.description,
      evolvesFromId: await this.idIfExists(dto.evolvesFromId),
    };
    const { count: created } = await this.prisma.pokemon.createMany({
      data: { id, name: dto.name, primaryType: dto.primaryType, ...details },
      skipDuplicates: true,
    });

    if (!created) {
      // Columna por columna y con el null en el `where`: lo decide la BD al
      // escribir, así otra petición a la vez no pisa lo que ya se guardó.
      for (const [column, value] of Object.entries(details)) {
        if (value == null) continue;
        await this.prisma.pokemon.updateMany({
          where: { id, [column]: null },
          data: { [column]: value },
        });
      }
    }

    return this.prisma.pokemon.findUniqueOrThrow({
      where: { id },
      include: { evolvesFrom: true, evolvesTo: true },
    });
  }

  /** El id solo si ese Pokémon ya está en la BD: una FK a uno que falta tumba todo el enrich. */
  private async idIfExists(id?: number): Promise<number | undefined> {
    if (id == null) return undefined;
    const found = await this.prisma.pokemon.findUnique({
      where: { id },
      select: { id: true },
    });
    return found ? id : undefined;
  }
}
