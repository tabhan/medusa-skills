import { defineMiddlewares, validateAndTransformBody } from "@medusajs/framework/http"
import { z } from "zod"

export default defineMiddlewares({
  routes: [
    {
      matcher: "/store/custom",
      method: ["POST", "PUT"],
      middlewares: [validateAndTransformBody(z.object({ a: z.string() }))],
      additionalDataValidator: { x: z.string() },
    },
    { matcher: "/admin/custom", middlewares: [] },
  ],
})
