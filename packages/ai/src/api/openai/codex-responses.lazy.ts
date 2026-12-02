import type { ProviderStreams } from "../../types.ts";
import { lazyApi } from "../shared/lazy.ts";
export const openAICodexResponsesApi = (): ProviderStreams => lazyApi(() => import("./codex-responses.ts"));
