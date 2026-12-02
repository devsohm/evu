# @evu/images Specification

`@evu/images` provides image header detection, EXIF orientation parsing, attachment fitting helpers, and optional Photon WebAssembly processing adapters.

## Entrypoints

- `@evu/images/fit`: Pure TypeScript validation (`imageLimits`, `fitImage`, `fitImages`, `preparedNotes`, `detectSupportedImageMimeType`, `detectSupportedImageMimeTypeOf`, `imageDimensions`, `exifOrientation`) with **zero** WebAssembly or Photon runtime import.
- `@evu/images`: Re-exports `./fit` plus `createPhotonImages(wasm: BufferSource | WebAssembly.Module)`.
- `@evu/images/node`: `createNodePhotonImages(options)` loads Photon WASM in an auto-idling Node worker thread by default (`worker: false` runs inline).
- `@evu/images/cloudflare`: `createCloudflarePhotonImages()` binds the Cloudflare-bundled Photon WebAssembly module.

## Invariants

- Byte signatures take precedence over caller-declared MIME types; unsupported or corrupt image payloads are omitted with diagnostic notes rather than crashing model requests.
- EXIF orientations 1 through 8 are normalized before encoding, and pixel decoding caps at 100,000,000 pixels to prevent decompression bombs.
- Public declaration files do not expose `@silvia-odwyer/photon` internal types so strict downstream TypeScript builds (`--skipLibCheck false`) pass cleanly.

See [API reference](api.md).
