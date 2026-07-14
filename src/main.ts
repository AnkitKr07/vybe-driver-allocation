import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/http-exception.filter';
import { RedisIoAdapter } from './realtime/redis-io.adapter';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: false });
  const cfg = app.get(ConfigService);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());

  const ioAdapter = new RedisIoAdapter(app, {
    host: cfg.getOrThrow<string>('app.redis.host'),
    port: cfg.getOrThrow<number>('app.redis.port'),
  });
  await ioAdapter.connectToRedis();
  app.useWebSocketAdapter(ioAdapter);

  app.enableShutdownHooks();

  const port = cfg.getOrThrow<number>('app.port');
  await app.listen(port, '0.0.0.0');
  new Logger('bootstrap').log(`listening on :${port}`);
}

void bootstrap();
