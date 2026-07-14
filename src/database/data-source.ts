import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { Driver } from './entities/driver.entity';
import { Ride } from './entities/ride.entity';
import { Assignment } from './entities/assignment.entity';
import { RideEvent } from './entities/ride-event.entity';
import { Init1730000000000 } from './migrations/1730000000000-init';

/**
 * Used by the TypeORM CLI only. The app builds its own DataSource through
 * TypeOrmModule. synchronize is off everywhere, on purpose -- schema changes go
 * through migrations so the DDL (including the partial unique index) is
 * reviewable.
 */
export default new DataSource({
  type: 'postgres',
  host: process.env.POSTGRES_HOST ?? 'localhost',
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  username: process.env.POSTGRES_USER ?? 'vybe',
  password: process.env.POSTGRES_PASSWORD ?? 'vybe',
  database: process.env.POSTGRES_DB ?? 'vybe',
  entities: [Driver, Ride, Assignment, RideEvent],
  migrations: [Init1730000000000],
  synchronize: false,
  logging: false,
});
