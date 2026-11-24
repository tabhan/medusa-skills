import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"

export default async function handler({ event }: SubscriberArgs<{ id: string }>) {}

export const config: SubscriberConfig = {
  event: ["product.created", "blog.created"],
  context: { subscriberId: "product-created-handler" },
}
