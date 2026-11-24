import { defineWidgetConfig } from "@medusajs/admin-sdk"

const W = () => <div>hi</div>
export const config = defineWidgetConfig({ zone: "product.details.after" })
export default W
