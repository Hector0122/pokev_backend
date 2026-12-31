import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, TrainerRole } from '../../generated/prisma/client';
import { AchievementsService } from '../achievements/achievements.service';
import { UNKNOWN_TYPE } from '../pokemon/pokemon.service';
import { PrismaService } from '../prisma/prisma.service';
import { UploadsService } from '../uploads/uploads.service';
import { CardPricesService } from './card-prices.service';
import { CreateCardDto } from './dto/create-card.dto';
import { UpdateCardDto } from './dto/update-card.dto';

@Injectable()
export class CardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly achievementsService: AchievementsService,
    private readonly uploadsService: UploadsService,
    private readonly cardPrices: CardPricesService,
  ) {}

  /** Tope para esperar el precio al guardar: si TCGdex tarda, la carta se guarda igual y el precio llega después. */
  private static readonly PRICE_WAIT_MS = 4000;

  /** "Mi colección" (§5) — exclusivamente cartas que realmente poseen. */
  findAll() {
    // En segundo plano: los precios de más de 12 h se actualizan para la próxima vez (no frena esta respuesta).
    void this.cardPrices.refreshStale();
    return this.prisma.card.findMany({
      include: { pokemon: true, favoritedBy: { include: { trainer: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(id: string) {
    const card = await this.prisma.card.findUnique({
      where: { id },
      include: {
        pokemon: true,
        acquiredWith: true,
        favoritedBy: { include: { trainer: true } },
      },
    });
    if (!card) {
      throw new NotFoundException(`No tenemos una carta con id "${id}"`);
    }
    return card;
  }

  async create(dto: CreateCardDto) {
    const pokemon = dto.pokemon;
    if (!pokemon && !dto.name?.trim()) {
      throw new BadRequestException(
        'Una carta necesita un Pokémon o un nombre (Entrenador/Energía).',
      );
    }
    const wasPokemonAlreadyDiscovered = pokemon
      ? await this.prisma.pokemon.findFirst({
          where: { id: pokemon.id, cards: { some: {} } },
        })
      : null;
    const isFirstCardEver = (await this.prisma.card.count()) === 0;
    const favoriteTrainers = dto.favoriteTrainerRoles?.length
      ? await this.prisma.trainer.findMany({
          where: { role: { in: dto.favoriteTrainerRoles } },
        })
      : [];

    const card = await this.prisma.$transaction(async (tx) => {
      if (pokemon) {
        await tx.pokemon.createMany({
          data: {
            id: pokemon.id,
            name: pokemon.name,
            primaryType: pokemon.primaryType,
            secondaryType: pokemon.secondaryType,
            spriteUrl: pokemon.spriteUrl,
          },
          // No pisamos datos existentes del Pokémon con lo que venga en una
          // carta nueva (p.ej. si V0.2 ya enriqueció el registro desde PokeAPI).
          // No es `upsert` con `update: {}`: Prisma lo hace como SELECT + INSERT
          // y da P2002 si `PATCH /pokemon/:id` crea el mismo Pokémon a la vez.
          skipDuplicates: true,
        });
        // Si ya existía solo como eslabón de una cadena, esta carta trae su tipo real.
        await tx.pokemon.updateMany({
          where: { id: pokemon.id, primaryType: UNKNOWN_TYPE },
          data: {
            primaryType: pokemon.primaryType,
            secondaryType: pokemon.secondaryType,
          },
        });
      }

      return tx.card.create({
        data: {
          pokemonId: pokemon?.id,
          name: dto.name,
          category: dto.category,
          tcgdexId: dto.tcgdexId,
          setName: dto.setName,
          cardNumber: dto.cardNumber,
          rarity: dto.rarity,
          cardType: dto.cardType,
          hp: dto.hp,
          attacks: dto.attacks as unknown as Prisma.InputJsonValue | undefined,
          year: dto.year,
          language: dto.language,
          variant: dto.variant,
          imageUrl: dto.imageUrl,
          quantity: dto.quantity ?? 1,
          estimatedValueUsd: dto.estimatedValueUsd,
          acquiredAt: dto.acquiredAt ? new Date(dto.acquiredAt) : undefined,
          acquiredWithId: dto.acquiredWithId,
          memory: dto.memory,
          isFirstCard: isFirstCardEver,
          favoritedBy: favoriteTrainers.length
            ? { create: favoriteTrainers.map((t) => ({ trainerId: t.id })) }
            : undefined,
        },
        include: { pokemon: true, favoritedBy: { include: { trainer: true } } },
      });
    });

    await this.achievementsService.evaluateAfterCardAdded({
      isNewPokemon: !!pokemon && !wasPokemonAlreadyDiscovered,
      pokemonPrimaryType: pokemon?.primaryType,
    });

    const price = await this.cardPrices.refreshCardWithin(
      card,
      CardsService.PRICE_WAIT_MS,
    );
    return price ? { ...card, ...price } : card;
  }

  async update(id: string, dto: UpdateCardDto) {
    const previous = await this.findOne(id);
    // Si cambió qué carta es (expansión, número o id de TCGdex), el precio guardado ya no corresponde.
    const lookupChanged =
      (dto.tcgdexId !== undefined && dto.tcgdexId !== previous.tcgdexId) ||
      (dto.setName !== undefined && dto.setName !== previous.setName) ||
      (dto.cardNumber !== undefined && dto.cardNumber !== previous.cardNumber);
    const updated = await this.prisma.card.update({
      where: { id },
      data: {
        name: dto.name,
        category: dto.category,
        tcgdexId: dto.tcgdexId,
        setName: dto.setName,
        cardNumber: dto.cardNumber,
        rarity: dto.rarity,
        cardType: dto.cardType,
        hp: dto.hp,
        attacks: dto.attacks as unknown as Prisma.InputJsonValue | undefined,
        year: dto.year,
        language: dto.language,
        variant: dto.variant,
        imageUrl: dto.imageUrl,
        quantity: dto.quantity,
        estimatedValueUsd: dto.estimatedValueUsd,
        acquiredAt: dto.acquiredAt ? new Date(dto.acquiredAt) : undefined,
        acquiredWithId: dto.acquiredWithId,
        memory: dto.memory,
        ...(lookupChanged
          ? {
              marketPrice: null,
              marketPriceCurrency: null,
              marketPriceAt: null,
            }
          : {}),
      },
      include: { pokemon: true, favoritedBy: { include: { trainer: true } } },
    });

    // Reemplazó la foto por otra (o la quitó) — la vieja en R2 ya no la usa
    // nadie más, se borra. `dto.imageUrl === undefined` significa "no vino
    // en el body", no "la borró" — ahí no se toca la foto existente.
    if (dto.imageUrl !== undefined && dto.imageUrl !== previous.imageUrl) {
      await this.uploadsService.deleteCardImageIfOwned(previous.imageUrl);
    }

    if (!lookupChanged) return updated;
    const price = await this.cardPrices.refreshCardWithin(
      updated,
      CardsService.PRICE_WAIT_MS,
    );
    return price ? { ...updated, ...price } : updated;
  }

  async remove(id: string) {
    const card = await this.findOne(id);
    await this.prisma.card.delete({ where: { id } });
    await this.uploadsService.deleteCardImageIfOwned(card.imageUrl);
  }

  async setFavorite(id: string, role: TrainerRole, isFavorite: boolean) {
    const card = await this.findOne(id);
    const trainer = await this.prisma.trainer.findUniqueOrThrow({
      where: { role },
    });

    if (isFavorite) {
      await this.prisma.cardFavorite.upsert({
        where: { cardId_trainerId: { cardId: card.id, trainerId: trainer.id } },
        create: { cardId: card.id, trainerId: trainer.id },
        update: {},
      });
      await this.achievementsService.evaluateAfterFavorite({ role });
    } else {
      await this.prisma.cardFavorite.deleteMany({
        where: { cardId: card.id, trainerId: trainer.id },
      });
    }

    return this.findOne(id);
  }

  /**
   * Contadores de la pantalla principal (§4) — nunca un porcentaje sobre el
   * total de cartas Pokémon existentes, solo lo que ya tienen.
   */
  async stats() {
    const [cardsAgg, discoveredPokemonCount, favoriteCardCount] =
      await Promise.all([
        this.prisma.card.aggregate({ _sum: { quantity: true } }),
        this.prisma.pokemon.count({ where: { cards: { some: {} } } }),
        this.prisma.card.count({ where: { favoritedBy: { some: {} } } }),
      ]);

    const totalCards = cardsAgg._sum.quantity ?? 0;
    const nextMilestone =
      this.achievementsService.nextCollectorMilestone(totalCards);

    return {
      totalCards,
      discoveredPokemonCount,
      favoriteCardCount,
      nextMilestone,
    };
  }
}
