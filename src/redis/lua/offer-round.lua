-- offer-round.lua
-- Publishes a new offer round for a ride. Atomic, so two workers picking up the
-- same allocation job can never open two competing rounds for one ride.
--
-- KEYS[1] ride:{rideId}            hash  { status, round, assigned_driver, ... }
-- KEYS[2] ride:{rideId}:offers     set   drivers offered in the CURRENT round
-- KEYS[3] ride:{rideId}:excluded   set   every driver ever offered this ride
--
-- ARGV[1] expectedRound    the round we read before running the geo search (CAS guard)
-- ARGV[2] newRound         expectedRound + 1
-- ARGV[3] offerTtlSeconds  safety TTL on the offers set
-- ARGV[4] excludedTtlSec
-- ARGV[5..] driverIds

local status = redis.call('HGET', KEYS[1], 'status')
if not status then
  return cjson.encode({ ok = false, reason = 'RIDE_NOT_FOUND' })
end

-- Only a ride that is still looking may be offered.
if status ~= 'REQUESTED' and status ~= 'SEARCHING' then
  return cjson.encode({ ok = false, reason = 'NOT_SEARCHABLE', status = status })
end

-- CAS on the round: if anything moved the ride forward between our geo search
-- and this call (a timeout firing, a job delivered twice), bail out rather than
-- opening a second live round.
local round = redis.call('HGET', KEYS[1], 'round')
if round ~= ARGV[1] then
  return cjson.encode({ ok = false, reason = 'ROUND_CONFLICT', round = round })
end

redis.call('DEL', KEYS[2])
for i = 5, #ARGV do
  redis.call('SADD', KEYS[2], ARGV[i])
  redis.call('SADD', KEYS[3], ARGV[i])
end
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3]))
redis.call('EXPIRE', KEYS[3], tonumber(ARGV[4]))
redis.call('HSET', KEYS[1], 'status', 'OFFERED', 'round', ARGV[2])

return cjson.encode({ ok = true, round = tonumber(ARGV[2]) })
