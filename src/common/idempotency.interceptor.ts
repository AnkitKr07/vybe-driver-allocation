import {
  CallHandler,
  ExecutionContext,
  HttpStatus,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, from, of, switchMap } from 'rxjs';
import { tap } from 'rxjs/operators';
import { Request } from 'express';
import { RedisService } from '../redis/redis.service';
import { K } from './keys';
import { AllocationError } from './errors';

const TTL_SECONDS = 24 * 60 * 60;
const IN_FLIGHT = '__in_flight__';

/**
 * Idempotency layer 1: transport-level.
 *
 * Any request carrying an `Idempotency-Key` header is executed at most once.
 * The first caller claims the key with SET NX; concurrent duplicates get a 409
 * rather than a second execution; later replays get the cached response body
 * verbatim.
 *
 * This is deliberately separate from the semantic idempotency inside accept.lua
 * (where the winning driver re-accepting gets the same 200). Layer 1 protects
 * against retried HTTP; layer 2 protects against a driver's app firing accept
 * twice with different keys.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(private readonly redis: RedisService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request>();
    const header = req.headers['idempotency-key'];
    const key = Array.isArray(header) ? header[0] : header;

    if (!key) return next.handle();

    const redisKey = K.idempotency(`${req.method}:${req.path}:${key}`);

    return from(this.claim(redisKey)).pipe(
      switchMap((existing) => {
        if (existing === null) {
          // We own the key. Run the handler and cache whatever it returns.
          return next.handle().pipe(
            tap({
              next: (body) => void this.store(redisKey, body),
              // On failure, release the key so a retry can actually retry.
              error: () => void this.redis.client.del(redisKey),
            }),
          );
        }
        if (existing === IN_FLIGHT) {
          throw new AllocationError(
            'IDEMPOTENT_REPLAY_IN_FLIGHT',
            'A request with this Idempotency-Key is still in flight',
            HttpStatus.CONFLICT,
          );
        }
        return of(JSON.parse(existing));
      }),
    );
  }

  /** Returns null if we claimed the key, otherwise the stored value. */
  private async claim(redisKey: string): Promise<string | null> {
    const ok = await this.redis.client.set(
      redisKey,
      IN_FLIGHT,
      'EX',
      TTL_SECONDS,
      'NX',
    );
    if (ok === 'OK') return null;
    return this.redis.client.get(redisKey);
  }

  private async store(redisKey: string, body: unknown): Promise<void> {
    await this.redis.client.set(
      redisKey,
      JSON.stringify(body ?? null),
      'EX',
      TTL_SECONDS,
    );
  }
}
