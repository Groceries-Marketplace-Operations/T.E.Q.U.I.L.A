import { OpenCrPrismaService, PrismaService } from '../prisma/prisma.service';
import { Module } from '@nestjs/common';
import { CompletionRateController } from './completion-rate.controller';
import { CompletionRateService } from './completion-rate.service';
import { StoreCrService } from './store-cr.service';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from '../prisma/prisma.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { ConfigModule } from '@nestjs/config';
import { AutoTurnOffController } from './auto-turn-off.controller';
import { AutoTurnOffService } from './auto-turn-off.service';
import { AutoTurnOffCoordinator } from './auto-turn-off.processor';
import { AutoTurnOffShopProcessor } from './auto-turn-off-shop.processor';
import { AutoTurnOffScheduler } from './auto-turn-off.scheduler';
import {
  AutoTurnOffMexicoProcessor,
  AutoTurnOffColombiaProcessor,
  AutoTurnOffCostaRicaProcessor,
} from './auto-turn-off-country.processors';
import { CatalogModule } from '../catalog/catalog.module';
import { AutoFetchController } from './auto-fetch.controller';
import { AutoFetchService } from './auto-fetch.service';
import { AutoFetchScheduler } from './auto-fetch.scheduler';
import { AutoFetchProcessor } from './auto-fetch.processor';
import { StoreEmergencyController } from './store-emergency.controller';
import { StoreEmergencyService } from './store-emergency.service';
import { StoreEmergencyProcessor } from './store-emergency.processor';
import { StoreEmergencyScheduler } from './store-emergency.scheduler';
import { ForcedOpenController } from './forced-open.controller';
import { ForcedOpenService } from './forced-open.service';
import { ForcedOpenProcessor } from './forced-open.processor';
import { AutoOpenPoolsController } from './auto-open-pools.controller';
import { AutoOpenPoolsService } from './auto-open-pools.service';
import { StoreMonitorService } from './store-monitor.service';
import { StoreMonitorReadings } from './store-monitor-readings';
import { StoreMonitorScheduler } from './store-monitor.scheduler';
import { AutoOpenVerificationProcessor } from './auto-open-verification.processor';
import { AutoOpenOxxoProcessor } from './auto-open-oxxo.processor';
import { OXXO_QUEUE } from './auto-open-scope';
import { AutoOpenProcessor } from './auto-open.processor';
import { AutoOpenRecoveryService } from './auto-open-recovery.service';
import { AutoOpenScheduler } from './auto-open.scheduler';
import { AutoOpenSelectionService } from './auto-open-selection.service';
import { StoreOpeningGuardService } from './store-opening-guard.service';
import { NetoAutomationController } from './neto-automation.controller';
import { NetoAutomationService } from './neto-automation.service';

@Module({
  imports: [
    BullModule.registerQueue({ name: 'auto-turn-off-MX' }),
    BullModule.registerQueue({ name: 'auto-turn-off-CO' }),
    BullModule.registerQueue({ name: 'auto-turn-off-CR' }),
    BullModule.registerQueue({ name: 'auto-turn-off-shop' }),
    BullModule.registerQueue({ name: 'auto-fetch' }),
    BullModule.registerQueue({ name: 'store-emergency' }),
    BullModule.registerQueue({ name: 'forced-open' }),
    BullModule.registerQueue({ name: 'auto-open' }, { name: OXXO_QUEUE }, { name: 'auto-open-verification' }),
    BullModule.registerQueue({ name: 'store-monitor' }),
    PrismaModule,
    WebhooksModule,
    ConfigModule,
    CatalogModule,
  ],
  controllers: [CompletionRateController, AutoTurnOffController, AutoFetchController, StoreEmergencyController, ForcedOpenController, AutoOpenPoolsController, NetoAutomationController],
  providers: [
    { provide: PrismaService, useExisting: OpenCrPrismaService },
    StoreCrService,
    CompletionRateService,
    AutoTurnOffService,
    AutoTurnOffCoordinator,
    AutoTurnOffMexicoProcessor,
    AutoTurnOffColombiaProcessor,
    AutoTurnOffCostaRicaProcessor,
    AutoTurnOffShopProcessor,
    AutoTurnOffScheduler,
    AutoFetchService,
    AutoFetchScheduler,
    AutoFetchProcessor,
    StoreEmergencyService,
    StoreEmergencyProcessor,
    StoreEmergencyScheduler,
    StoreOpeningGuardService,
    ForcedOpenService,
    ForcedOpenProcessor,
    AutoOpenPoolsService,
    StoreMonitorService,
    StoreMonitorReadings,
    StoreMonitorScheduler,
    AutoOpenSelectionService,
    AutoOpenProcessor,
    AutoOpenOxxoProcessor,
    AutoOpenVerificationProcessor,
    AutoOpenRecoveryService,
    AutoOpenScheduler,
    NetoAutomationService,
  ],
  exports: [StoreOpeningGuardService],
})
export class IntegrationsModule {}
