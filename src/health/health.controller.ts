import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RedisService } from '../redis/redis.service';

@Controller('health')
export class HealthController {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly redis: RedisService,
  ) {}

  @Get()
  async check() {
    const [pg, redis] = await Promise.allSettled([
      this.db.query('SELECT 1'),
      this.redis.client.ping(),
    ]);
    const ok = pg.status === 'fulfilled' && redis.status === 'fulfilled';
    const body = {
      status: ok ? 'ok' : 'degraded',
      postgres: pg.status === 'fulfilled' ? 'up' : 'down',
      redis: redis.status === 'fulfilled' ? 'up' : 'down',
    };
    if (!ok) throw new ServiceUnavailableException(body);
    return body;
  }
}
