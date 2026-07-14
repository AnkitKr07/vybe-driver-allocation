import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';

/**
 * Drivers connect to /drivers?driverId=<uuid> and are put in a room named after
 * themselves. Dispatch then emits to `driver:<id>` without knowing or caring
 * which API instance holds that socket -- the Redis adapter (wired up in
 * main.ts) fans the emit out across the cluster.
 *
 * Auth is a query param here. In production this is a signed JWT; that is a
 * deliberate omission, not an oversight -- see the write-up.
 */
@WebSocketGateway({ namespace: '/drivers', cors: { origin: '*' } })
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  server!: Server;

  handleConnection(client: Socket) {
    const driverId = client.handshake.query.driverId;
    if (typeof driverId !== 'string' || driverId.length === 0) {
      client.disconnect(true);
      return;
    }
    void client.join(`driver:${driverId}`);
    client.emit('connected', { driverId });
    this.logger.debug(`driver ${driverId} connected (${client.id})`);
  }

  handleDisconnect(client: Socket) {
    this.logger.debug(`socket ${client.id} disconnected`);
  }

  emitToDriver(driverId: string, event: string, payload: unknown): void {
    this.server?.to(`driver:${driverId}`).emit(event, payload);
  }

  emitToRider(riderId: string, event: string, payload: unknown): void {
    this.server?.to(`rider:${riderId}`).emit(event, payload);
  }
}
