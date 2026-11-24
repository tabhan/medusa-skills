import { createStep, createWorkflow, createHook, StepResponse, WorkflowResponse } from "@medusajs/framework/workflows-sdk"
import { emitEventStep } from "@medusajs/medusa/core-flows"

export const createBlogPostStep = createStep(
  "create-blog-post",
  async (input: { title: string }, { container }) => {
    return new StepResponse({ id: "1" }, "1")
  },
  async (id, { container }) => {}
)

export const createBlogPostWorkflow = createWorkflow("create-blog-post", (input: { title: string }) => {
  const post = createBlogPostStep(input)
  const blogPostCreated = createHook("blogPostCreated", { post })
  emitEventStep({ eventName: "blog.created", data: post })
  return new WorkflowResponse(post, { hooks: [blogPostCreated] })
})
