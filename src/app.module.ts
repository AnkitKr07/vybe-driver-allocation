import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';

import { configuration } from './config/configuration';
import { RedisModule } from './redis/redis.module';
import { DriversModule } from './drivers/drivers.module';
import { RidesModule } from './rides/rides.module';
import { RealtimeModule } from './realtime/realtime.module';
import { HealthController } from './health/health.controller';

import { Driver } from './database/entities/driver.entity';
import { Ride } from './database/entities/ride.entity';
import { Assignment } from './database/entities/assignment.entity';
import { RideEvent } from './database/entities/ride-event.entity';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),

    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => ({
        type: 'postgres' as const,
        host: cfg.getOrThrow<string>('app.postgres.host'),
        port: cfg.getOrThrow<number>('app.postgres.port'),
        username: cfg.getOrThrow<string>('app.postgres.username'),
        password: cfg.getOrThrow<string>('app.postgres.password'),
        database: cfg.getOrThrow<string>('app.postgres.database'),
        entities: [Driver, Ride, Assignment, RideEvent],
        // never true. schema changes go through migrations.
        synchronize: false,
        poolSize: 30,
      }),
    }),

    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => ({
        connection: {
          host: cfg.getOrThrow<string>('app.redis.host'),
          port: cfg.getOrThrow<number>('app.redis.port'),
        },
      }),
    }),

    RedisModule,
    RealtimeModule,
    DriversModule,
    RidesModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
