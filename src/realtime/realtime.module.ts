import { Module } from '@nestjs/common';
import { RealtimeGateway } from './realtime.gateway';
import { OfferNotifier } from './offer-notifier.service';

@Module({
  providers: [RealtimeGateway, OfferNotifier],
  exports: [OfferNotifier, RealtimeGateway],
})
export class RealtimeModule {}
