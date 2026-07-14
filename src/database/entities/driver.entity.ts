import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
} from 'typeorm';

export type DriverStatus = 'OFFLINE' | 'AVAILABLE' | 'ON_TRIP';

@Entity('drivers')
export class Driver {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 120 })
  name!: string;

  @Column({
    type: 'enum',
    enum: ['OFFLINE', 'AVAILABLE', 'ON_TRIP'],
    enumName: 'driver_status',
    default: 'OFFLINE',
  })
  status!: DriverStatus;

  @Column({ type: 'double precision', nullable: true })
  lastLat!: number | null;

  @Column({ type: 'double precision', nullable: true })
  lastLng!: number | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastSeenAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
