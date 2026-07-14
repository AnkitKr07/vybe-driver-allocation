import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigType } from '@nestjs/config';
import { Repository } from 'typeorm';
import { Driver } from '../database/entities/driver.entity';
import { RedisService } from '../redis/redis.service';
import { configuration } from '../config/configuration';
import { K } from '../common/keys';

export interface NearbyDriver {
  driverId: string;
  distanceKm: number;
}

@Injectable()
export class DriversService {
  constructor(
    @InjectRepository(Driver) private readonly repo: Repository<Driver>,
    private readonly redis: RedisService,
    @Inject(configuration.KEY)
    private readonly cfg: ConfigType<typeof configuration>,
  ) {}

  async create(name: string, lat?: number, lng?: number): Promise<Driver> {
    const driver = await this.repo.save(this.repo.create({ name }));
    if (lat !== undefined && lng !== undefined) {
      await this.updateLocation(driver.id, lat, lng);
      return this.get(driver.id);
    }
    return driver;
  }

  async get(id: string): Promise<Driver> {
    const d = await this.repo.findOne({ where: { id } });
    if (!d) throw new NotFoundException({ code: 'DRIVER_NOT_FOUND', message: `driver ${id} not found` });
    return d;
  }

  /**
   * A location ping is also a heartbeat and also an implicit "I'm available".
   * Redis is written first (it is what dispatch reads); Postgres is a snapshot
   * for humans and analytics, so a lag there is harmless.
   *
   * A driver who is currently ON_TRIP keeps pinging -- we record the position
   * but do NOT put them back in the discovery index.
   */
  async updateLocation(id: string, lat: number, lng: number): Promise<void> {
    const driver = await this.get(id);
    const now = Date.now();
    const busy = await this.redis.client.exists(K.driverRide(id));

    const pipeline = this.redis.client.multi();
    pipeline.set(K.driverSeen(id), now);
    if (!busy && driver.status !== 'ON_TRIP') {
      pipeline.geoadd(K.driverGeo, lng, lat, id);
    }
    await pipeline.exec();

    await this.repo.update(id, {
      lastLat: lat,
      lastLng: lng,
      lastSeenAt: new Date(now),
      ...(driver.status === 'OFFLINE' ? { status: 'AVAILABLE' as const } : {}),
    });
  }

  async setStatus(id: string, status: 'OFFLINE' | 'AVAILABLE'): Promise<Driver> {
    const driver = await this.get(id);
    if (status === 'OFFLINE') {
      await this.redis.client.zrem(K.driverGeo, id);
    } else if (driver.lastLat !== null && driver.lastLng !== null) {
      await this.redis.client.geoadd(K.driverGeo, driver.lastLng, driver.lastLat, id);
      await this.redis.client.set(K.driverSeen(id), Date.now());
    }
    await this.repo.update(id, { status });
    return this.get(id);
  }

  /**
   * Proximity search. Two filters are applied on top of GEOSEARCH:
   *
   *  1. staleness -- a driver who stopped pinging 5 minutes ago is still sitting
   *     in the geo index (they never told us they went offline). Dispatching to
   *     them wastes a whole round, so anyone whose last ping is older than
   *     DRIVER_STALE_AFTER_MS is skipped and lazily evicted from the index.
   *  2. exclusions -- drivers already offered this ride in an earlier round.
   */
  async findNearby(params: {
    lat: number;
    lng: number;
    radiusKm: number;
    limit: number;
    exclude?: Set<string>;
  }): Promise<NearbyDriver[]> {
    const { lat, lng, radiusKm, limit, exclude } = params;

    // over-fetch, because staleness/exclusion filtering happens after the search
    const raw = (await this.redis.client.geosearch(
      K.driverGeo,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'COUNT',
      limit * 5,
      'WITHDIST',
    )) as [string, string][];

    if (raw.length === 0) return [];

    const candidates = raw
      .map(([driverId, dist]) => ({ driverId, distanceKm: Number(dist) }))
      .filter((c) => !exclude?.has(c.driverId));

    if (candidates.length === 0) return [];

    const seen = await this.redis.client.mget(
      ...candidates.map((c) => K.driverSeen(c.driverId)),
    );
    const now = Date.now();
    const stale: string[] = [];
    const fresh: NearbyDriver[] = [];

    candidates.forEach((c, i) => {
      const last = Number(seen[i] ?? 0);
      if (!last || now - last > this.cfg.allocation.driverStaleAfterMs) {
        stale.push(c.driverId);
      } else if (fresh.length < limit) {
        fresh.push(c);
      }
    });

    if (stale.length) {
      // lazy eviction: cheaper and simpler than a reaper cron
      await this.redis.client.zrem(K.driverGeo, ...stale);
    }
    return fresh;
  }

  /** Offers the driver is currently holding. Exists so the flow is testable with curl. */
  async inbox(id: string): Promise<unknown[]> {
    await this.get(id);
    const items = await this.redis.client.lrange(K.driverInbox(id), 0, 19);
    return items.map((i) => JSON.parse(i));
  }
}
