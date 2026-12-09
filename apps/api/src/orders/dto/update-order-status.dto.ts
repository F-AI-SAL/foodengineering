import { IsEnum, IsOptional, IsString, MaxLength } from "class-validator";
import { OrderStatus } from "../../common/enums/order-status.enum";

export class UpdateOrderStatusDto {
  @IsEnum(OrderStatus)
  status!: OrderStatus;

  /** Free-text note recorded in the order's event log (for example why it was cancelled). */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
