import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseInterceptors,
} from '@nestjs/common';
import { AllocationService } from './allocation.service';
import { CreateRideDto } from './dto/create-ride.dto';
import { AcceptRideDto } from './dto/accept-ride.dto';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';

@Controller('rides')
@UseInterceptors(IdempotencyInterceptor)
export class RidesController {
  constructor(private readonly allocation: AllocationService) {}

  /** Returns immediately with REQUESTED; allocation runs on the queue. */
  @Post()
  create(@Body() dto: CreateRideDto) {
    return this.allocation.createRide(dto.riderId, dto.pickupLat, dto.pickupLng);
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.allocation.get(id);
  }

  /** The append-only audit trail. Invaluable when a race goes wrong. */
  @Get(':id/events')
  events(@Param('id', ParseUUIDPipe) id: string) {
    return this.allocation.events(id);
  }

  /**
   * The contended endpoint. Exactly one caller gets 200; everybody else gets 409
   * with a code that says precisely why they lost.
   */
  @Post(':id/accept')
  // 200, not Nest's default 201. An idempotent replay by the winning driver has
  // to return the *same* status as the original call, and "201 Created" would be
  // a lie the second time round. The assignment is the resource; accept is a
  // state transition on the ride.
  @HttpCode(HttpStatus.OK)
  accept(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AcceptRideDto) {
    return this.allocation.accept(id, dto.driverId, dto.round);
  }

  /** Ends the trip and puts the driver back into the supply pool. */
  @Post(':id/complete')
  @HttpCode(HttpStatus.OK)
  complete(@Param('id', ParseUUIDPipe) id: string) {
    return this.allocation.complete(id);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(@Param('id', ParseUUIDPipe) id: string) {
    return this.allocation.cancel(id);
  }
}
