import { RideStatus, TERMINAL_STATES } from '../database/entities/ride.entity';

/**
 * One place that knows which transitions are legal. Every write to ride.status
 * goes through assertTransition, so an illegal move throws in development
 * instead of quietly corrupting a ride in production.
 *
 *   REQUESTED ──► SEARCHING ──► OFFERED ──► ASSIGNED        (terminal)
 *                    ▲             │
 *                    └─────────────┘  round expired, retry with a wider radius
 *                    │
 *                    ├──► TIMEOUT            (terminal) offered, nobody accepted
 *                    └──► NO_DRIVERS_FOUND   (terminal) nobody to offer to
 *
 *   any non-terminal ──► CANCELLED (terminal)
 */
const ALLOWED: Record<RideStatus, RideStatus[]> = {
  REQUESTED: ['SEARCHING', 'OFFERED', 'NO_DRIVERS_FOUND', 'CANCELLED'],
  SEARCHING: ['OFFERED', 'TIMEOUT', 'NO_DRIVERS_FOUND', 'CANCELLED'],
  OFFERED: ['ASSIGNED', 'SEARCHING', 'TIMEOUT', 'CANCELLED'],
  ASSIGNED: [],
  TIMEOUT: [],
  NO_DRIVERS_FOUND: [],
  CANCELLED: [],
};

export class IllegalTransitionError extends Error {
  constructor(from: RideStatus, to: RideStatus) {
    super(`illegal ride transition ${from} -> ${to}`);
  }
}

export const isTerminal = (s: RideStatus): boolean => TERMINAL_STATES.includes(s);

export const canTransition = (from: RideStatus, to: RideStatus): boolean =>
  ALLOWED[from].includes(to);

export function assertTransition(from: RideStatus, to: RideStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}
