# Architecture


## Components

```mermaid
flowchart TB
    Rider[Rider app]
    DriverApp[Driver app]

    subgraph API["NestJS API (n replicas)"]
        Rides[RidesController]
        Drivers[DriversController]
        Alloc[AllocationService]
        WS[Socket.IO gateway /drivers]
        Worker[BullMQ worker: run-round / expire-round]
    end

    subgraph Redis["Redis 7"]
        Geo[("geo:drivers  ZSET")]
        RideHash[("ride:{id}  status, round, assigned_driver")]
        Offers[("ride:{id}:offers / :excluded")]
        Busy[("driver:{id}:ride  busy flag")]
        Queue[("BullMQ queues")]
        Lua{{"Lua: accept / offer-round / expire-round"}}
    end

    subgraph PG["PostgreSQL 16"]
        Trides[(rides)]
        Tassign[("assignments\nUNIQUE rideId\nUNIQUE driverId WHERE releasedAt IS NULL")]
        Tevents[(ride_events)]
    end

    Rider -->|POST /rides| Rides
    Rides --> Alloc
    Alloc -->|enqueue| Queue
    Queue --> Worker
    Worker -->|GEOSEARCH| Geo
    Worker -->|offer-round.lua| Lua
    Worker -->|delayed expire job| Queue
    Lua --- RideHash
    Lua --- Offers
    Lua --- Busy
    Lua --- Geo

    Alloc -->|push offer| WS
    WS -->|ride.offered| DriverApp
    DriverApp -->|POST /rides/:id/accept| Rides
    Rides -->|accept.lua CAS| Lua
    Alloc -->|durable write| Tassign
    Alloc --> Trides
    Alloc --> Tevents
```

## The contended path

```mermaid
sequenceDiagram
    participant D1 as Driver A
    participant D2 as Driver B
    participant API
    participant R as Redis (single-threaded)
    participant PG as Postgres

    Note over D1,D2: Both hold the offer for round 1

    par Simultaneous requests
        D1->>API: POST /accept {round: 1}
        D2->>API: POST /accept {round: 1}
    end

    API->>R: accept.lua (A)
    API->>R: accept.lua (B)

    Note over R: Scripts are serialised; whichever lands first wins.

    R-->>API: A: OK, ASSIGNED
    R-->>API: B: ALREADY_ASSIGNED

    API->>PG: INSERT assignment (A) [UNIQUE rideId]
    PG-->>API: OK

    API-->>D1: 200 {status: ASSIGNED}
    API-->>D2: 409 {code: ALREADY_ASSIGNED}
```

## The timeout race

```mermaid
sequenceDiagram
    participant D as Driver
    participant Q as BullMQ (delayed)
    participant R as Redis

    Note over R: ride: status=OFFERED, round=1

    Q->>R: expire-round.lua(round=1)
    Note over R: status still OFFERED and round==1<br/>-> status=SEARCHING, round=2

    D->>R: accept.lua {round: 1}
    Note over R: current round is 2, not 1
    R-->>D: 409 OFFER_EXPIRED

    Note over D,R: the reverse order works too:<br/>if accept lands first, status=ASSIGNED and<br/>expire-round.lua becomes a no-op
```
