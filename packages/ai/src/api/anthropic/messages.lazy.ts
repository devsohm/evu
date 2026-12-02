import { lazyApi } from "../shared/lazy.ts";
export const anthropicMessagesApi = () => lazyApi(() => import("./messages.ts"));
