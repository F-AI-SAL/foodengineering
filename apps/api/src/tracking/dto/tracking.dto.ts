import { IsLatitude, IsLongitude, IsUUID } from "class-validator";

export class TrackingUpdateDto {
  @IsUUID()
  orderId!: string;

  @IsLatitude()
  lat!: number;

  @IsLongitude()
  lng!: number;
}
