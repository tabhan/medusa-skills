import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  res.sendStatus(200)
}
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {}
