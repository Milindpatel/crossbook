import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  HOST: z.string().default('0.0.0.0'),
  JOURNAL: z.enum(['postgres', 'memory']).default('memory'),
  DATABASE_URL: z.string().optional(),
  TOKEN_SECRET: z.string().min(16).default('dev-only-token-secret-change-me'),
  ADMIN_TOKEN: z.string().min(8).default('dev-admin-token'),
  ALLOW_DEV_ENDPOINTS: bool.default(true),
  SNAPSHOT_EVERY: z.coerce.number().int().positive().default(1000),
  MAX_BATCH: z.coerce.number().int().positive().max(10_000).default(256),
  SIMULATOR: bool.default(false),
  SIMULATOR_INTERVAL_MS: z.coerce.number().int().min(10).default(250),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const env = EnvSchema.parse(source);
  if (env.JOURNAL === 'postgres' && !env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required when JOURNAL=postgres');
  }
  return env;
}
