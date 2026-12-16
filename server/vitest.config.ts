import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    env: {
      NODE_ENV: 'test',
      PORT: '4000',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/unqu_test',
      JWT_SECRET: 'test-secret-key-for-vitest-only-0123456789',
      RATE_LIMIT_LOGIN_MAX: '100000',
      RATE_LIMIT_REGISTER_MAX: '100000',
      LOG_LEVEL: 'error',
    },
  },
});
