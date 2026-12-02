# Update the model catalog

Run these commands from the repository root after installing dependencies and building the packages.

To update bundled model values without changing the provider modules:

```sh
node packages/ai/catalog/generate.ts --strict --data-only
node packages/ai/catalog/check.ts
```

The generator reads public metadata from models.dev, OpenRouter, NVIDIA and Vercel AI Gateway.
It combines that metadata with the limits, routing and compatibility rules in `catalog/`.
No provider login is needed for these catalog requests. A listed model does not prove that an account can use it.

For context-based price tiers, the parser uses `gt` before `gte`. A missing or `null` `gt` falls back to `gte`. Zero is a valid threshold. Generated tiers preserve exclusive `gt` and inclusive `gte` comparisons for integer token counts. Each tier retains earlier input, output, and cache-price overrides.

Claude thinking controls use Anthropic's own models.dev entry to determine whether thinking can be disabled. Hosted entries can name it through `canonical_id`. Without that field, the generator normalizes the model name, including gateway batch and fast variants. A host's missing toggle alone does not remove the underlying model's toggle.

With `--strict`, a failed source request or invalid required metadata stops generation.
Without this flag, unavailable sources can produce a reduced catalog. Read the reported errors before accepting that output.

Individual Qwen catalogs include `qwen4-max`. Generation filters the available source models by the Individual allowlist. An unavailable or non-tool model is omitted without rejecting the whole catalog.

## Export catalog data

To inspect fresh values without replacing the bundled files, choose an output directory:

```sh
node packages/ai/catalog/generate.ts --strict --json-only --json-output /tmp/evu-model-catalog
```

The generator replaces that output directory. Use a directory reserved for this export.
The export contains `models.json` for chat models, `models.all.json` for every model type, and per-provider files.
Add `--pretty` to format the JSON.

## Change providers or generation rules

The source fetchers and parsers live in `catalog/sources.ts` and `catalog/sources/`.
`catalog/assemble.ts`, `catalog/metadata.ts` and `catalog/fixed.ts` apply model rules and fixed entries.

To regenerate provider modules as well as their data, omit `--data-only`:

```sh
node packages/ai/catalog/generate.ts --strict
node packages/ai/catalog/check.ts
```

This writes `src/providers/*.models.ts`, `src/models.generated.ts` and `src/providers/data/`.
The data manifest records the schema version, generation time, provider structure and file hashes.
The build copies the validated JSON bytes unchanged so these hashes remain valid in the installed package.
Validation runs before activation. If activation fails, the generator attempts to restore the previous files and removes its staging directory.

Review model additions, removals, prices, limits and compatibility settings before release.
A catalog can pass validation while changing an outgoing request. Keep those settings compatible with the adapters that consume the catalog.
From the source checkout, run `npm test -- packages/ai/test/catalog` and `npm run build` after accepting the generated files.

Updating bundled files changes what a new process loads. A running model collection uses `models.refresh()` for provider-defined catalog updates.
That operation has separate authentication and storage rules described in the [AI contracts](spec.md#catalog-refresh).
