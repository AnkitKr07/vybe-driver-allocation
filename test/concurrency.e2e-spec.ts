/**
 * Concurrency proof. Runs against a live stack:
 *
 *   docker compose up -d --build
 *   npm run test:concurrency
 *
 * Three properties are checked, and they are the three that actually matter:
 *
 *   1. N drivers accepting the same ride in the same instant -> exactly one wins,
 *      in the API and in Postgres. Repeated, because a race that passes once
 *      proves nothing.
 *   2. A driver who accepts after the round has timed out is rejected with
 *      OFFER_EXPIRED, and the ride is still allocatable afterwards.
 *   3. Many rides competing for a small pool of drivers -> no driver is ever
 *      assigned to two live rides.
 */
import axios, { AxiosInstance } from 'axios';
import { Agent } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';

// must match OFFER_TTL_MS in docker-compose.yml
const OFFER_TTL_MS = Number(process.env.OFFER_TTL_MS ?? 8000);

let http: AxiosInstance;

/**
 * Each test gets its own patch of the map.
 *
 * Learned this the hard way: with every test seeding drivers at the same
 * coordinates, a ride created by one test would happily get offered to drivers
 * belonging to another. The system was behaving perfectly -- the harness was
 * lying to itself. Max search radius is SEARCH_RADIUS_KM * MAX_ROUNDS = 6km, so
 * zones ~20km apart cannot see each other.
 */
interface Zone {
  lat: number;
  lng: number;
}
const zone = (n: number): Zone => ({ lat: 12.9352 + n * 0.2, lng: 77.6245 });

const jitter = () => (Math.random() - 0.5) * 0.006; // ~ +/- 300m

async function createDriver(name: string, z: Zone): Promise<string> {
  const res = await http.post('/drivers', {
    name,
    lat: z.lat + jitter(),
    lng: z.lng + jitter(),
  });
  expect(res.status).toBeLessThan(300);
  return res.data.id;
}

async function ping(driverId: string, z: Zone): Promise<void> {
  await http.post(`/drivers/${driverId}/location`, {
    lat: z.lat + jitter(),
    lng: z.lng + jitter(),
  });
}

async function createRide(riderId: string, z: Zone): Promise<string> {
  const res = await http.post('/rides', {
    riderId,
    pickupLat: z.lat,
    pickupLng: z.lng,
  });
  expect(res.status).toBeLessThan(300);
  return res.data.id;
}

/**
 * Who was actually offered this round?
 *
 * A real driver app finds out over the WebSocket (or by polling
 * GET /drivers/:id/offers). The test harness instead reads the ride's audit
 * trail, because to force a race it has to make *every* offered driver accept at
 * once -- so it needs the authoritative list, not one driver's view of it.
 */
async function waitForOffer(
  rideId: string,
  timeoutMs = 8000,
): Promise<{ round: number; offered: string[] }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [ride, events] = await Promise.all([
      http.get(`/rides/${rideId}`),
      http.get(`/rides/${rideId}/events`),
    ]);
    if (ride.data?.status === 'OFFERED') {
      const offered = [...(events.data ?? [])]
        .reverse()
        .find((e: { type: string }) => e.type === 'round.offered');
      if (offered && offered.payload.round === ride.data.round) {
        return { round: offered.payload.round, offered: offered.payload.drivers };
      }
    }
    await sleep(40);
  }
  throw new Error(`no offer opened for ride ${rideId}`);
}

/**
 * Fire every request at the same instant.
 *
 * The naive version of this test -- Promise.all over freshly-created axios calls
 * -- often does not race at all: each call has to do DNS + TCP + write before
 * the next one starts, which can space them out by more than the whole critical
 * section. So: keep-alive agent (connections already warm), build every request
 * first, park them all on one promise, then release.
 */
async function releaseTogether<T>(tasks: ((gate: Promise<void>) => Promise<T>)[]): Promise<T[]> {
  let open!: () => void;
  const gate = new Promise<void>((res) => (open = res));
  const running = tasks.map((t) => t(gate));
  await sleep(5);
  open();
  return Promise.all(running);
}

beforeAll(async () => {
  http = axios.create({
    baseURL: BASE,
    httpAgent: new Agent({ keepAlive: true, maxSockets: 512 }),
    validateStatus: () => true,
    timeout: 15_000,
  });
  const health = await http.get('/health');
  if (health.status !== 200) {
    throw new Error(
      `API is not up at ${BASE}. Run "docker compose up -d --build" first.`,
    );
  }
});

describe('concurrency: only one driver can be assigned to a ride', () => {
  jest.setTimeout(180_000);

  it('survives 25 rounds of simultaneous accepts', async () => {
    const z = zone(1);
    const drivers: string[] = [];
    for (let i = 0; i < 6; i++) drivers.push(await createDriver(`sim-${i}`, z));

    for (let iteration = 0; iteration < 25; iteration++) {
      await Promise.all(drivers.map((d) => ping(d, z)));

      const rideId = await createRide(`sim-rider-${iteration}`, z);
      const { round, offered } = await waitForOffer(rideId);
      expect(offered.length).toBeGreaterThan(1); // otherwise there is no race to win

      const results = await releaseTogether(
        offered.map(
          (driverId) => (gate: Promise<void>) =>
            gate
              .then(() => http.post(`/rides/${rideId}/accept`, { driverId, round }))
              .then((r) => ({ driverId, status: r.status, body: r.data })),
        ),
      );

      const winners = results.filter((r) => r.status === 200);
      const losers = results.filter((r) => r.status !== 200);

      // 1. the API crowned exactly one winner
      expect(winners).toHaveLength(1);

      // 2. every loser was told why, and the reason is one we designed for
      for (const l of losers) {
        expect(l.status).toBe(409);
        expect(['ALREADY_ASSIGNED', 'DRIVER_BUSY']).toContain(l.body.code);
      }

      // 3. Postgres agrees -- this is the check that would catch a Lua bug
      const ride = await http.get(`/rides/${rideId}`);
      expect(ride.data.status).toBe('ASSIGNED');
      expect(ride.data.assignment).toBeTruthy();
      expect(ride.data.assignment.driverId).toBe(winners[0].driverId);

      await http.post(`/rides/${rideId}/complete`);
    }
  });

  it('is idempotent: the winner re-accepting gets the same answer, not an error', async () => {
    const z = zone(2);
    const drivers = [await createDriver('idem-a', z), await createDriver('idem-b', z)];
    await Promise.all(drivers.map((d) => ping(d, z)));

    const rideId = await createRide('idem-rider', z);
    const { round, offered } = await waitForOffer(rideId);

    const first = await http.post(`/rides/${rideId}/accept`, {
      driverId: offered[0],
      round,
    });
    expect(first.status).toBe(200);
    expect(first.data.replay).toBe(false);

    // same driver, same offer, sent twice (double tap / client retry)
    const replay = await http.post(`/rides/${rideId}/accept`, {
      driverId: offered[0],
      round,
    });
    expect(replay.status).toBe(200);
    expect(replay.data.replay).toBe(true);
    expect(replay.data.driverId).toBe(offered[0]);

    // ... and still only one row in the database
    const ride = await http.get(`/rides/${rideId}`);
    expect(ride.data.assignment.driverId).toBe(offered[0]);

    await http.post(`/rides/${rideId}/complete`);
  });

  it('rejects an accept that lands just after the round times out', async () => {
    const z = zone(3);
    const drivers = [await createDriver('late-a', z), await createDriver('late-b', z)];
    await Promise.all(drivers.map((d) => ping(d, z)));

    const rideId = await createRide('late-rider', z);
    const { round, offered } = await waitForOffer(rideId);

    // nobody accepts; let the round die
    await sleep(OFFER_TTL_MS + 1500);

    const late = await http.post(`/rides/${rideId}/accept`, {
      driverId: offered[0],
      round, // the stale round -- this is the whole point
    });
    expect(late.status).toBe(409);
    expect(late.data.code).toBe('OFFER_EXPIRED');

    // and the ride was not corrupted: it moved on and is still allocatable
    const ride = await http.get(`/rides/${rideId}`);
    expect(['SEARCHING', 'OFFERED', 'TIMEOUT']).toContain(ride.data.status);
    expect(ride.data.assignment).toBeNull();
  });

  it('never double-books a driver across simultaneous rides', async () => {
    const z = zone(4);
    const drivers: string[] = [];
    for (let i = 0; i < 5; i++) drivers.push(await createDriver(`pool-${i}`, z));
    await Promise.all(drivers.map((d) => ping(d, z)));

    // more rides than drivers, all landing at once, all fanning out to the same
    // small pool. If the busy-check in accept.lua is wrong, this finds it.
    const rideIds = await Promise.all(
      Array.from({ length: 10 }, (_, i) => createRide(`pool-rider-${i}`, z)),
    );

    const offers = await Promise.all(
      rideIds.map(async (rideId) => {
        try {
          const { round, offered } = await waitForOffer(rideId, 8000);
          return { rideId, round, offered };
        } catch {
          return null; // ran out of supply; legitimate
        }
      }),
    );

    const tasks: ((gate: Promise<void>) => Promise<unknown>)[] = [];
    for (const o of offers) {
      if (!o) continue;
      for (const driverId of o.offered) {
        tasks.push((gate) =>
          gate
            .then(() => http.post(`/rides/${o.rideId}/accept`, { driverId, round: o.round }))
            .then((r) => ({ rideId: o.rideId, driverId, status: r.status })),
        );
      }
    }

    const results = (await releaseTogether(tasks)) as {
      rideId: string;
      driverId: string;
      status: number;
    }[];

    const wins = results.filter((r) => r.status === 200);

    // no ride assigned twice
    expect(new Set(wins.map((w) => w.rideId)).size).toBe(wins.length);
    // no driver assigned twice
    expect(new Set(wins.map((w) => w.driverId)).size).toBe(wins.length);

    for (const w of wins) await http.post(`/rides/${w.rideId}/complete`);
  });
});
