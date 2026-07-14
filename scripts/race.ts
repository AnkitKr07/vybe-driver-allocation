/**
 * scripts/race.ts
 *
 * Standalone proof, runnable against a live stack:
 *
 *   docker compose up -d
 *   npm run race
 *
 * For each iteration it creates a ride, waits for the offer round to open, then
 * releases every offered driver's accept() at the same instant and checks that
 * exactly one of them won -- in the API response AND in Postgres.
 *
 * The barrier matters. `Promise.all([...requests])` looks concurrent but the
 * requests are constructed and dispatched one at a time, and TCP connection
 * setup alone can serialise them enough that the race never actually happens.
 * Here every request is fully prepared and parked on one promise, connections
 * are pre-warmed, and then the gate opens.
 */
import axios, { AxiosError } from 'axios';
import { Agent } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const ITERATIONS = Number(process.env.ITERATIONS ?? 30);
const DRIVERS = Number(process.env.DRIVERS ?? 8);

// Koramangala, Bengaluru -- has to match what we seed.
const CENTER = { lat: 12.9352, lng: 77.6245 };

const http = axios.create({
  baseURL: BASE,
  httpAgent: new Agent({ keepAlive: true, maxSockets: 256 }),
  validateStatus: () => true,
  timeout: 10_000,
});

interface RideEvent {
  type: string;
  payload: { round: number; drivers: string[] };
}

async function seedDrivers(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    // scatter them inside ~400m of the pickup so they all land in round 1
    const lat = CENTER.lat + (Math.random() - 0.5) * 0.006;
    const lng = CENTER.lng + (Math.random() - 0.5) * 0.006;
    const res = await http.post('/drivers', { name: `race-driver-${i}`, lat, lng });
    if (res.status >= 300) throw new Error(`seed failed: ${JSON.stringify(res.data)}`);
    ids.push(res.data.id);
  }
  return ids;
}

async function heartbeat(ids: string[]): Promise<void> {
  await Promise.all(
    ids.map((id) =>
      http.post(`/drivers/${id}/location`, {
        lat: CENTER.lat + (Math.random() - 0.5) * 0.006,
        lng: CENTER.lng + (Math.random() - 0.5) * 0.006,
      }),
    ),
  );
}

/**
 * Wait for the round to open, and get the AUTHORITATIVE list of who was offered.
 *
 * The first version of this polled the drivers' own inboxes and returned as soon
 * as any one of them had the offer -- which meant it sometimes "raced" a field of
 * one. Reading the ride's audit trail instead guarantees every offered driver is
 * in the starting line-up. A race script that can quietly race one contender is
 * worse than no race script at all.
 */
async function waitForOffer(rideId: string): Promise<{ round: number; offered: string[] }> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const [ride, events] = await Promise.all([
      http.get(`/rides/${rideId}`),
      http.get(`/rides/${rideId}/events`),
    ]);
    if (ride.data?.status === 'OFFERED') {
      const offered = ((events.data ?? []) as RideEvent[])
        .reverse()
        .find((e) => e.type === 'round.offered');
      if (offered && offered.payload.round === ride.data.round) {
        return { round: offered.payload.round, offered: offered.payload.drivers };
      }
    }
    await sleep(40);
  }
  throw new Error(`no offer opened for ride ${rideId} within 8s`);
}

async function main() {
  console.log(`base=${BASE} iterations=${ITERATIONS} drivers=${DRIVERS}\n`);
  await http.get('/health'); // warm the pool

  const driverIds = await seedDrivers(DRIVERS);
  console.log(`seeded ${driverIds.length} drivers\n`);

  let ok = 0;
  const failures: string[] = [];

  for (let i = 1; i <= ITERATIONS; i++) {
    await heartbeat(driverIds);

    const rideRes = await http.post('/rides', {
      riderId: `race-rider-${i}`,
      pickupLat: CENTER.lat,
      pickupLng: CENTER.lng,
    });
    const rideId: string = rideRes.data.id;

    const { round, offered } = await waitForOffer(rideId);

    // --- build every request, park it on the gate, then open the gate ---
    let open!: () => void;
    const gate = new Promise<void>((res) => (open = res));

    const attempts = offered.map((driverId) =>
      gate.then(() =>
        http
          .post(`/rides/${rideId}/accept`, { driverId, round })
          .then((r) => ({ driverId, status: r.status, body: r.data }))
          .catch((e: AxiosError) => ({
            driverId,
            status: e.response?.status ?? 0,
            body: e.response?.data,
          })),
      ),
    );

    await sleep(5); // let every promise reach the gate
    open();
    const results = await Promise.all(attempts);

    const winners = results.filter((r) => r.status === 200);
    const losers = results.filter((r) => r.status !== 200);

    // second opinion: ask Postgres, not the API
    const ride = await http.get(`/rides/${rideId}`);
    const assignedTo = ride.data?.assignment?.driverId ?? null;

    const pass =
      winners.length === 1 &&
      assignedTo === winners[0].driverId &&
      losers.every((l) => l.status === 409);

    if (pass) {
      ok++;
    } else {
      failures.push(
        `iteration ${i}: winners=${winners.length} db=${assignedTo} ` +
          `codes=${losers.map((l) => (l.body as any)?.code).join(',')}`,
      );
    }

    const reasons = losers
      .map((l) => (l.body as any)?.code ?? l.status)
      .join(', ');
    console.log(
      `[${String(i).padStart(3)}] contenders=${offered.length} ` +
        `winners=${winners.length} db=${assignedTo?.slice(0, 8) ?? '-'} ` +
        `losers=[${reasons}] ${pass ? 'PASS' : 'FAIL'}`,
    );

    // finish the trip so the winning driver is back in the supply pool
    if (winners.length === 1) {
      await http.post(`/rides/${rideId}/complete`).catch(() => undefined);
    }
  }

  console.log(`\n${ok}/${ITERATIONS} iterations passed`);
  if (failures.length) {
    console.error('\nFAILURES:');
    failures.forEach((f) => console.error('  ' + f));
    process.exit(1);
  }
  console.log('exactly one driver assigned, every time.');
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
