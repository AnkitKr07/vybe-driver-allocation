import { registerAs } from '@nestjs/config';

const int = (v: string | undefined, fallback: number): number => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
};

export const configuration = registerAs('app', () => ({
  port: int(process.env.PORT, 3000),
  postgres: {
    host: process.env.POSTGRES_HOST ?? 'localhost',
    port: int(process.env.POSTGRES_PORT, 5432),
    username: process.env.POSTGRES_USER ?? 'vybe',
    password: process.env.POSTGRES_PASSWORD ?? 'vybe',
    database: process.env.POSTGRES_DB ?? 'vybe',
  },
  redis: {
    host: process.env.REDIS_HOST ?? 'localhost',
    port: int(process.env.REDIS_PORT, 6379),
  },
  allocation: {
    /** how long a driver has to hit accept before the round is torn down */
    offerTtlMs: int(process.env.OFFER_TTL_MS, 8000),
    /** how many widening rounds before we give up on the ride */
    maxRounds: int(process.env.MAX_ROUNDS, 3),
    /** fan-out per round */
    driversPerRound: int(process.env.DRIVERS_PER_ROUND, 3),
    /** round 1 radius; every retry widens by this much again */
    searchRadiusKm: int(process.env.SEARCH_RADIUS_KM, 2),
    /** a driver whose last location ping is older than this is not dispatchable */
    driverStaleAfterMs: int(process.env.DRIVER_STALE_AFTER_MS, 30_000),
  },
}));
