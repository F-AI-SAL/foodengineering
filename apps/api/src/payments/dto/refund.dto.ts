import { IsInt, IsOptional, IsString, MaxLength, Min } from "class-validator";

export class RefundDto {
  /** Omit for a full refund of what is still refundable. */
  @IsOptional()
  @IsInt()
  @Min(1)
  amountMinor?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

export class ResolveIssueDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

export class RunReconciliationDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  hours?: number;
}
