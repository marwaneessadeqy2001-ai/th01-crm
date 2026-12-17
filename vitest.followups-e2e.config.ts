import { defineConfig } from 'vitest/config'
import { loadEnv } from 'vite'

// DEV-ONLY end-to-end run of the follow-up runner with a FAKE Meta. Not part of `npm test`.
//   npx vitest run --config vitest.followups-e2e.config.ts
// Reads the dev Supabase URL and service key from the gitignored .env.local; every other
// environment variable (including any kill switch or allowlist) is set by the test itself.
const local = loadEnv('', process.cwd(), '')

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: { '@app-messages': new URL('./messages/en.json', import.meta.url).pathname },
  },
  test: {
    environment: 'node',
    include: ['scripts/followups-dev/e2e-*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    env: {
      NEXT_PUBLIC_SUPABASE_URL: local.NEXT_PUBLIC_SUPABASE_URL ?? '',
      SUPABASE_SERVICE_ROLE_KEY: local.SUPABASE_SERVICE_ROLE_KEY ?? '',
      // A throwaway key: the fixture token is encrypted and decrypted with it.
      ENCRYPTION_KEY: '0000000000000000000000000000000000000000000000000000000000000000',
      META_APP_SECRET: 'e2e-not-a-secret',
    },
  },
})
