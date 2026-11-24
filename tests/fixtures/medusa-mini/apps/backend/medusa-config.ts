import { loadEnv, defineConfig } from '@medusajs/framework/utils'

module.exports = defineConfig({
  projectConfig: { databaseUrl: process.env.DATABASE_URL },
  modules: [
    { resolve: './src/modules/blog' },
  ],
})
