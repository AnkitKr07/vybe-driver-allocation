import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * Append-only audit trail. This is how you debug a race after the fact: every
 * state transition, every offer, every rejected accept and why.
 */
@Entity('ride_events')
export class RideEvent {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id!: string;

  @Column({ type: 'uuid' })
  rideId!: string;

  @Column({ type: 'varchar', length: 48 })
  type!: string;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  payload!: Record<string, any>;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
