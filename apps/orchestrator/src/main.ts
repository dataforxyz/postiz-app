import { initializeSentry } from '@gitroom/nestjs-libraries/sentry/initialize.sentry';
initializeSentry('orchestrator', true);
import 'source-map-support/register';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
dayjs.extend(utc);

import { AppModule } from '@gitroom/orchestrator/app.module';
import { startOrchestrator } from './bootstrap';
import * as dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');

void startOrchestrator(AppModule, process.env.ORCHESTRATOR_PORT || 3002);
