import { PrismaClient } from "@prisma/client";

export default async function globalTeardown() {
  const base = process.env.IT_BASE_DATABASE_URL;
  const schema = process.env.IT_SCHEMA;
  if (!base || !schema || !/^it_[0-9a-f]{12}$/.test(schema)) {
    return;
  }
  const prisma = new PrismaClient({ datasources: { db: { url: base } } });
  try {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await prisma.$disconnect();
  }
}
