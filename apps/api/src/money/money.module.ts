import { Global, Module } from "@nestjs/common";
import { MoneyBackfillService } from "./money-backfill.service";
import { MoneyService } from "./money.service";

@Global()
@Module({ providers: [MoneyService, MoneyBackfillService], exports: [MoneyService, MoneyBackfillService] })
export class MoneyModule {}
