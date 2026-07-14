import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { DriversService } from './drivers.service';
import { CreateDriverDto } from './dto/create-driver.dto';
import { UpdateLocationDto } from './dto/update-location.dto';
import { SetStatusDto } from './dto/set-status.dto';

@Controller('drivers')
export class DriversController {
  constructor(private readonly drivers: DriversService) {}

  @Post()
  create(@Body() dto: CreateDriverDto) {
    return this.drivers.create(dto.name, dto.lat, dto.lng);
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.drivers.get(id);
  }

  /** Heartbeat + position. Drivers are expected to call this every few seconds. */
  @Post(':id/location')
  async location(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLocationDto,
  ) {
    await this.drivers.updateLocation(id, dto.lat, dto.lng);
    return { ok: true };
  }

  @Post(':id/status')
  status(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SetStatusDto) {
    return this.drivers.setStatus(id, dto.status);
  }

  /**
   * Polling mirror of the WebSocket feed. The real client uses the socket; this
   * exists so the whole flow can be driven from curl with no WS client.
   */
  @Get(':id/offers')
  offers(@Param('id', ParseUUIDPipe) id: string) {
    return this.drivers.inbox(id);
  }
}
