import { MigrationInterface, QueryRunner } from 'typeorm';

export class Init1730000000000 implements MigrationInterface {
  name = 'Init1730000000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    await q.query(`
      DO $$ BEGIN
        CREATE TYPE driver_status AS ENUM ('OFFLINE','AVAILABLE','ON_TRIP');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE ride_status AS ENUM
          ('REQUESTED','SEARCHING','OFFERED','ASSIGNED','TIMEOUT','NO_DRIVERS_FOUND','CANCELLED');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS drivers (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name          varchar(120)     NOT NULL,
        status        driver_status    NOT NULL DEFAULT 'OFFLINE',
        "lastLat"     double precision,
        "lastLng"     double precision,
        "lastSeenAt"  timestamptz,
        "createdAt"   timestamptz      NOT NULL DEFAULT now()
      )
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS rides (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "riderId"    varchar(120)     NOT NULL,
        "pickupLat"  double precision NOT NULL,
        "pickupLng"  double precision NOT NULL,
        status       ride_status      NOT NULL DEFAULT 'REQUESTED',
        round        int              NOT NULL DEFAULT 0,
        "createdAt"  timestamptz      NOT NULL DEFAULT now(),
        "updatedAt"  timestamptz      NOT NULL DEFAULT now()
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS idx_rides_status ON rides (status)`,
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS assignments (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "rideId"     uuid        NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
        "driverId"   uuid        NOT NULL REFERENCES drivers(id),
        round        int         NOT NULL,
        "acceptedAt" timestamptz NOT NULL DEFAULT now(),
        "releasedAt" timestamptz
      )
    `);

    // ---- the two constraints that make double-assignment structurally impossible ----
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_assignments_ride
        ON assignments ("rideId")
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_active_ride_per_driver
        ON assignments ("driverId") WHERE "releasedAt" IS NULL
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS ride_events (
        id          bigserial PRIMARY KEY,
        "rideId"    uuid        NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
        type        varchar(48) NOT NULL,
        payload     jsonb       NOT NULL DEFAULT '{}'::jsonb,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS idx_ride_events_ride ON ride_events ("rideId", id)`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS ride_events`);
    await q.query(`DROP TABLE IF EXISTS assignments`);
    await q.query(`DROP TABLE IF EXISTS rides`);
    await q.query(`DROP TABLE IF EXISTS drivers`);
    await q.query(`DROP TYPE IF EXISTS ride_status`);
    await q.query(`DROP TYPE IF EXISTS driver_status`);
  }
}
