import { Global, Module } from "@nestjs/common";
import { FeatureFlagsController } from "./internal/feature-flags.controller";
import { FeatureFlagsService } from "./internal/feature-flags.service";
import { RequireFlagGuard } from "./internal/require-flag.guard";

@Global()
@Module({
  controllers: [FeatureFlagsController],
  providers: [FeatureFlagsService, RequireFlagGuard],
  exports: [FeatureFlagsService]
})
export class FeatureFlagsModule {}
