-- accept.lua
-- The whole point of this project. Redis executes a script as a single
-- indivisible unit, so this entire check-then-set sequence is atomic against
-- every other accept for the same ride. No lock, no lease, no fencing token --
-- just a compare-and-set on state that already lives inside Redis.
--
-- KEYS[1] ride:{rideId}            hash
-- KEYS[2] ride:{rideId}:offers     set of drivers offered in the current round
-- KEYS[3] driver:{driverId}:ride   string; existence means the driver is busy
-- KEYS[4] geo:drivers              geo index of assignable drivers
--
-- ARGV[1] driverId
-- ARGV[2] round      echoed back from the offer the driver received
-- ARGV[3] nowMs
-- ARGV[4] rideId

local status   = redis.call('HGET', KEYS[1], 'status')
local assigned = redis.call('HGET', KEYS[1], 'assigned_driver')

if not status then
  return cjson.encode({ ok = false, reason = 'RIDE_NOT_FOUND' })
end

-- Idempotency, layer 2: the driver who already won is replaying (client retry,
-- double-tap, at-least-once delivery). Same answer, not an error.
if status == 'ASSIGNED' and assigned == ARGV[1] then
  return cjson.encode({ ok = true, replay = true, driverId = assigned })
end

-- Someone else got there first. This is the branch every loser takes.
if status == 'ASSIGNED' then
  return cjson.encode({ ok = false, reason = 'ALREADY_ASSIGNED', winner = assigned })
end

-- The "driver accepts just after the timeout fires" case. The timeout job
-- increments the round, so a late accept arrives carrying a stale round number
-- and is rejected here. No clock comparison, no grace window.
--
-- This check deliberately comes BEFORE the status check. A late accept can land
-- while the ride is OFFERED (round N+1 already open), SEARCHING (between rounds)
-- or even TIMEOUT (we gave up entirely) -- and in every one of those cases the
-- honest answer to the driver is the same: the offer you are holding is stale.
-- Ordering these the other way round -- which is how I first wrote it -- reports
-- a mid-search late accept as RIDE_NOT_ACCEPTING, which is true but useless.
local currentRound = redis.call('HGET', KEYS[1], 'round')
if currentRound ~= ARGV[2] then
  return cjson.encode({ ok = false, reason = 'OFFER_EXPIRED', currentRound = currentRound })
end

-- Round is current but the ride is not taking offers: it was cancelled by the
-- rider while this round was still live.
if status ~= 'OFFERED' then
  return cjson.encode({ ok = false, reason = 'RIDE_NOT_ACCEPTING', status = status })
end

-- A driver may only accept a ride they were actually offered in this round.
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 0 then
  return cjson.encode({ ok = false, reason = 'NOT_OFFERED' })
end

-- And they must not already be on another trip. Two rides fanning out to the
-- same driver at the same instant both land here; only one gets past.
if redis.call('EXISTS', KEYS[3]) == 1 then
  return cjson.encode({ ok = false, reason = 'DRIVER_BUSY' })
end

redis.call('HSET', KEYS[1],
  'status', 'ASSIGNED',
  'assigned_driver', ARGV[1],
  'assigned_at', ARGV[3])
redis.call('SET', KEYS[3], ARGV[4])
redis.call('ZREM', KEYS[4], ARGV[1])   -- take the driver out of the discovery index
redis.call('DEL', KEYS[2])             -- nobody else can win this round now

return cjson.encode({ ok = true, replay = false, driverId = ARGV[1] })
