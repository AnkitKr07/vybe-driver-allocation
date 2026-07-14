# Design notes

Written for the reviewer. This is the reasoning behind the code, including the parts I'd defend and the parts I'd change.

---

## The problem, stated precisely

Two invariants have to hold under concurrency:

1. **One ride, one driver.** N drivers hold an offer. All of them tap accept. Exactly one is assigned.
2. **One driver, one ride.** A driver is offered two rides at once and accepts both. Only one sticks.

And one nasty edge: a driver's accept can arrive *at the same instant the offer times out*. Both events are "valid" from their own point of view. Something has to break the tie deterministically.

Everything below follows from those three sentences.

---

## Redis decides, Postgres remembers

Redis is single-threaded. A Lua script runs to completion with nothing interleaved. That makes it a genuine serialisation point — and the entire critical section for "did this driver win?" fits inside it.

So `accept.lua` reads the ride's status, the current round, the offer set, and the driver's busy flag, and either crowns the driver or rejects them, atomically. Of N drivers hitting `accept` in the same microsecond, exactly one comes out with `ok: true`.

Postgres then takes the durable write: an `assignments` row, the ride status, the driver status, in one transaction.

### Why not Redlock?

This is the obvious thing to reach for, and I think it's the wrong tool here.

Redlock is a distributed *mutual exclusion* protocol for guarding a resource that lives **outside** Redis. Its safety is also genuinely contested — Kleppmann's critique and antirez's reply are both worth reading, and the crux is that without fencing tokens a lock holder that pauses (GC, VM freeze) can wake up and act on a lease it no longer holds.

None of that applies here, because the resource I need to guard **is Redis state**. The whole check-then-set is one script. There is no window between "check" and "set" for anyone to slip through, and therefore nothing to lock. A Lua CAS is strictly stronger than a Redlock-guarded read-modify-write, and it's cheaper: no lock acquisition, no lease renewal, no fencing tokens, one round trip instead of three.

I'd reach for Redlock if the thing being mutated were a third-party API or a filesystem. Not for this.

### Why not just do it in Postgres?

You can: `SELECT ... FOR UPDATE` on the ride row, or lean on the unique index and let the losers take a `23505`. It's correct, and for a small fleet it would be fine.

I didn't, for two reasons. It puts a write-lock and a round trip to the primary on the hottest, most contended path in the system — at fan-out, that's N drivers × every ride serialising on one row. And the driver-side state (who is near, who is busy, who is fresh) already lives in Redis for the geo search, so the accept path would be straddling both stores anyway.

Postgres is still the arbiter of last resort — see below.

---

## The round token

This is the part I'm most pleased with, because it turns a timing problem into a data problem.

The ride hash carries a `round` counter. Every offer sent to a driver includes the round. Every `accept` must echo it back. `accept.lua` rejects any accept whose round doesn't match the live one.

The timeout job's only job is to **increment the round** (`expire-round.lua`), and it does so only if that exact round is still live.

So the two events that "race" — timeout fires, driver accepts — are no longer a race at all. They're two writes to the same key, serialised by Redis:

- accept lands first → ride is `ASSIGNED`, round unchanged; the timeout job runs, sees the status is no longer `OFFERED`, does nothing.
- timeout lands first → round becomes `R+1`; the accept arrives holding `R`, doesn't match, `409 OFFER_EXPIRED`.

No clock comparison. No grace window. No "is 40ms late still OK?" judgement call. The round *is* the answer.

**One thing I got wrong and fixed.** I originally checked the ride's *status* before the *round* in `accept.lua`. That works when the ride has already moved to round R+1 and is `OFFERED` again — but a late accept that lands while the ride is between rounds (`SEARCHING`) or after it gave up entirely (`TIMEOUT`) fell through to `RIDE_NOT_ACCEPTING`. True, but useless: the driver's actual problem is that their offer is stale, and they should be told so. The e2e test caught it. The round check now comes first, and `RIDE_NOT_ACCEPTING` is reserved for the case it's actually about — the rider cancelled while the round was still live.

---

## Postgres as the second line of defence

```sql
CREATE UNIQUE INDEX uq_assignments_ride       ON assignments ("rideId");
CREATE UNIQUE INDEX uq_active_ride_per_driver ON assignments ("driverId") WHERE "releasedAt" IS NULL;
```

Redis guarantees these at speed. Postgres guarantees them at rest.

If `accept.lua` ever has a bug — or someone deploys a version that talks to a flushed Redis — the second assignment hits a `23505` and the request fails closed. The alternative is a silent double-assignment, two drivers turning up, and an angry rider. I'll take the 409.

The partial index (`WHERE "releasedAt" IS NULL`) is what makes "a driver can have many past rides but only one live one" a database fact rather than an application convention.

That constraint firing is treated as an invariant violation, not an expected error: it's logged loudly, the Redis decision is rolled back, and the driver gets a 409. If it ever appears in the logs, something is badly wrong and I want to know immediately.

## The Redis→Postgres gap

Redis crowns the winner, then Postgres persists it. Those are two stores, so there's a window: what if Redis says yes and the durable write fails?

This is not 2PC and I'm not pretending it is. It's a **compensating transaction**: if the durable write fails for any reason other than a unique violation, `rollback-accept.lua` undoes the Redis decision (guarded so it can only ever roll back *its own* win), the ride goes back to `SEARCHING`, and a new allocation round is queued. The driver gets `DURABLE_WRITE_FAILED` and the ride gets re-offered.

The failure mode I'm accepting: a crash *between* the Lua CAS and the compensation leaves a ride `ASSIGNED` in Redis with no assignment row in Postgres. A reconciliation sweep would fix that; I didn't write one. See limitations.

---

## Timeouts: BullMQ, not keyspace notifications

The tempting trick is to `SETEX` an offer key and listen for the expiry event. I've seen this in production and it's a trap.

Redis keyspace notifications are fire-and-forget pub/sub. There is no delivery guarantee. If no subscriber is connected at the moment the key expires — a deploy, a network blip, a pod restart — **the event is gone**, and the ride hangs in `OFFERED` forever with no timeout to rescue it. Expiry is also lazy, so the event fires when Redis gets round to it, not when the TTL elapses.

BullMQ delayed jobs are durable, survive a restart, and retry. The queue gives at-least-once delivery, which means a timeout job can be delivered twice — and that's fine, because `expire-round.lua` is a no-op unless the round it names is still live. **Exactly-once comes from the CAS underneath, never from the queue.** That principle is why both job handlers are safe to run twice.

The TTL on the offers set is still there, but purely as a garbage-collection safety net, not as the mechanism.

---

## Idempotency, in two layers

They solve different problems and I'd want both.

**Transport level** — an `Idempotency-Key` header, claimed with `SET NX`, response cached for 24h. This is for the retried HTTP request: flaky mobile network, driver's phone resends, we must not execute twice.

**Semantic level** — inside `accept.lua`, the driver who *already won* re-accepting gets `{ ok: true, replay: true }` and a `200`, not a `409`. This is for the double-tap, and for the case where the driver's app retries with a *different* idempotency key. The winner asking again should never be told they lost.

That's also why `POST /rides/:id/accept` returns `200` rather than Nest's default `201`. A replay has to return the same status as the original call, and `201 Created` would be a lie the second time round.

---

## Geo search

`GEOSEARCH ... BYRADIUS ... ASC COUNT n` on a single `geo:drivers` sorted set, with the radius widening each round (2km → 4km → 6km).

Two filters on top of it, both of which exist because of failure modes that don't show up in a demo:

**Staleness.** A driver who closes the app without going offline stays in the geo index forever. Offering a ride to a ghost burns an entire round — eight seconds of a rider staring at a spinner. So every location ping is also a heartbeat, and anyone whose last ping is older than `DRIVER_STALE_AFTER_MS` is skipped and lazily evicted from the index. Lazy eviction rather than a reaper cron: it's one `ZREM` on a path we're already walking, and there's no separate thing to operate.

**Exclusion.** Drivers already offered this ride in an earlier round are held in a per-ride `excluded` set and not re-offered. Retrying against the same three drivers who already ignored you is not a retry.

A driver who is on a trip is not in the index at all — `accept.lua` removes them on assignment, and `complete` puts them back.

Redis GEO is good enough here and it's what the brief asked for. It's Euclidean-on-a-sphere, not road distance, so "nearest" means crow-flies nearest — a driver 500m away across a river is not actually near. In production you'd re-rank the geo candidates by ETA from a routing service. The geo query is the cheap coarse filter; ranking is a separate concern.

---

## What I deliberately did not build

Scope discipline on a six-hour brief matters more than surface area:

- **No CQRS, no hexagonal architecture, no repository abstraction over TypeORM.** This is one service with one job. Ceremony would obscure the part that's actually hard.
- **No auth.** The WebSocket takes `driverId` as a query param. In production that's a signed JWT, and the driver's identity comes from the token, not the request body. Deliberate omission, not an oversight.
- **No driver rejection endpoint.** A driver declining an offer should immediately free them for the next ride rather than making them wait out the TTL. Easy to add — a small Lua script that `SREM`s them from the offer set and re-runs the round if the set is empty — but it isn't on the critical path for the concurrency question.
- **No rate limiting, no tracing.** Both are load-bearing in production. Neither tells you anything about race conditions.

---

## Known limitations

**Redis Cluster.** `accept.lua` touches `ride:{id}` and `driver:{id}:ride`, which hash to different slots. That's fine on standalone Redis and it's what the compose file runs. On Cluster it would need hash tags to co-locate the keys, or the busy-check would have to move out of the script — which would reopen the race it exists to close. This is noted in `src/common/keys.ts` so whoever migrates finds it before production does.

**Rollback leaves the driver out of the geo index.** `rollback-accept.lua` frees the driver's busy flag but doesn't re-add them to `geo:drivers`, because the script doesn't have their coordinates. They reappear on their next location ping — a few seconds. Acceptable, but it's a hole.

**No reconciliation sweep.** A crash between the Lua CAS and the Postgres write leaves an orphaned `ASSIGNED` state in Redis. A periodic job comparing Redis ride state against `assignments` would close this. Not written.

**Single geo index.** One `geo:drivers` sorted set for the whole fleet. Fine to a few hundred thousand drivers; beyond that you'd shard by city or geohash prefix.

**The dispatcher is greedy, not optimal.** It offers to the nearest N. A real marketplace scores drivers on ETA, acceptance rate, and fairness, and solves a global assignment problem across all pending rides rather than first-come-first-served per ride. That is a different (and much larger) piece of work, and it sits *on top of* the primitive built here — the concurrency guarantee doesn't change, only the candidate ranking does.

---

## With more time

In roughly this order:

1. Reconciliation sweep for the Redis/Postgres gap.
2. Driver rejection endpoint, so a decline frees the driver instantly.
3. Replace the raw geo ranking with ETA-based ranking from a routing service.
4. Rider-facing WebSocket channel (right now the rider polls `GET /rides/:id`).
5. Metrics that would actually matter on call: time-to-assign p50/p99, offers per assignment, round-2/round-3 rate, `OFFER_EXPIRED` rate. That last one is the canary — a spike means the TTL is tuned wrong for real driver behaviour.
6. Load test the accept path properly. The race script proves correctness under contention; it does not tell you what happens at 5,000 accepts/sec.
