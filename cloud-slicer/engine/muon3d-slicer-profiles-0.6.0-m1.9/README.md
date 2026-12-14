# Muon3D Slicer profile set 0.6.0-m1.9

OrcaSlicer's printer, process and filament presets for the Muon3D Slicer Engine, packed for a static site by the
engine's `tools/profiles`: every vendor of the OrcaSlicer tree the engine is built from, with the Muon3D vendor from
the engine repository's `profiles/muon3d`. Each file was read with OrcaSlicer's own loader (legacy keys translated,
values in OrcaSlicer's text), and inheritance is kept.

- `profiles/0.6.0-m1.9/index.8c8f7bc7bd07d65a.json`: the index (vendors, printers, models, the type defaults). Paths in it are relative to it.
- `profiles/0.6.0-m1.9/vendors/*.json.gz`: one bundle per vendor; `all.*.json.gz`: all of them in one file.
- `profiles/assets/`: bed models, bed textures and printer pictures, named by their sha256.
- `profiles/0.6.0-m1.9/SOURCE.json`: where the source of these files is.
- `goldens.json.gz`: sha256 of every selectable preset as OrcaSlicer flattens it, for testing a client (not served).
- `report.json`: what normalising changed, OrcaSlicer's validator, the sizes.

Serve `profiles/` as it is. The formats and the way to flatten a preset are in `docs/PROFILES.md` of
https://github.com/Muon-3D/muon3d-slicer-engine (commit 22ab25606c80ad78b9dfbe55d3c67e2fc69c46c4), and the types in its protocol package.

Licence: AGPL-3.0-only (`LICENSE`), as OrcaSlicer's profiles are distributed. The source is the per-file JSON of the
OrcaSlicer tree and of `profiles/muon3d` at the commits `SOURCE.json` names, and the build scripts.
