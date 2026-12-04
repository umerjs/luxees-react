import "dotenv/config";
import { defineConfig } from "prisma/config";

const datasourceUrl =
  [process.env.POSTGRES_PRISMA_URL, process.env.DATABASE_URL]
    .map((value) => value?.trim())
    .find((value) => Boolean(value)) ??
  "postgresql://postgres:postgres@localhost:5432/postgres";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "bun run prisma/seed.ts",
  },
  datasource: {
    url: datasourceUrl,
  },
});
