import { Transform } from "class-transformer";
import { IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";

/**
 * The global ValidationPipe runs with enableImplicitConversion, which would coerce the string
 * "false" to boolean true. For a kill switch that is unacceptable, so the raw JSON value is
 * restored before validation and non-boolean / non-integer input is rejected with 400.
 */
const raw = () => Transform(({ obj, key }) => obj[key]);

export class UpdateFeatureFlagDto {
  @IsOptional()
  @raw()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @raw()
  @IsInt()
  @Min(0)
  @Max(100)
  rolloutPercent?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
