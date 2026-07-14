import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigType } from '@nestjs/config';
import { Queue } from 'bullmq';
import { DataSource, IsNull, Repository } from 'typeorm';
import { QueryFailedError } from 'typeorm';

import { Ride, RideStatus } from '../database/entities/ride.entity';
import { Assignment } from '../database/entities/assignment.entity';
import { RideEvent } from '../database/entities/ride-event.entity';
import { Driver } from '../database/entities/driver.entity';
import { RedisService } from '../redis/redis.service';
import { DriversService } from '../drivers/drivers.service';
import { OfferNotifier } from '../realtime/offer-notifier.service';
import { configuration } from '../config/configuration';
import { K } from '../common/keys';
import { conflict, notFound } from '../common/errors';
import { assertTransition, isTerminal } from './ride-state-machine';

export const ALLOCATION_QUEUE = 'allocation';
export const JOB_RUN_ROUND = 'run-round';
export const JOB_EXPIRE_ROUND = 'expire-round';

const PG_UNIQUE_VIOLATION = '23505';

export interface AcceptOutcome {
  rideId: string;
  driverId: string;
  status: 'ASSIGNED';
  replay: boolean;
}

@Injectable()
export class AllocationService {
  private readonly logger = new Logger(AllocationService.name);

  constructor(
    @InjectQueue(ALLOCATION_QUEUE) private readonly queue: Queue,
    @InjectRepository(Ride) private readonly rides: Repository<Ride>,
    private readonly dataSource: DataSource,
    private readonly redis: RedisService,
    private readonly drivers: DriversService,
    private readonly notifier: OfferNotifier,
    @Inject(configuration.KEY)
    private readonly cfg: ConfigType<typeof configuration>,
  ) {}

  // ---------------------------------------------------------------- create

  async createRide(riderId: string, lat: number, lng: number): Promise<Ride> {
    const ride = await this.rides.save(
      this.rides.create({
        riderId,
        pickupLat: lat,
        pickupLng: lng,
        status: 'REQUESTED',
        round: 0,
      }),
    );

    // Mirror the ride into Redis. From here on Redis is the hot state that
    // dispatch reads and writes; Postgres is updated behind it.
    await this.redis.client.hset(K.ride(ride.id), {
      status: 'REQUESTED',
      round: '0',
      rider_id: riderId,
      lat: String(lat),
      lng: String(lng),
    });
    await this.redis.client.expire(K.ride(ride.id), 24 * 60 * 60);

    await this.event(ride.id, 'ride.requested', { riderId, lat, lng });

    // Allocation happens off the request path -- POST /rides returns in
    // single-digit ms and the rider polls or listens for the outcome.
    await this.queue.add(
      JOB_RUN_ROUND,
      { rideId: ride.id },
      { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: { type: 'exponential', delay: 250 } },
    );

    return ride;
  }

  // ---------------------------------------------------------------- rounds

  /**
   * One allocation round: read state, geo search, open the round atomically,
   * notify, arm the timeout. Every early return is a case where something else
   * already moved the ride on and this worker must do nothing.
   */
  async runRound(rideId: string): Promise<void> {
    const state = await this.redis.client.hgetall(K.ride(rideId));
    if (!state.status) {
      this.logger.warn(`runRound: ride ${rideId} has no redis state, dropping`);
      return;
    }
    if (isTerminal(state.status as RideStatus)) return;
    if (state.status === 'OFFERED') return; // a round is already live

    const expectedRound = Number(state.round ?? 0);
    const nextRound = expectedRound + 1;

    if (nextRound > this.cfg.allocation.maxRounds) {
      await this.terminate(rideId, 'TIMEOUT', { rounds: expectedRound });
      return;
    }

    const lat = Number(state.lat);
    const lng = Number(state.lng);
    const excluded = new Set(
      await this.redis.client.smembers(K.rideExcluded(rideId)),
    );

    // widen the net on every retry: 2km, 4km, 6km
    const radiusKm = this.cfg.allocation.searchRadiusKm * nextRound;

    const candidates = await this.drivers.findNearby({
      lat,
      lng,
      radiusKm,
      limit: this.cfg.allocation.driversPerRound,
      exclude: excluded,
    });

    if (candidates.length === 0) {
      // Nothing at all on the very first look means there is no supply here.
      // Running out of *fresh* candidates on a later round means the drivers we
      // did find all ignored us. Different problems, different terminal states.
      const terminal: RideStatus =
        expectedRound === 0 && excluded.size === 0 ? 'NO_DRIVERS_FOUND' : 'TIMEOUT';
      await this.terminate(rideId, terminal, { radiusKm, round: nextRound });
      return;
    }

    const offerTtlSeconds = Math.ceil(this.cfg.allocation.offerTtlMs / 1000);
    const result = await this.redis.offerRound({
      rideId,
      expectedRound,
      offerTtlSeconds: offerTtlSeconds + 5, // TTL is a safety net, not the mechanism
      excludedTtlSeconds: 60 * 60,
      driverIds: candidates.map((c) => c.driverId),
    });

    if (!result.ok) {
      // Someone accepted, or another worker opened this round first. Not an error.
      this.logger.debug(`runRound: ride ${rideId} round not opened (${result.reason})`);
      return;
    }

    const round = result.round!;
    const expiresAt = Date.now() + this.cfg.allocation.offerTtlMs;

    await this.rides.update(rideId, { status: 'OFFERED', round });
    await this.event(rideId, 'round.offered', {
      round,
      radiusKm,
      drivers: candidates.map((c) => c.driverId),
    });

    await Promise.all(
      candidates.map((c) =>
        this.notifier.offer(c.driverId, {
          rideId,
          round,
          pickup: { lat, lng },
          distanceKm: c.distanceKm,
          expiresAt,
        }),
      ),
    );

    // Arm the timeout. A delayed job in a durable queue, not a Redis keyspace
    // notification -- see the write-up for why.
    await this.queue.add(
      JOB_EXPIRE_ROUND,
      { rideId, round },
      {
        delay: this.cfg.allocation.offerTtlMs,
        jobId: `expire:${rideId}:${round}`, // dedupes double-scheduling
        removeOnComplete: true,
        removeOnFail: 100,
      },
    );
  }

  /**
   * Timeout handler. expire-round.lua is a no-op unless THIS round is still the
   * live one, which is what makes "timeout fires" and "driver accepts" mutually
   * exclusive rather than a race.
   */
  async expireRound(rideId: string, round: number): Promise<void> {
    const offered = await this.redis.client.smembers(K.rideOffers(rideId));
    const advanced = await this.redis.expireRound(rideId, round);

    if (!advanced) {
      // The ride was accepted (or cancelled) in the same instant. Correct outcome.
      this.logger.debug(`expireRound: ride ${rideId} round ${round} already settled`);
      return;
    }

    await this.rides.update(rideId, { status: 'SEARCHING', round: round + 1 });
    await this.event(rideId, 'round.expired', { round, drivers: offered });
    await this.notifier.offerClosed(offered, rideId, 'EXPIRED');

    await this.queue.add(
      JOB_RUN_ROUND,
      { rideId },
      { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: { type: 'exponential', delay: 250 } },
    );
  }

  // ---------------------------------------------------------------- accept

  /**
   * The contended path.
   *
   * Step 1 is a single Lua script. Redis runs it to completion with nothing
   * interleaved, so of N drivers hammering accept at the same microsecond,
   * exactly one comes out with ok:true. There is no lock to acquire, no lease to
   * renew, and no window between "check" and "set" for anyone to slip through.
   *
   * Step 2 makes it durable. If that write fails we compensate and hand the ride
   * back to the allocator, because a ride that Redis thinks is ASSIGNED but that
   * has no assignment row is worse than a ride that has to be re-offered.
   */
  async accept(rideId: string, driverId: string, round: number): Promise<AcceptOutcome> {
    const exists = await this.redis.client.exists(K.ride(rideId));
    if (!exists) throw notFound(`ride ${rideId} not found or expired`);

    const result = await this.redis.acceptRide({ rideId, driverId, round });

    if (!result.ok) {
      await this.event(rideId, 'accept.rejected', {
        driverId,
        round,
        reason: result.reason,
      });
      switch (result.reason) {
        case 'ALREADY_ASSIGNED':
          throw conflict('ALREADY_ASSIGNED', 'This ride was already assigned to another driver', {
            winner: result.winner,
          });
        case 'OFFER_EXPIRED':
          throw conflict('OFFER_EXPIRED', 'That offer has expired and the ride moved on', {
            currentRound: result.currentRound,
          });
        case 'NOT_OFFERED':
          throw conflict('NOT_OFFERED', 'This ride was not offered to you in the current round');
        case 'DRIVER_BUSY':
          throw conflict('DRIVER_BUSY', 'You are already assigned to another ride');
        case 'RIDE_NOT_FOUND':
          throw notFound(`ride ${rideId} not found`);
        default:
          throw conflict('RIDE_NOT_ACCEPTING', 'This ride is not accepting offers', {
            status: result.status,
          });
      }
    }

    // Won in Redis but already persisted: an idempotent replay by the winner.
    if (result.replay) {
      return { rideId, driverId, status: 'ASSIGNED', replay: true };
    }

    const losers = (await this.redis.client.smembers(K.rideExcluded(rideId))).filter(
      (d) => d !== driverId,
    );

    try {
      await this.persistAssignment(rideId, driverId, round);
    } catch (err) {
      if (err instanceof QueryFailedError && (err as any).code === PG_UNIQUE_VIOLATION) {
        // Should be unreachable: Redis already serialised the winners. If we get
        // here the invariant is broken somewhere and I want to know loudly.
        this.logger.error(
          `INVARIANT VIOLATED: redis crowned ${driverId} for ride ${rideId} but postgres already has an assignment`,
        );
        await this.redis.rollbackAccept(rideId, driverId);
        throw conflict('ALREADY_ASSIGNED', 'This ride was already assigned to another driver');
      }

      // Durable write failed for some other reason (db down, timeout). Undo the
      // Redis decision so the ride can be re-offered instead of hanging.
      this.logger.error(`durable write failed for ride ${rideId}, rolling back redis`, err as Error);
      await this.redis.rollbackAccept(rideId, driverId);
      await this.queue.add(JOB_RUN_ROUND, { rideId }, { removeOnComplete: true });
      throw conflict('DURABLE_WRITE_FAILED', 'Could not persist the assignment; the ride is being re-offered');
    }

    await this.event(rideId, 'ride.assigned', { driverId, round });
    await this.notifier.assigned(driverId, rideId);
    await this.notifier.offerClosed(losers, rideId, 'TAKEN');

    return { rideId, driverId, status: 'ASSIGNED', replay: false };
  }

  /** Ride + assignment + driver status move together or not at all. */
  private async persistAssignment(rideId: string, driverId: string, round: number): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      const ride = await tx.getRepository(Ride).findOne({
        where: { id: rideId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!ride) throw notFound(`ride ${rideId} not found`);

      assertTransition(ride.status, 'ASSIGNED');

      await tx.getRepository(Assignment).insert({ rideId, driverId, round });
      await tx.getRepository(Ride).update(rideId, { status: 'ASSIGNED', round });
      await tx.getRepository(Driver).update(driverId, { status: 'ON_TRIP' });
    });
  }

  // ---------------------------------------------------------------- lifecycle

  async cancel(rideId: string): Promise<Ride> {
    const ride = await this.rides.findOne({ where: { id: rideId } });
    if (!ride) throw notFound(`ride ${rideId} not found`);
    if (isTerminal(ride.status)) {
      throw conflict('RIDE_NOT_ACCEPTING', `ride is already ${ride.status}`, {
        status: ride.status,
      });
    }
    const offered = await this.redis.client.smembers(K.rideOffers(rideId));
    await this.terminate(rideId, 'CANCELLED', {});
    await this.notifier.offerClosed(offered, rideId, 'EXPIRED');
    return this.get(rideId);
  }

  /**
   * Trip finished. Releases the driver: closes the assignment, drops the
   * driver:{id}:ride busy flag and puts them back in the discovery index so they
   * can be dispatched again. The partial unique index on assignments(driverId)
   * WHERE releasedAt IS NULL is what makes "one live ride per driver" a database
   * fact rather than an application convention -- and this is the only place
   * that lifts it.
   */
  async complete(rideId: string): Promise<{ rideId: string; driverId: string; status: 'COMPLETED' }> {
    const assignment = await this.dataSource
      .getRepository(Assignment)
      .findOne({ where: { rideId } });
    if (!assignment) throw conflict('RIDE_NOT_ACCEPTING', 'ride has no assignment to complete');
    if (assignment.releasedAt) {
      return { rideId, driverId: assignment.driverId, status: 'COMPLETED' }; // idempotent
    }

    const driverId = assignment.driverId;

    await this.dataSource.transaction(async (tx) => {
      await tx
        .getRepository(Assignment)
        .update({ id: assignment.id, releasedAt: IsNull() }, { releasedAt: new Date() });
      await tx.getRepository(Driver).update(driverId, { status: 'AVAILABLE' });
    });

    const driver = await this.dataSource.getRepository(Driver).findOne({ where: { id: driverId } });
    await this.redis.client.del(K.driverRide(driverId));
    if (driver?.lastLat != null && driver?.lastLng != null) {
      await this.redis.client.geoadd(K.driverGeo, driver.lastLng, driver.lastLat, driverId);
      await this.redis.client.set(K.driverSeen(driverId), Date.now());
    }

    await this.event(rideId, 'ride.completed', { driverId });
    return { rideId, driverId, status: 'COMPLETED' };
  }

  async get(rideId: string): Promise<Ride & { assignment: Assignment | null }> {
    const ride = await this.rides.findOne({ where: { id: rideId } });
    if (!ride) throw notFound(`ride ${rideId} not found`);
    const assignment = await this.dataSource
      .getRepository(Assignment)
      .findOne({ where: { rideId } });
    return Object.assign(ride, { assignment });
  }

  async events(rideId: string): Promise<RideEvent[]> {
    return this.dataSource.getRepository(RideEvent).find({
      where: { rideId },
      order: { id: 'ASC' },
    });
  }

  private async terminate(
    rideId: string,
    status: RideStatus,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.redis.client.hset(K.ride(rideId), 'status', status);
    await this.redis.client.del(K.rideOffers(rideId));
    await this.rides.update(rideId, { status });
    await this.event(rideId, `ride.${status.toLowerCase()}`, payload);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async event(rideId: string, type: string, payload: Record<string, any>): Promise<void> {
    await this.dataSource.getRepository(RideEvent).insert({ rideId, type, payload });
  }
}
