-- rollback-accept.lua
-- Compensating action. Redis is the fast arbiter but Postgres is the record of
-- truth; if the durable write fails after Redis has already crowned a winner we
-- must undo the Redis decision, otherwise the ride is stuck ASSIGNED with no
-- assignment row. Guarded so we can only ever roll back OUR OWN win.
--
-- KEYS[1] ride:{rideId}
-- KEYS[2] driver:{driverId}:ride
-- ARGV[1] driverId

local assigned = redis.call('HGET', KEYS[1], 'assigned_driver')
if assigned ~= ARGV[1] then
  return 0
end

redis.call('HSET', KEYS[1], 'status', 'SEARCHING')
redis.call('HDEL', KEYS[1], 'assigned_driver', 'assigned_at')
redis.call('DEL', KEYS[2])
return 1
