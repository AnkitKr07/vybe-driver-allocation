/**
 * Every Redis key the service touches, in one place.
 *
 * Note for a future cluster migration: `accept.lua` touches both ride:{id} and
 * driver:{id}:ride, which hash to different slots. On standalone Redis that is
 * fine. On Redis Cluster the accept path would need a co-located layout (hash
 * tags) or the driver-busy check would have to move out of the script.
 */
export const K = {
  driverGeo: 'geo:drivers',
  ride: (rideId: string) => `ride:${rideId}`,
  rideOffers: (rideId: string) => `ride:${rideId}:offers`,
  rideExcluded: (rideId: string) => `ride:${rideId}:excluded`,
  driverRide: (driverId: string) => `driver:${driverId}:ride`,
  driverSeen: (driverId: string) => `driver:${driverId}:seen`,
  driverInbox: (driverId: string) => `driver:${driverId}:inbox`,
  idempotency: (key: string) => `idem:${key}`,
} as const;
