# Real-Time Driver Allocation

A rider requests a ride. The service finds nearby drivers, offers the ride to several of them at once, and assigns it to whoever accepts first. If nobody accepts in time it widens the search and tries the next set. Exactly one driver ends up assigned — always.

The interesting part of this problem is not the CRUD. It is that N drivers can hit `accept` in the same millisecond, and a driver can hit `accept` at the exact moment the offer times out. Both of those are solved here with a Redis Lua compare-and-set plus a round token, and both are covered by a test you can run.

If you only read one other file, read [`docs/writeup.md`](docs/writeup.md) — it explains why the design is the way it is, and what I'd do differently with more time.

---

## Quickstart

Requires Docker (and Node 22 if you want to run the seed/race scripts on the host).

```bash
cp .env.example .env
docker compose up -d --build      # postgres + redis + api, migrations run on boot
curl localhost:3000/health        # {"status":"ok","postgres":"up","redis":"up"}

npm ci
npm run seed                      # 10 drivers online around Koramangala, heartbeating
```

Then, in another terminal, the proof:

```bash
npm run race                      # standalone concurrency proof
npm run test                      # the same thing as a jest suite, plus timeout + idempotency
```

## Stack

| | |
|---|---|
| API | NestJS 10 (TypeScript) |
| Durable state | PostgreSQL 16 (TypeORM, migrations, no `synchronize`) |
| Hot state, geo, arbitration | Redis 7 (`GEOSEARCH`, Lua) |
| Timeouts / retries | BullMQ delayed jobs |
| Driver notification | Socket.IO (`/drivers` namespace) + a Redis-backed offer inbox |

---

## How it works

```
  POST /rides
       │
       ▼
  ┌──────────┐   queue job
  │REQUESTED │──────────────┐
  └──────────┘              ▼
                    ┌───────────────┐   GEOSEARCH within radius,
                    │   SEARCHING   │   skip stale + already-offered drivers
                    └───────┬───────┘
                            │ offer-round.lua  (CAS on round)
                            ▼
                    ┌───────────────┐
        ┌───────────│    OFFERED    │  N drivers hold the offer, round = R
        │           └───────┬───────┘
        │                   │
        │  accept.lua       │  expire-round.lua fires after OFFER_TTL_MS,
        │  (atomic CAS)     │  bumps round to R+1 -- only if round is still R
        │                   │
        ▼                   ▼
  ┌───────────┐     round R+1 <= MAX_ROUNDS ? back to SEARCHING (wider radius)
  │ ASSIGNED  │                            : TIMEOUT
  └───────────┘
     terminal        NO_DRIVERS_FOUND if the very first search came back empty
                     CANCELLED        if the rider bails
```

**Redis is the arbiter. Postgres is the truth.** The winner is decided by a Lua script — one round trip, no locks — and then written durably. If the durable write fails, the Redis decision is rolled back and the ride goes back into allocation.

**The round token is the whole trick.** Every offer carries a round number; every accept must echo it back. The timeout increments the round. So an accept that lands microseconds after the timeout fires arrives holding round `R` when the ride is on round `R+1`, and is rejected with `OFFER_EXPIRED`. No clock comparison, no grace window, no ambiguity.

The three Lua scripts are the core of the submission and are heavily commented:

- [`src/redis/lua/accept.lua`](src/redis/lua/accept.lua) — the contended path
- [`src/redis/lua/offer-round.lua`](src/redis/lua/offer-round.lua) — opening a round
- [`src/redis/lua/expire-round.lua`](src/redis/lua/expire-round.lua) — the timeout

And the second line of defence, in [the migration](src/database/migrations/1730000000000-init.ts):

```sql
CREATE UNIQUE INDEX uq_assignments_ride        ON assignments ("rideId");
CREATE UNIQUE INDEX uq_active_ride_per_driver  ON assignments ("driverId") WHERE "releasedAt" IS NULL;
```

Redis enforces this at speed. Postgres enforces it at rest. If the Lua ever has a bug, we get a loud `23505` and fail closed rather than silently double-assigning a driver.

---

## Ride states

| State | Meaning |
|---|---|
| `REQUESTED` | accepted by the API, allocation queued |
| `SEARCHING` | between rounds |
| `OFFERED` | a round is live, N drivers are holding the offer |
| `ASSIGNED` | terminal — exactly one driver won |
| `TIMEOUT` | terminal — drivers were offered, nobody took it |
| `NO_DRIVERS_FOUND` | terminal — the first search found nobody |
| `CANCELLED` | terminal — rider pulled out |

`NO_DRIVERS_FOUND` and `TIMEOUT` are split on purpose. "There is no supply here" and "there is supply and it's ignoring you" are different problems and you want to tell them apart on a dashboard. Transitions are enforced in [`ride-state-machine.ts`](src/rides/ride-state-machine.ts).

---

## API

| | |
|---|---|
| `GET /health` | postgres + redis liveness |
| `POST /drivers` | register a driver |
| `POST /drivers/:id/location` | position ping + heartbeat (call every few seconds) |
| `POST /drivers/:id/status` | go `OFFLINE` / `AVAILABLE` |
| `GET /drivers/:id/offers` | offers this driver is holding (polling mirror of the WebSocket) |
| `POST /rides` | request a ride — returns immediately, allocation runs on the queue |
| `GET /rides/:id` | ride + assignment |
| `GET /rides/:id/events` | append-only audit trail |
| `POST /rides/:id/accept` | **the contended endpoint** |
| `POST /rides/:id/complete` | end the trip, return the driver to the pool |
| `POST /rides/:id/cancel` | rider cancels |

`POST /rides` and `POST /rides/:id/accept` honour an `Idempotency-Key` header.

Postman collection: [`docs/vybe.postman_collection.json`](docs/vybe.postman_collection.json).

### Walkthrough

Register three drivers around the pickup point:

```bash
curl -s -XPOST localhost:3000/drivers -H 'content-type: application/json' \
  -d '{"name":"Asha","lat":12.9360,"lng":77.6250}'
# {"id":"d3b9565f-...","name":"Asha","status":"AVAILABLE",...}
```

Request a ride:

```bash
curl -s -XPOST localhost:3000/rides -H 'content-type: application/json' \
  -d '{"riderId":"rider-1","pickupLat":12.9352,"pickupLng":77.6245}'
# {"id":"e43305f7-...","status":"REQUESTED","round":0,...}
```

Within a few hundred ms the round opens and the drivers are holding an offer:

```bash
curl -s localhost:3000/drivers/$DRIVER/offers
```
```json
[{
  "type": "ride.offered",
  "rideId": "e43305f7-b4d0-440b-b10f-e93df05deec1",
  "round": 1,
  "pickup": { "lat": 12.9352, "lng": 77.6245 },
  "distanceKm": 0.104,
  "expiresAt": 1784049242907
}]
```

Two of them accept at the same instant. One wins:

```bash
curl -XPOST localhost:3000/rides/$RIDE/accept -H 'content-type: application/json' \
  -d "{\"driverId\":\"$D1\",\"round\":1}" &
curl -XPOST localhost:3000/rides/$RIDE/accept -H 'content-type: application/json' \
  -d "{\"driverId\":\"$D2\",\"round\":1}" &
```
```
200 {"rideId":"e43305f7-...","driverId":"d3b9565f-...","status":"ASSIGNED","replay":false}
409 {"code":"ALREADY_ASSIGNED","message":"This ride was already assigned to another driver",
     "winner":"d3b9565f-..."}
```

The loser gets a machine-readable code telling it exactly why it lost. The full list is in [`src/common/errors.ts`](src/common/errors.ts): `ALREADY_ASSIGNED`, `OFFER_EXPIRED`, `NOT_OFFERED`, `DRIVER_BUSY`, `RIDE_NOT_ACCEPTING`.

And the audit trail explains what happened, which is how you debug a race after the fact:

```bash
curl -s localhost:3000/rides/$RIDE/events
```
```
ride.requested   {"lat": 12.9352, "lng": 77.6245, "riderId": "rider-1"}
round.offered    {"round": 1, "radiusKm": 2, "drivers": ["b66c31ba...", "d3b9565f...", "716eaf5b..."]}
accept.rejected  {"round": 1, "reason": "ALREADY_ASSIGNED", "driverId": "b66c31ba..."}
ride.assigned    {"round": 1, "driverId": "d3b9565f..."}
```

### WebSocket

Drivers connect to `ws://localhost:3000/drivers?driverId=<uuid>` and receive `ride.offered`, `ride.offer_closed`, `ride.assigned`. A Redis pub/sub adapter is wired in, so emits work across horizontally scaled API replicas rather than only reaching sockets held by the instance that ran the emit.

The Redis offer inbox behind `GET /drivers/:id/offers` is not a demo shim. A WebSocket emit is fire-and-forget: if a driver's phone is mid-reconnect when the offer goes out, the push is simply lost. Persisting the offer lets the app reconcile on reconnect. It also happens to make the whole flow testable with curl.

---

## Proving it

The requirement is to *see* how the race is handled, not just the end result. So there are two runnable proofs.

### `npm run race`

Creates a ride, waits for the round to open, then releases every offered driver's `accept` at the same instant — and checks that exactly one of them won, **in the API response and independently in Postgres**.

```
$ ITERATIONS=12 DRIVERS=6 npm run race

seeded 6 drivers

[  1] contenders=3 winners=1 db=83712c3a losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[  2] contenders=3 winners=1 db=3a91610c losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[  3] contenders=3 winners=1 db=83712c3a losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[  4] contenders=3 winners=1 db=83712c3a losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[  5] contenders=3 winners=1 db=50270ccc losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[  6] contenders=3 winners=1 db=45814464 losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[  7] contenders=3 winners=1 db=83712c3a losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[  8] contenders=3 winners=1 db=23a07cb9 losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[  9] contenders=3 winners=1 db=b89122f2 losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[ 10] contenders=3 winners=1 db=45814464 losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[ 11] contenders=3 winners=1 db=83712c3a losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS
[ 12] contenders=3 winners=1 db=3a91610c losers=[ALREADY_ASSIGNED, ALREADY_ASSIGNED] PASS

12/12 iterations passed
exactly one driver assigned, every time.
```

The barrier in that script matters. `Promise.all([...requests])` *looks* concurrent, but the requests are constructed and dispatched one at a time and TCP setup alone can space them out by more than the entire critical section — so the "race" never actually happens and the test passes for the wrong reason. Instead: connections are pre-warmed with a keep-alive agent, every request is fully built and parked on one shared promise, and then the gate opens.

### `npm run test`

```
PASS test/concurrency.e2e-spec.ts (18.273 s)
  concurrency: only one driver can be assigned to a ride
    ✓ survives 25 rounds of simultaneous accepts (3444 ms)
    ✓ is idempotent: the winner re-accepting gets the same answer, not an error (112 ms)
    ✓ rejects an accept that lands just after the round times out (9619 ms)
    ✓ never double-books a driver across simultaneous rides (551 ms)

Tests:       4 passed, 4 total
```

- **simultaneous accepts** — 25 iterations; exactly one winner each time; every loser gets a 409 with a code we designed for; Postgres agrees.
- **idempotency** — the winning driver re-accepting gets `200 {"replay": true}`, not a 409 and not a second row.
- **late accept** — nobody accepts, the round times out, then a driver accepts holding the stale round → `409 OFFER_EXPIRED`, and the ride is uncorrupted and still allocatable. This is the edge case the brief calls out.
- **no double-booking** — 10 rides fired at once against a pool of 5 drivers; no ride assigned twice, no driver assigned twice.

---

## Configuration

| Variable | Default | |
|---|---|---|
| `OFFER_TTL_MS` | `8000` | how long a driver has to accept before the round expires |
| `MAX_ROUNDS` | `3` | rounds before we give up on the ride |
| `DRIVERS_PER_ROUND` | `3` | fan-out per round |
| `SEARCH_RADIUS_KM` | `2` | round 1 radius; each retry widens by this again (2km → 4km → 6km) |
| `DRIVER_STALE_AFTER_MS` | `30000` | a driver who stopped pinging is not dispatchable |

`DRIVER_STALE_AFTER_MS` exists because a driver who closes the app without going offline stays in the geo index forever. Dispatching to them burns an entire round. Anyone whose last ping is older than this is skipped and lazily evicted from the index.

## Local development (without Docker for the app)

```bash
docker compose up -d postgres redis
npm ci
npm run migration:run
npm run start:dev
```

## Layout

```
src/
  redis/lua/         accept.lua, offer-round.lua, expire-round.lua, rollback-accept.lua
  rides/             allocation.service.ts  <- the orchestration
                     ride-state-machine.ts
  drivers/           geo search, staleness eviction, offer inbox
  realtime/          socket.io gateway + redis adapter
  database/          entities, migration (incl. the unique indexes)
  common/            idempotency interceptor, error codes
scripts/race.ts      standalone concurrency proof
test/                the same, as a jest suite
docs/writeup.md      why it's built this way, and what I'd change
```
