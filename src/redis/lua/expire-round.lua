-- expire-round.lua
-- Fired by a delayed BullMQ job OFFER_TTL_MS after a round opens.
-- Advances the round ONLY if that exact round is still the live one -- which is
-- what makes the timeout and a simultaneous accept mutually exclusive.
--
-- KEYS[1] ride:{rideId}          hash
-- KEYS[2] ride:{rideId}:offers   set
-- ARGV[1] round the job was scheduled for

local status = redis.call('HGET', KEYS[1], 'status')
local round  = redis.call('HGET', KEYS[1], 'round')

if not status then return 0 end

-- Accepted, cancelled, or already advanced by another delivery of this job.
if status ~= 'OFFERED' or round ~= ARGV[1] then
  return 0
end

redis.call('HSET', KEYS[1], 'status', 'SEARCHING', 'round', tonumber(round) + 1)
redis.call('DEL', KEYS[2])
return 1
