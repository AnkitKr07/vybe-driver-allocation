import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Ride } from '../database/entities/ride.entity';
import { Assignment } from '../database/entities/assignment.entity';
import { RideEvent } from '../database/entities/ride-event.entity';
import { Driver } from '../database/entities/driver.entity';

import { ALLOCATION_QUEUE, AllocationService } from './allocation.service';
import { AllocationProcessor } from './allocation.processor';
import { RidesController } from './rides.controller';
import { DriversModule } from '../drivers/drivers.module';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Ride, Assignment, RideEvent, Driver]),
    BullModule.registerQueue({ name: ALLOCATION_QUEUE }),
    DriversModule,
    RealtimeModule,
  ],
  providers: [AllocationService, AllocationProcessor],
  controllers: [RidesController],
})
export class RidesModule {}
