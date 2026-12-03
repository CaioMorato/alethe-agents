# Vendored security patches

These packages are copied from Cargo-verified registry archives. Their original licenses and
source files are preserved. They are selected explicitly through `[patch.crates-io]`, rather
than changing the package cache or suppressing advisories.

| Package | Registry version | SHA-256 of registry archive |
| --- | --- | --- |
| `glib` | `0.18.5` | `233daaf6e83ae6a12a52055f568f9d7cf4671dabb78ff9560ab6da230ce00ee5` |
| `sherpa-onnx-sys` | `1.13.8` | `14bbeabb73f73f1c1f4a278af0ee9ae90a19f9727482027047fb9422fa14f8fe` |

## glib

Upstream: https://github.com/gtk-rs/gtk-rs-core/pull/1343
Advisory: https://rustsec.org/advisories/RUSTSEC-2024-0429.html

Backport the upstream mutable out-pointer fix in `src/variant_iter.rs`: declare `p` mutable and
pass `&mut p` to `g_variant_get_child`. This keeps the GTK3/WebKit 0.18 API while correcting the
undefined behavior. The variant string iterator regression passed in an optimized Rust test
linked against the actual GLib 2.84.4 runtime in the development environment. The Cargo package
version remains 0.18.5; audit tools do not assess this local code as the registry release.

## sherpa-onnx-sys

Upstream: https://github.com/k2-fsa/sherpa-onnx

The upstream 1.13.8 FFI build script pins ZIP 2, affected by the ZIP extraction advisories.
The local manifest selects ZIP 9.9 instead. The build script's extraction call remains unchanged;
no downloaded binary, application API, or FFI declaration was replaced. This removes the old ZIP
implementation from the resolved dependency graph. Native ONNX library linking still needs a
platform build. There are no audit ignore entries for this patch.
