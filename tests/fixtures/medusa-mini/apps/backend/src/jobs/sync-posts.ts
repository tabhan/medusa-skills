import { MedusaContainer } from "@medusajs/framework/types"

export default async function syncPosts(container: MedusaContainer) {}

export const config = {
  name: "sync-posts",
  schedule: "0 * * * *",
  numberOfExecutions: 3,
}
