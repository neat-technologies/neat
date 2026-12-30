import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Builds dist once before any test file runs (#2163).
    globalSetup: ['./test/build.global.ts'],
    // The attachment tests spawn real node processes; give them room.
    testTimeout: 30000,
  },
})
