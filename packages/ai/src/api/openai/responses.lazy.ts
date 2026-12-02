import type { ProviderStreams } from "../../types.ts";
import { lazyApi } from "../shared/lazy.ts";
export const openAIResponsesApi = (): ProviderStreams => lazyApi(() => import("./responses.ts"));
