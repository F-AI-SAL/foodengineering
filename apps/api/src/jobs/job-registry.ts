import { Injectable } from "@nestjs/common";
import { JobHandler, JobHandlerOptions } from "./job.types";

@Injectable()
export class JobRegistry {
  private readonly handlers = new Map<string, { handler: JobHandler; options: JobHandlerOptions }>();

  register(type: string, handler: JobHandler, options: JobHandlerOptions = {}): void {
    if (this.handlers.has(type)) {
      throw new Error(`Job handler for "${type}" is already registered.`);
    }
    this.handlers.set(type, { handler, options });
  }

  get(type: string) {
    return this.handlers.get(type);
  }
}
