import { lazyApi } from "../shared/lazy.ts";
export const googleVertexApi = () => lazyApi(() => import("./vertex.ts"));
