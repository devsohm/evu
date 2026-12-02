import { lazyApi } from "../shared/lazy.ts";
export const mistralConversationsApi = () => lazyApi(() => import("./conversations.ts"));
