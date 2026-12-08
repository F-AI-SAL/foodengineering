import { Module } from "@nestjs/common";
import { DiscoveryModule } from "@nestjs/core";
import { PolicyGuard } from "./internal/policy.guard";
import { PolicyService } from "./internal/policy.service";
import { RouteAuditService } from "./internal/route-audit.service";

@Module({
  imports: [DiscoveryModule],
  providers: [PolicyService, PolicyGuard, RouteAuditService],
  exports: [PolicyService, PolicyGuard, RouteAuditService]
})
export class PolicyModule {}
