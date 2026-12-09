import { IsArray, IsInt, IsNumber, IsOptional, IsString, MaxLength, Min } from "class-validator";

/** Admin what-if pricing. Read-only: it never records redemptions. */
export class PricePreviewDto {
  @IsOptional()
  @IsString()
  customerId?: string;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  subtotal!: number;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  deliveryFee!: number;

  @IsInt()
  @Min(0)
  itemCount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  channel?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  segmentIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(32)
  couponCode?: string;
}
