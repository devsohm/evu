import { lazyApi } from "../shared/lazy.ts";
export const evuMessagesApi = () => lazyApi(() => import("./messages.ts"));
