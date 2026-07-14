import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import {
  ALLOCATION_QUEUE,
  AllocationService,
  JOB_EXPIRE_ROUND,
  JOB_RUN_ROUND,
} from './allocation.service';

/**
 * Both handlers are safe to run twice. BullMQ gives at-least-once delivery, so
 * "exactly once" has to come from the Lua CAS underneath, not from the queue.
 */
@Processor(ALLOCATION_QUEUE, { concurrency: 20 })
export class AllocationProcessor extends WorkerHost {
  private readonly logger = new Logger(AllocationProcessor.name);

  constructor(private readonly allocation: AllocationService) {
    super();
  }

  async process(job: Job<{ rideId: string; round?: number }>): Promise<void> {
    switch (job.name) {
      case JOB_RUN_ROUND:
        await this.allocation.runRound(job.data.rideId);
        return;
      case JOB_EXPIRE_ROUND:
        await this.allocation.expireRound(job.data.rideId, job.data.round!);
        return;
      default:
        this.logger.warn(`unknown job ${job.name}`);
    }
  }
}
