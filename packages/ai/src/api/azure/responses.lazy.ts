import type { ProviderStreams } from "../../types.ts";
import { lazyApi } from "../shared/lazy.ts";
export const azureOpenAIResponsesApi = (): ProviderStreams => lazyApi(() => import("./responses.ts"));
