import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { UserRole } from "../common/enums/user-role.enum";
import { RealtimePublisher, channels, isStaff } from "../realtime";
import { PrismaService } from "../prisma/prisma.service";
import { CreateChatThreadDto } from "./dto/create-thread.dto";
import { CreateChatMessageDto } from "./dto/create-message.dto";
import { PaginationQuery } from "../common/dto/pagination.dto";
import { buildPaginatedResult, normalizePagination } from "../common/pagination";

interface Actor {
  id: string;
  role: string;
}

@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimePublisher
  ) {}

  /** Staff may open any thread; anyone else only threads on their own order. Others get 404 so ids cannot be probed. */
  private async assertThreadAccess(threadId: string, actor: Actor) {
    const thread = await this.prisma.chatThread.findUnique({ where: { id: threadId }, select: { order: { select: { customerId: true } } } });
    if (!thread) throw new NotFoundException("Thread not found");
    if (!isStaff(actor.role) && thread.order.customerId !== actor.id) throw new NotFoundException("Thread not found");
  }

  async findThreads(query: PaginationQuery) {
    const { page, pageSize, skip, take } = normalizePagination(query);
    const [data, total] = await Promise.all([
      this.prisma.chatThread.findMany({
        include: { messages: true },
        orderBy: { createdAt: "desc" },
        skip,
        take
      }),
      this.prisma.chatThread.count()
    ]);
    return buildPaginatedResult(data, total, page, pageSize);
  }

  async createThread(dto: CreateChatThreadDto, actor: Actor) {
    const order = await this.prisma.order.findUnique({ where: { id: dto.orderId }, select: { customerId: true } });
    if (!order || (!isStaff(actor.role) && order.customerId !== actor.id)) throw new NotFoundException("Order not found");
    return this.prisma.chatThread.create({
      data: {
        orderId: dto.orderId,
        status: dto.status
      }
    });
  }

  async addMessage(dto: CreateChatMessageDto, actor: Actor) {
    await this.assertThreadAccess(dto.threadId, actor);
    if ((actor.role as string) === (UserRole.RIDER as string)) throw new ForbiddenException();
    const user = await this.prisma.user.findUnique({ where: { id: actor.id }, select: { name: true } });
    return this.prisma.$transaction(async (tx) => {
      const msg = await tx.chatMessage.create({
        data: { threadId: dto.threadId, senderRole: actor.role as UserRole, senderName: user?.name ?? "User", message: dto.message }
      });
      await this.realtime.publish(tx, channels.chat(dto.threadId), "chat.message", {
        id: msg.id, threadId: msg.threadId, senderRole: msg.senderRole, senderName: msg.senderName, message: msg.message, createdAt: msg.createdAt.toISOString()
      });
      return msg;
    });
  }

  async findMessages(threadId: string, query: PaginationQuery, actor: Actor) {
    await this.assertThreadAccess(threadId, actor);
    const { page, pageSize, skip, take } = normalizePagination(query);
    const [data, total] = await Promise.all([
      this.prisma.chatMessage.findMany({
        where: { threadId },
        orderBy: { createdAt: "asc" },
        skip,
        take
      }),
      this.prisma.chatMessage.count({ where: { threadId } })
    ]);
    return buildPaginatedResult(data, total, page, pageSize);
  }
}
