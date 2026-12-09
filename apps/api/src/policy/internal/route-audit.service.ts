import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import { PATH_METADATA, METHOD_METADATA } from "@nestjs/common/constants";
import { ConfigService } from "@nestjs/config";
import { DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { IS_PUBLIC_KEY } from "../../auth/public.decorator";
import { ROLES_KEY } from "../../roles/roles.decorator";
import { AUTHORIZE_KEY } from "./authorize.decorator";
import type { RouteDeclaration } from "./policy.guard";

export interface RouteInfo {
  controller: string;
  handler: string;
  method: number;
  path: string;
  declaration: RouteDeclaration;
}

const joinPath = (...parts: unknown[]) =>
  "/" + parts.flatMap((p) => (Array.isArray(p) ? p : [p])).map((p) => String(p ?? "").replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");

/** Lists every HTTP route with how it declares authorization. Fails the boot on undeclared routes when configured. */
@Injectable()
export class RouteAuditService implements OnApplicationBootstrap {
  private readonly logger = new Logger("Policy");

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
    private readonly config: ConfigService
  ) {}

  collect(): RouteInfo[] {
    const routes: RouteInfo[] = [];
    for (const wrapper of this.discovery.getControllers()) {
      const { instance, metatype } = wrapper;
      if (!instance || !metatype) {
        continue;
      }
      const basePath = Reflect.getMetadata(PATH_METADATA, metatype);
      for (const name of this.scanner.getAllMethodNames(Object.getPrototypeOf(instance))) {
        const handler = instance[name];
        const method = Reflect.getMetadata(METHOD_METADATA, handler);
        if (method === undefined) {
          continue;
        }
        const targets = [handler, metatype];
        const declaration: RouteDeclaration = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)
          ? "public"
          : this.reflector.getAllAndOverride(AUTHORIZE_KEY, targets)
            ? "authorize"
            : (this.reflector.getAllAndOverride<unknown[]>(ROLES_KEY, targets) ?? []).length > 0
              ? "roles"
              : "undeclared";
        routes.push({
          controller: metatype.name,
          handler: name,
          method,
          path: joinPath(basePath, Reflect.getMetadata(PATH_METADATA, handler)),
          declaration
        });
      }
    }
    return routes;
  }

  undeclared(): RouteInfo[] {
    return this.collect().filter((route) => route.declaration === "undeclared");
  }

  onApplicationBootstrap() {
    const missing = this.undeclared();
    if (missing.length === 0) {
      return;
    }
    const list = missing.map((r) => `${r.controller}.${r.handler} (${r.path})`).join(", ");
    if (this.config.get<string>("POLICY_FAIL_ON_UNDECLARED") === "true") {
      throw new Error(`Routes without @Public, @Authorize or @Roles: ${list}`);
    }
    this.logger.warn(`policy.undeclared_routes ${missing.length}: ${list}`);
  }
}
