import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { AppModule } from "../../../src/app.module";
import { createValidationPipe } from "../../../src/common/validation-pipe.factory";
import { PrismaService } from "../../../src/prisma/prisma.service";

export interface TestApp {
  app: INestApplication;
  prisma: PrismaService;
}

/** Boots the real AppModule with the same global pipes as production. */
export async function createTestApp(): Promise<TestApp> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(createValidationPipe());
  await app.init();
  return { app, prisma: app.get(PrismaService) };
}
