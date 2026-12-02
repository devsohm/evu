# Build release archives

Build Evu package archives locally and install them in your application. A remote repository can also use the included GitHub workflow to attach the archives to a draft release.

## Build on the current platform

For local builds and release checks, use Node.js 22.19 or later in the 22.x series, 24.x, or 26 and later. Run these commands from the repository root:

```sh
npm ci
npm run build
npm run check
npm test
npm run test:examples
npm run pack -- release/packages
npm run verify:packages -- release/packages
npm ci --prefix test/workers --ignore-scripts
npm run test:workers
```

The output directory must be empty. Packing validates package versions, internal dependency versions, compiled files, package contents, and license files. It writes 9 tarballs, a local-file dependency manifest, installation instructions, `RELEASES.md`, `release.json`, and `SHA256SUMS`. The tarballs expose compiled JavaScript and declarations through their package exports.

The verification command installs the archives in a temporary application. It compares installed files with the build, imports all package roots with `--conditions=source`, and compiles the main entry points and selected subpaths with `tsc --strict --skipLibCheck false`. The check also verifies installed Markdown links and exercises durable conversations with SQLite, remote `evu-env` file tools, Code Mode, delta documents, JSONL compaction and reading, and image handling. It verifies a minimal 6-package consumer and a browser `esbuild` bundle. Temporary applications are removed afterward.

The Workers test has isolated development dependencies. It runs the compiled packages in the local Workers runtime (`workerd`). It checks real Durable Object SQLite transactions, engine reopen, delta document persistence, a conversation with a tool call, Photon image fitting, and both inline and remote Code Mode. It does not contact a model provider or deploy a Worker. A TypeScript consumer of `@evu/codemode/cloudflare` supplies the ambient `cloudflare:workers` types through its Workers project.

## Reopen durable state

- Install workspace packages at the same version. Use the same store adapter and storage target to reopen a conversation. For a coding agent with an existing store, pass the path explicitly as `storage` or set `EVU_STORAGE`.
- Keep live handler names stable. Change a handler's version when the sequence or meaning of replayed steps changes. Supply a migration when an in-flight input needs one.
- New root steps carry the handler version that recorded them. Custom journal backends can preserve this information by storing and returning `rootRevisitVersion` with step records.
- Return explicit `output` for the model. Use `structured` for values consumed by the host or Code Mode. Stored transcript output is read as recorded.
- Filter `evu.engine.step` spans by `evu.step_kind`. The engine emits `step.commit` on `evu.engine.run` after storage accepts the successful outcome.

## Prepare a release

Keep the root package version, every workspace version, and internal Evu dependencies aligned. Update the lockfile and run `npm run verify` before creating a tag.

A `vVERSION` tag must match the package version. Successful tagged runs create a draft GitHub release. Publishing that draft remains a separate action. The workflow requires repository permissions to create the draft.
