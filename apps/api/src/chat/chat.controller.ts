import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ChatService } from "./chat.service";
import { CreateChatThreadDto } from "./dto/create-thread.dto";
import { CreateChatMessageDto } from "./dto/create-message.dto";
import { Roles } from "../roles/roles.decorator";
import { RolesGuard } from "../roles/roles.guard";
import { UserRole } from "../common/enums/user-role.enum";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import type { Request } from "express";
import { PaginationQuery } from "../common/dto/pagination.dto";

type Authed = Request & { user: { sub: string; role: string } };

@Controller("chat")
@UseGuards(JwtAuthGuard, RolesGuard)
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  @Get("threads")
  @Roles(UserRole.ADMIN, UserRole.SUPPORT, UserRole.MANAGER, UserRole.OWNER)
  findThreads(@Query() query: PaginationQuery) {
    return this.chatService.findThreads(query);
  }

  @Post("threads")
  @Roles(UserRole.CUSTOMER, UserRole.SUPPORT, UserRole.ADMIN, UserRole.OWNER)
  createThread(@Body() dto: CreateChatThreadDto, @Req() req: Authed) {
    return this.chatService.createThread(dto, { id: req.user.sub, role: req.user.role });
  }

  @Get("threads/:threadId/messages")
  @Roles(UserRole.ADMIN, UserRole.SUPPORT, UserRole.MANAGER, UserRole.OWNER, UserRole.CUSTOMER)
  findMessages(@Param("threadId") threadId: string, @Query() query: PaginationQuery, @Req() req: Authed) {
    return this.chatService.findMessages(threadId, query, { id: req.user.sub, role: req.user.role });
  }

  @Post("messages")
  @Roles(UserRole.ADMIN, UserRole.SUPPORT, UserRole.MANAGER, UserRole.OWNER, UserRole.CUSTOMER)
  addMessage(@Body() dto: CreateChatMessageDto, @Req() req: Authed) {
    return this.chatService.addMessage(dto, { id: req.user.sub, role: req.user.role });
  }
}
