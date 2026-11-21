import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';
import { TrainerRole } from '../../../generated/prisma/client';
import { AttackDto } from './attack.dto';
import { PokemonRefDto } from './pokemon-ref.dto';

export class CreateCardDto {
  // Opcional: las cartas de Entrenador/Energía no tienen Pokémon — en ese
  // caso `name` es obligatorio (lo valida CardsService.create).
  @IsOptional()
  @ValidateNested()
  @Type(() => PokemonRefDto)
  pokemon?: PokemonRefDto;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  category?: string;

  @IsOptional()
  @IsString()
  tcgdexId?: string;

  @IsString()
  setName: string;

  @IsString()
  cardNumber: string;

  @IsOptional()
  @IsString()
  rarity?: string;

  @IsOptional()
  @IsString()
  cardType?: string;

  @IsOptional()
  @IsInt()
  hp?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => AttackDto)
  attacks?: AttackDto[];

  @IsOptional()
  @IsInt()
  year?: number;

  @IsOptional()
  @IsString()
  language?: string;

  @IsOptional()
  @IsString()
  variant?: string;

  // URL http(s) normal (TCGdex, PokeAPI) o `data:image/...;base64,...` — la
  // foto que saca la cámara al escanear (ver AddCardFab) se guarda tal cual,
  // sin subirla a ningún lado.
  @IsOptional()
  @Matches(/^(https?:\/\/|data:image\/)/, {
    message: 'imageUrl debe ser una URL http(s) o una imagen data:image',
  })
  imageUrl?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  quantity?: number = 1;

  @IsOptional()
  @IsNumber()
  @Min(0)
  estimatedValueUsd?: number;

  @IsOptional()
  @IsDateString()
  acquiredAt?: string;

  @IsOptional()
  @IsUUID()
  acquiredWithId?: string;

  @IsOptional()
  @IsString()
  memory?: string;

  /** Roles cuyo entrenador marcó esta carta como favorita al agregarla. */
  @IsOptional()
  @IsArray()
  @IsIn(['DAD', 'KID'], { each: true })
  favoriteTrainerRoles?: TrainerRole[];
}
