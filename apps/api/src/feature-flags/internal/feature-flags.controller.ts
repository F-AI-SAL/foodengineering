import { Body, Controller, Get, Param, Put, Request, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "../../auth/jwt-auth.guard";
import { UserRole } from "../../common/enums/user-role.enum";
import { Roles } from "../../roles/roles.decorator";
import { RolesGuard } from "../../roles/roles.guard";
import { UpdateFeatureFlagDto } from "./dto/update-feature-flag.dto";
import { FeatureFlagsService } from "./feature-flags.service";

@Controller("feature-flags")
@UseGuards(JwtAuthGuard, RolesGuard)
export class FeatureFlagsController {
  constructor(private readonly flags: FeatureFlagsService) {}

  @Get()
  @Roles(UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER)
  list() {
    return this.flags.list();
  }

  @Put(":key")
  @Roles(UserRole.OWNER, UserRole.ADMIN)
  update(
    @Param("key") key: string,
    @Body() dto: UpdateFeatureFlagDto,
    @Request() req: { user?: { sub?: string } }
  ) {
    return this.flags.update(key, dto, req.user?.sub ?? null);
  }
}
