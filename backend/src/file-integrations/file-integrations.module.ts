import { useJobsPool } from '../prisma/prisma.service';
import { StockLayoutPreviewService } from './stock-layout-preview.service';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { FileIntegrationProcessor } from './file-integration.processor';
import { FileIntegrationScheduler } from './file-integration.scheduler';
import { FileIntegrationsController } from './file-integrations.controller';
import { FileIntegrationsService } from './file-integrations.service';
import { PromotionApiController } from './promotion-api.controller';
import { PromotionApiService } from './promotion-api.service';
import { SftpConnectionService } from './sftp-connection.service';
import { BrandPromotionsController } from './brand-promotions.controller';
import { BrandPromotionsService } from './brand-promotions.service';
import { StorePromotionStorageService } from './store-promotion-storage.service';
import { TargetedPromotionReaderService } from './targeted-promotion-reader.service';
import { TargetedMenuController } from './targeted-menu.controller';
import { TargetedMenuProcessor } from './targeted-menu.processor';
import { TargetedMenuScheduler } from './targeted-menu.scheduler';
import { TargetedMenuService } from './targeted-menu.service';
import { MenuCopyController } from './menu-copy.controller';
import { MenuCopyProcessor } from './menu-copy.processor';
import { MenuCopyService } from './menu-copy.service';
import { OfferMenuUploadController } from './offer-menu-upload.controller';
import { OfferMenuUploadProcessor } from './offer-menu-upload.processor';
import { OfferMenuUploadScheduler } from './offer-menu-upload.scheduler';
import { OfferMenuUploadService } from './offer-menu-upload.service';
import { MassiveRtboController } from './massive-rtbo.controller';
import { MassiveRtboProcessor } from './massive-rtbo.processor';
import { MassiveRtboService } from './massive-rtbo.service';
import { DidiStoreBindingsController } from './didi-store-bindings.controller';
import { DidiStoreBindingsAdminGuard } from './didi-store-bindings-admin.guard';
import { DidiStoreBindingsService } from './didi-store-bindings.service';
import { DidiStoreBindingCoordinator } from './didi-store-binding-coordinator.service';
import { DidiStoreBindingExecutionsService } from './didi-store-binding-executions.service';
import { DidiStoreBindingExecutionProcessor } from './didi-store-binding-execution.processor';
import { UpcActivityPriceController } from './upc-activity-price.controller';
import { UpcActivityPriceProcessor } from './upc-activity-price.processor';
import { UpcActivityPriceScheduler } from './upc-activity-price.scheduler';
import { UpcActivityPriceService } from './upc-activity-price.service';
import { PromoManagerPermissionGuard } from './promo-manager-permission.guard';
import { PromoManagerAccessController } from './promo-manager-access.controller';
import { PromoManagerProxyController } from './promo-manager-proxy.controller';
import { StockControlItemService } from './stock-control-item.service';
import { MenuReuploadService } from './menu-reupload.service';
import { MenuReuploadProcessor } from './menu-reupload.processor';
import { SftpProcessingRetentionService } from './sftp-processing-retention.service';

@Module({
  imports: [
    BullModule.registerQueue({ name: 'file-integrations' }),
    BullModule.registerQueue({ name: 'targeted-menu' }),
    BullModule.registerQueue({ name: 'menu-copy' }),
    BullModule.registerQueue({ name: 'menu-reupload' }),
    BullModule.registerQueue({ name: 'offer-menu-upload' }),
    BullModule.registerQueue({ name: 'massive-rtbo' }),
    BullModule.registerQueue({ name: 'didi-store-bindings' }),
    BullModule.registerQueue({ name: 'upc-activity-price' }),
  ],
  controllers: [FileIntegrationsController, PromotionApiController, PromoManagerAccessController, PromoManagerProxyController, BrandPromotionsController, TargetedMenuController, MenuCopyController, OfferMenuUploadController, MassiveRtboController, DidiStoreBindingsController, UpcActivityPriceController],
  providers: [
    useJobsPool,
    PromoManagerPermissionGuard,
    FileIntegrationsService,
    StockControlItemService,
    StockLayoutPreviewService,
    FileIntegrationProcessor,
    FileIntegrationScheduler,
    SftpProcessingRetentionService,
    SftpConnectionService,
    StorePromotionStorageService,
    TargetedPromotionReaderService,
    PromotionApiService,
    BrandPromotionsService,
    TargetedMenuService,
    TargetedMenuProcessor,
    TargetedMenuScheduler,
    MenuCopyService,
    MenuCopyProcessor,
    MenuReuploadService,
    MenuReuploadProcessor,
    OfferMenuUploadService,
    OfferMenuUploadProcessor,
    OfferMenuUploadScheduler,
    MassiveRtboService,
    MassiveRtboProcessor,
    DidiStoreBindingsAdminGuard,
    DidiStoreBindingsService,
    DidiStoreBindingCoordinator,
    DidiStoreBindingExecutionsService,
    DidiStoreBindingExecutionProcessor,
    UpcActivityPriceService,
    UpcActivityPriceProcessor,
    UpcActivityPriceScheduler,
  ],
  exports: [TargetedPromotionReaderService, DidiStoreBindingCoordinator],
})
export class FileIntegrationsModule {}
