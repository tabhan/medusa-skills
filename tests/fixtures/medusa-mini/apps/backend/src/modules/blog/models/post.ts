import { model } from "@medusajs/framework/utils"

const Post = model.define("post", {
  id: model.id().primaryKey(),
  title: model.text(),
  body: model.text().nullable(),
  comments: model.hasMany(() => Comment),
})
export default Post
