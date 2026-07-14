import { IsLatitude, IsLongitude, IsOptional, IsString, Length } from 'class-validator';

export class CreateDriverDto {
  @IsString()
  @Length(1, 120)
  name!: string;

  @IsOptional()
  @IsLatitude()
  lat?: number;

  @IsOptional()
  @IsLongitude()
  lng?: number;
}
