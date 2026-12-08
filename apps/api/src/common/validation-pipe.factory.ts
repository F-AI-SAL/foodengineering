import { ValidationPipe } from "@nestjs/common";

/** Single definition of the API's global validation behaviour, shared by main.ts and test harnesses. */
export const createValidationPipe = () =>
  new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
    transformOptions: {
      enableImplicitConversion: true
    }
  });
