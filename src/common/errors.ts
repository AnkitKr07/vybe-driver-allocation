import { ConflictException, HttpException, HttpStatus } from '@nestjs/common';

/**
 * Stable machine-readable codes. Clients (and the concurrency test) branch on
 * `code`, never on the human message.
 */
export type AllocationErrorCode =
  | 'RIDE_NOT_FOUND'
  | 'ALREADY_ASSIGNED'
  | 'OFFER_EXPIRED'
  | 'NOT_OFFERED'
  | 'DRIVER_BUSY'
  | 'RIDE_NOT_ACCEPTING'
  | 'ROUND_CONFLICT'
  | 'NOT_SEARCHABLE'
  | 'IDEMPOTENT_REPLAY_IN_FLIGHT'
  | 'DURABLE_WRITE_FAILED';

export class AllocationError extends HttpException {
  constructor(
    readonly code: AllocationErrorCode,
    message: string,
    status: HttpStatus = HttpStatus.CONFLICT,
    readonly details: Record<string, unknown> = {},
  ) {
    super({ code, message, ...details }, status);
  }
}

export const conflict = (
  code: AllocationErrorCode,
  message: string,
  details: Record<string, unknown> = {},
) => new AllocationError(code, message, HttpStatus.CONFLICT, details);

export const notFound = (message: string) =>
  new AllocationError('RIDE_NOT_FOUND', message, HttpStatus.NOT_FOUND);

export { ConflictException };
