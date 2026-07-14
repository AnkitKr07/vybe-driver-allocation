import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import Redis from 'ioredis';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configuration } from '../config/configuration';
import { K } from '../common/keys';

type LuaReply = string;

/** ioredis attaches scripts registered with defineCommand onto the client. */
interface ScriptedRedis extends Redis {
  offerRound(...args: (string | number)[]): Promise<LuaReply>;
  acceptRide(...args: (string | number)[]): Promise<LuaReply>;
  expireRound(...args: (string | number)[]): Promise<number>;
  rollbackAccept(...args: (string | number)[]): Promise<number>;
}

export interface OfferRoundResult {
  ok: boolean;
  round?: number;
  reason?: string;
  status?: string;
}

export interface AcceptResult {
  ok: boolean;
  replay?: boolean;
  driverId?: string;
  reason?: string;
  winner?: string;
  status?: string;
  currentRound?: string;
}

const luaDir = join(__dirname, 'lua');
const lua = (name: string) => readFileSync(join(luaDir, name), 'utf8');

@Injectable()
export class RedisService implements OnModuleDestroy {
  readonly client: ScriptedRedis;

  constructor(
    @Inject(configuration.KEY)
    private readonly cfg: ConfigType<typeof configuration>,
  ) {
    this.client = new Redis({
      host: cfg.redis.host,
      port: cfg.redis.port,
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    }) as ScriptedRedis;

    // ioredis handles SCRIPT LOAD / EVALSHA (with EVAL fallback on NOSCRIPT).
    this.client.defineCommand('offerRound', {
      numberOfKeys: 3,
      lua: lua('offer-round.lua'),
    });
    this.client.defineCommand('acceptRide', {
      numberOfKeys: 4,
      lua: lua('accept.lua'),
    });
    this.client.defineCommand('expireRound', {
      numberOfKeys: 2,
      lua: lua('expire-round.lua'),
    });
    this.client.defineCommand('rollbackAccept', {
      numberOfKeys: 2,
      lua: lua('rollback-accept.lua'),
    });
  }

  async offerRound(params: {
    rideId: string;
    expectedRound: number;
    offerTtlSeconds: number;
    excludedTtlSeconds: number;
    driverIds: string[];
  }): Promise<OfferRoundResult> {
    const raw = await this.client.offerRound(
      K.ride(params.rideId),
      K.rideOffers(params.rideId),
      K.rideExcluded(params.rideId),
      String(params.expectedRound),
      String(params.expectedRound + 1),
      String(params.offerTtlSeconds),
      String(params.excludedTtlSeconds),
      ...params.driverIds,
    );
    return JSON.parse(raw) as OfferRoundResult;
  }

  async acceptRide(params: {
    rideId: string;
    driverId: string;
    round: number;
  }): Promise<AcceptResult> {
    const raw = await this.client.acceptRide(
      K.ride(params.rideId),
      K.rideOffers(params.rideId),
      K.driverRide(params.driverId),
      K.driverGeo,
      params.driverId,
      String(params.round),
      String(Date.now()),
      params.rideId,
    );
    return JSON.parse(raw) as AcceptResult;
  }

  /** Returns true if this call is the one that advanced the round. */
  async expireRound(rideId: string, round: number): Promise<boolean> {
    const r = await this.client.expireRound(
      K.ride(rideId),
      K.rideOffers(rideId),
      String(round),
    );
    return r === 1;
  }

  async rollbackAccept(rideId: string, driverId: string): Promise<boolean> {
    const r = await this.client.rollbackAccept(
      K.ride(rideId),
      K.driverRide(driverId),
      driverId,
    );
    return r === 1;
  }

  async onModuleDestroy() {
    await this.client.quit();
  }
}
