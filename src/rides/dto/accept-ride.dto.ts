import { IsInt, IsUUID, Min } from 'class-validator';

export class AcceptRideDto {
  @IsUUID()
  driverId!: string;

  /**
   * The round the driver was offered. Echoing it back is what lets the server
   * distinguish "accepting the live offer" from "accepting an offer that timed
   * out three seconds ago".
   */
  @IsInt()
  @Min(1)
  round!: number;
}
