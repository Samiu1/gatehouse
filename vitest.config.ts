import { defineConfig } from 'vitest/config';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://gatehouse:gatehouse-test-password@127.0.0.1:55432/gatehouse_test';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/helpers/global-setup.ts'],
    // One shared test database: run files one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
    env: {
      DATABASE_URL: TEST_DATABASE_URL,
      CURSOR_SECRET: 'test-cursor-secret-0123456789',
      ORDER_HOLD_SECONDS: '600',
      WEBHOOK_RETRY_BASE_SECONDS: '1',
      WEBHOOK_ALLOWED_HOSTS: '',
      LOG_LEVEL: 'silent',
    },
  },
});
