import { Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import type { JwtPayload } from "../auth/jwt.strategy";
import { Idempotent } from "../idempotency";
import { Authorize } from "../policy";
import { RefundDto, ResolveIssueDto, RunReconciliationDto } from "./dto/refund.dto";
import { PaymentsService } from "./payments.service";
import { ReconciliationService } from "./reconciliation.service";

type Authed = Request & { user: JwtPayload };
const actor = (req: Authed) => ({ sub: req.user.sub, role: String(req.user.role) });

@Controller({ version: "1" })
export class PaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly reconciliation: ReconciliationService
  ) {}

  /** Start (or resume) the hosted checkout for an order. The amount is the order's total; the request carries no money. */
  @Post("orders/:orderId/payments")
  @Authorize("payment:create")
  @Idempotent({ required: true })
  create(@Param("orderId", ParseUUIDPipe) orderId: string, @Req() req: Authed) {
    return this.payments.createForOrder(orderId, actor(req));
  }

  @Get("orders/:orderId/payments")
  @Authorize("payment:read")
  list(@Param("orderId", ParseUUIDPipe) orderId: string, @Req() req: Authed) {
    return this.payments.listForOrder(orderId, actor(req));
  }

  @Post("payments/:id/refunds")
  @Authorize("payment:refund")
  @Idempotent({ required: true })
  refund(@Param("id", ParseUUIDPipe) id: string, @Body() dto: RefundDto, @Req() req: Authed) {
    return this.payments.refund(id, dto, actor(req));
  }

  /** Clean-streak days, last run, open issues. The exit criterion (14 clean days) reads from here. */
  @Get("payments/reconciliation")
  @Authorize("payment:reconcile")
  summary() {
    return this.reconciliation.summary();
  }

  @Post("payments/reconciliation/run")
  @Authorize("payment:manage")
  run(@Body() dto: RunReconciliationDto) {
    const now = new Date();
    return this.reconciliation.run({
      trigger: "manual",
      from: dto.hours ? new Date(now.getTime() - dto.hours * 3_600_000) : undefined
    });
  }

  @Post("payments/reconciliation/issues/:id/resolve")
  @Authorize("payment:manage")
  async resolve(@Param("id", ParseUUIDPipe) id: string, @Body() dto: ResolveIssueDto) {
    const issue = await this.reconciliation.resolve(id, dto.note);
    if (!issue) throw new NotFoundException("Issue not found");
    return issue;
  }
}
