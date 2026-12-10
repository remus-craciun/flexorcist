import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().default(3000),
  JWT_SECRET: z.string().min(16),
  DATABASE_PATH: z.string().default("./data/flexorcist.sqlite"),
  DB_GENERATOR_URL: z.string().url().default("http://db-generator:8080/flexorcist"),
  /** A full 4-week program can take the generator several minutes. */
  DB_GENERATOR_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(): Env {
  const parsed = envSchema.safeParse({
    PORT: process.env.PORT,
    JWT_SECRET: process.env.JWT_SECRET,
    DATABASE_PATH: process.env.DATABASE_PATH,
    DB_GENERATOR_URL: process.env.DB_GENERATOR_URL,
    DB_GENERATOR_TIMEOUT_MS: process.env.DB_GENERATOR_TIMEOUT_MS,
  });

  if (!parsed.success) {
    console.error("Invalid environment:", parsed.error.flatten().fieldErrors);
    throw new Error("Invalid environment variables");
  }

  return parsed.data;
}
