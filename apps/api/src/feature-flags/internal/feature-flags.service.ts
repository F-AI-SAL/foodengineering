import { BadRequestException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { FeatureFlag } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { UpdateFeatureFlagDto } from "./dto/update-feature-flag.dto";
import { FLAG_DEFINITIONS, FLAG_KEYS, FlagKey, isFlagKey } from "./flag-definitions";
import { isInRollout } from "./rollout";

export const DEFAULT_TTL_MS = 15_000;
/** After a failed refresh, retry this soon instead of waiting a full TTL. */
export const RETRY_AFTER_FAILURE_MS = 5_000;

export interface FeatureFlagView {
  key: FlagKey;
  description: string;
  enabled: boolean;
  rolloutPercent: number;
  source: "database" | "default";
  updatedBy: string | null;
  updatedAt: Date | null;
}

@Injectable()
export class FeatureFlagsService {
  private readonly logger = new Logger(FeatureFlagsService.name);
  private readonly ttlMs: number;
  private snapshot: Map<string, FeatureFlag> | null = null;
  private loadedAt = 0;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService
  ) {
    const parsed = Number(config.get<string>("FEATURE_FLAGS_TTL_MS") ?? DEFAULT_TTL_MS);
    this.ttlMs = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_TTL_MS;
  }

  /**
   * Evaluate a flag. Never throws: if the database is unreachable the last known value
   * (or the registry default) is served, so a flag-store outage cannot take the API down.
   * Changes made on another instance become visible within the TTL.
   */
  async isEnabled(key: FlagKey, subjectId?: string): Promise<boolean> {
    const snapshot = await this.getSnapshot();
    const row = snapshot.get(key);
    if (!row) {
      return FLAG_DEFINITIONS[key].defaultEnabled;
    }
    return row.enabled && isInRollout(key, subjectId, row.rolloutPercent);
  }

  /** Uncached read for the admin UI: every registered flag, merged with stored overrides. */
  async list(): Promise<FeatureFlagView[]> {
    const rows = await this.prisma.featureFlag.findMany();
    const byKey = new Map(rows.map((row) => [row.key, row]));
    return FLAG_KEYS.map((key) => {
      const row = byKey.get(key);
      return {
        key,
        description: FLAG_DEFINITIONS[key].description,
        enabled: row?.enabled ?? FLAG_DEFINITIONS[key].defaultEnabled,
        rolloutPercent: row?.rolloutPercent ?? 100,
        source: row ? "database" : "default",
        updatedBy: row?.updatedBy ?? null,
        updatedAt: row?.updatedAt ?? null
      };
    });
  }

  async update(key: string, dto: UpdateFeatureFlagDto, actorId: string | null): Promise<FeatureFlagView> {
    if (!isFlagKey(key)) {
      throw new NotFoundException(`Unknown feature flag: ${key}`);
    }
    if (dto.enabled === undefined && dto.rolloutPercent === undefined) {
      throw new BadRequestException("Provide enabled and/or rolloutPercent.");
    }
    const definition = FLAG_DEFINITIONS[key];

    const saved = await this.prisma.$transaction(async (tx) => {
      const before = await tx.featureFlag.findUnique({ where: { key } });
      const after = await tx.featureFlag.upsert({
        where: { key },
        create: {
          key,
          enabled: dto.enabled ?? definition.defaultEnabled,
          rolloutPercent: dto.rolloutPercent ?? 100,
          description: definition.description,
          updatedBy: actorId
        },
        update: {
          ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
          ...(dto.rolloutPercent !== undefined ? { rolloutPercent: dto.rolloutPercent } : {}),
          updatedBy: actorId
        }
      });
      await tx.auditLog.create({
        data: {
          actorUserId: actorId,
          entityType: "FeatureFlag",
          entityId: key,
          action: "feature_flag.updated",
          beforeJson: before
            ? { enabled: before.enabled, rolloutPercent: before.rolloutPercent }
            : { enabled: definition.defaultEnabled, rolloutPercent: 100, source: "default" },
          afterJson: {
            enabled: after.enabled,
            rolloutPercent: after.rolloutPercent,
            ...(dto.reason ? { reason: dto.reason } : {})
          }
        }
      });
      return after;
    });

    this.invalidate();
    this.logger.warn(
      `Feature flag ${key} set to enabled=${saved.enabled} rolloutPercent=${saved.rolloutPercent} by ${actorId ?? "unknown"}`
    );

    return {
      key,
      description: definition.description,
      enabled: saved.enabled,
      rolloutPercent: saved.rolloutPercent,
      source: "database",
      updatedBy: saved.updatedBy,
      updatedAt: saved.updatedAt
    };
  }

  /** Drop the local cache so the next read hits the database. */
  invalidate() {
    this.loadedAt = 0;
  }

  private async getSnapshot(): Promise<Map<string, FeatureFlag>> {
    if (this.snapshot && Date.now() - this.loadedAt < this.ttlMs) {
      return this.snapshot;
    }
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => {
        this.inflight = null;
      });
    }
    await this.inflight;
    return this.snapshot ?? new Map();
  }

  /** Never rejects. */
  private async refresh(): Promise<void> {
    try {
      const rows = await this.prisma.featureFlag.findMany();
      this.snapshot = new Map(rows.map((row) => [row.key, row]));
      this.loadedAt = Date.now();
    } catch (error) {
      this.logger.error(
        `Feature flag refresh failed; serving ${this.snapshot ? "last known" : "default"} values.`,
        (error as Error)?.stack
      );
      if (!this.snapshot) {
        this.snapshot = new Map();
      }
      this.loadedAt = Date.now() - this.ttlMs + RETRY_AFTER_FAILURE_MS;
    }
  }
}
