import { Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { MoneyService } from "../money/money.service";
import { PrismaService } from "../prisma/prisma.service";
import { CreateMenuItemDto, UpdateMenuItemDto } from "./dto/menu-item.dto";
import { RealtimePublisher, channels } from "../realtime";
import { PaginationQuery } from "../common/dto/pagination.dto";
import { buildPaginatedResult, normalizePagination } from "../common/pagination";

@Injectable()
export class MenuService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimePublisher,
    private readonly money: MoneyService
  ) {}

  async findAll(query: PaginationQuery) {
    const { page, pageSize, skip, take } = normalizePagination(query);
    const [data, total] = await Promise.all([
      this.prisma.menuItem.findMany({ orderBy: { createdAt: "desc" }, skip, take }),
      this.prisma.menuItem.count()
    ]);
    return buildPaginatedResult(data, total, page, pageSize);
  }

  async create(dto: CreateMenuItemDto) {
    const item = await this.prisma.menuItem.create({
      data: {
        name: dto.name,
        description: dto.description,
        price: dto.price,
        ...this.money.menuItem(dto.price),
        category: dto.category,
        image: dto.image,
        available: dto.available,
        prepTime: dto.prepTime,
        tags: dto.tags,
        optionsJson: dto.optionsJson ? (dto.optionsJson as Prisma.InputJsonValue) : undefined
      }
    });
    await this.realtime.publish(this.prisma, channels.menu, "menu.created", { id: item.id });
    return item;
  }

  async update(id: string, dto: UpdateMenuItemDto) {
    await this.ensureExists(id);
    const item = await this.prisma.menuItem.update({
      where: { id },
      data: {
        ...dto,
        ...this.money.menuItem(dto.price),
        optionsJson: dto.optionsJson ? (dto.optionsJson as Prisma.InputJsonValue) : undefined
      }
    });
    await this.realtime.publish(this.prisma, channels.menu, "menu.updated", { id: item.id });
    return item;
  }

  async updateImage(id: string, imageUrl: string) {
    await this.ensureExists(id);
    const item = await this.prisma.menuItem.update({
      where: { id },
      data: { image: imageUrl }
    });
    await this.realtime.publish(this.prisma, channels.menu, "menu.image", { id: item.id });
    return item;
  }

  private async ensureExists(id: string) {
    const item = await this.prisma.menuItem.findUnique({ where: { id } });
    if (!item) {
      throw new NotFoundException("Menu item not found");
    }
  }
}
