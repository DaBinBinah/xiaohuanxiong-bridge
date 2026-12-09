import { createXiaohuanxiongProviderHooks } from "./src/provider.mjs"

export const XiaohuanxiongBridgePlugin = async (input = {}, options = {}) => {
  return createXiaohuanxiongProviderHooks(input, options)
}
