# Core contracts

Core owns shared contexts, strict JSON helpers, and bounded output utilities. It depends only on `@evu/telemetry` and has no dependency on engines, storage backends, model providers, or UI packages.

## Contexts

A `Context` carries cancellation, scoped values, and explicit telemetry. Derived contexts retain their parent values unless a derivation replaces the relevant value. Cancellation is cooperative. Removing an abort signal does not remove other context values. Linked cancellation releases listeners when ownership ends.

## Strict JSON

Supported JSON consists of finite numbers, strings, booleans, `null`, dense arrays, and plain objects with supported own values. Values must form a tree without cycles. `copyJson` validates its input and creates detached containers.

## Output

Output limits bound retained bytes and lines. Streaming decoders preserve UTF-8 characters split across chunks. Progress buffering belongs to its caller and does not persist checkpoints.
