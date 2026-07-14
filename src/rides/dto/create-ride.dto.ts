import { IsLatitude, IsLongitude, IsString, Length } from 'class-validator';

export class CreateRideDto {
  @IsString()
  @Length(1, 120)
  riderId!: string;

  @IsLatitude()
  pickupLat!: number;

  @IsLongitude()
  pickupLng!: number;
}
