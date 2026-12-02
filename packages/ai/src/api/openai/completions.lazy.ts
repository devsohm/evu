import { lazyApi } from "../shared/lazy.ts";
export const openAICompletionsApi = () => lazyApi(() => import("./completions.ts"));
