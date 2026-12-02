import { lazyApi } from "../shared/lazy.ts";
export const googleGenerativeAIApi = () => lazyApi(() => import("./generative-ai.ts"));
