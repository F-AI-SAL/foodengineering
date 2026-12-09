import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested
} from "class-validator";

export class QuoteItemDto {
  @IsUUID()
  menuItemId!: string;

  @IsInt()
  @Min(1)
  @Max(50)
  quantity!: number;
}

export class FulfilmentDto {
  @IsIn(["delivery", "pickup"])
  type!: "delivery" | "pickup";

  @ValidateIf((o: FulfilmentDto) => o.type === "delivery")
  @IsString()
  @MaxLength(500)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  locationId?: string;
}

/** Intent only: what to buy and how to receive it. Prices, totals and identity are never accepted from the client. */
export class CreateQuoteDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => QuoteItemDto)
  items!: QuoteItemDto[];

  @ValidateNested()
  @Type(() => FulfilmentDto)
  fulfilment!: FulfilmentDto;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  couponCode?: string;
}

export class CreateOrderFromQuoteDto {
  @IsUUID()
  quoteId!: string;
}
