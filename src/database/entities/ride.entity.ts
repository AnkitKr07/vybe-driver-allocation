import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * REQUESTED         accepted by the API, allocation job queued
 * SEARCHING         between rounds (geo search running, or a round just expired)
 * OFFERED           a round is live and N drivers are holding an offer
 * ASSIGNED          terminal, exactly one driver won
 * NO_DRIVERS_FOUND  terminal, round 1 geo search came back empty
 * TIMEOUT           terminal, drivers were offered but nobody accepted in MAX_ROUNDS
 * CANCELLED         terminal, rider pulled out
 *
 * NO_DRIVERS_FOUND vs TIMEOUT is a deliberate split: "there is no supply here"
 * and "there is supply but it's ignoring you" are different products problems
 * and you want to be able to tell them apart in a dashboard.
 */
export type RideStatus =
  | 'REQUESTED'
  | 'SEARCHING'
  | 'OFFERED'
  | 'ASSIGNED'
  | 'TIMEOUT'
  | 'NO_DRIVERS_FOUND'
  | 'CANCELLED';

export const TERMINAL_STATES: RideStatus[] = [
  'ASSIGNED',
  'TIMEOUT',
  'NO_DRIVERS_FOUND',
  'CANCELLED',
];

@Entity('rides')
export class Ride {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 120 })
  riderId!: string;

  @Column({ type: 'double precision' })
  pickupLat!: number;

  @Column({ type: 'double precision' })
  pickupLng!: number;

  @Column({
    type: 'enum',
    enum: [
      'REQUESTED',
      'SEARCHING',
      'OFFERED',
      'ASSIGNED',
      'TIMEOUT',
      'NO_DRIVERS_FOUND',
      'CANCELLED',
    ],
    enumName: 'ride_status',
    default: 'REQUESTED',
  })
  status!: RideStatus;

  @Column({ type: 'int', default: 0 })
  round!: number;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
