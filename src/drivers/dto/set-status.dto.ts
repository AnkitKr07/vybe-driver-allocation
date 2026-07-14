import { IsIn } from 'class-validator';

export class SetStatusDto {
  @IsIn(['OFFLINE', 'AVAILABLE'])
  status!: 'OFFLINE' | 'AVAILABLE';
}
