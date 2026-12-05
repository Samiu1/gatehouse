/** Runtime configuration. Read from env only; compose supplies dev defaults. */
export interface Config {
  port: number;
  databaseUrl: string;
  cursorSecret: string;
  orderHoldSeconds: number;
  webhookRetryBaseSeconds: number;
  webhookAllowedHosts: string[];
}

type Env = Record<string, string | undefined>;

const MIN_SECRET_LENGTH = 16;

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value || value.trim() === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return Number(raw);
}

/** D88: a plain decimal >= 0 (0 and fractions allowed), e.g. "0.5". */
function nonNegativeNumber(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) {
    throw new Error(`${name} must be a number >= 0`);
  }
  return Number(value);
}

function hostList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== '');
}

export function loadConfig(env: Env = process.env): Config {
  const cursorSecret = required(env, 'CURSOR_SECRET');
  if (cursorSecret.length < MIN_SECRET_LENGTH) {
    throw new Error(`CURSOR_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  return {
    port: positiveInt(env, 'PORT', 8080),
    databaseUrl: required(env, 'DATABASE_URL'),
    cursorSecret,
    orderHoldSeconds: positiveInt(env, 'ORDER_HOLD_SECONDS', 600),
    webhookRetryBaseSeconds: nonNegativeNumber(env, 'WEBHOOK_RETRY_BASE_SECONDS', 2),
    webhookAllowedHosts: hostList(env.WEBHOOK_ALLOWED_HOSTS),
  };
}
