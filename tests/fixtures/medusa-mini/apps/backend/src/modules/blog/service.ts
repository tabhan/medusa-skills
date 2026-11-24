import { MedusaService } from "@medusajs/framework/utils"
import Post from "./models/post"

class BlogModuleService extends MedusaService({ Post }) {
  async publish(id: string) {}
  private secret() {}
}
export default BlogModuleService
