import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * The durable arbiter.
 *
 * UNIQUE(ride_id) means a second assignment for the same ride cannot physically
 * exist, whatever Redis or the application layer believe. The partial unique
 * index on driver_id (see the migration) means a driver cannot be on two live
 * rides at once. If the Lua script ever has a bug, these constraints turn a
 * silent double-assignment into a loud 23505 and we fail closed.
 */
@Entity('assignments')
export class Assignment {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index('uq_assignments_ride', { unique: true })
  @Column({ type: 'uuid' })
  rideId!: string;

  @Column({ type: 'uuid' })
  driverId!: string;

  @Column({ type: 'int' })
  round!: number;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  acceptedAt!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  releasedAt!: Date | null;
}
