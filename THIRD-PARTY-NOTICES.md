# Third-party notices

This bundle redistributes the following third-party components.

## dsh-flclash

- Project: `@local/dsh-flclash` (version 1.1.5-local.1), the upstream DSH plugin this project was ported from.
- License: GPL-3.0.
- Used for: the controller logic adapted into `lib/app.mjs` (from upstream `host/app.js`) and `lib/mihomo.js` (from upstream `host/mihomo.js`); `bin/mihomo`, `data/*`, `lib/js-yaml.mjs` and `LICENSE` are byte-identical copies from the upstream bundle.
- Magpie host bridge, proxy takeover, the FlClash-style page, live latency-test progress and the overview "current node" display are new in this project.

## FlClash

- Project: FlClash — https://github.com/chen08209/FlClash
- Source used: `flclash/SourceCode/FlClash-main` in the original author's workspace.
- License: GPL-3.0.
- Used for: the overall feature model (subscription profiles, node selection, latency testing) and the GeoIP / GeoSite / ASN data files under `data/` (via dsh-flclash). The plugin icon is a self-drawn SVG (`page/icon.svg`); FlClash's original `icon.png` is not bundled.

## mihomo

- Project: MetaCubeX/mihomo — https://github.com/MetaCubeX/mihomo
- Version: v1.19.33, darwin arm64 build (`bin/mihomo`).
- License: GPL-3.0.
- Used for: `bin/mihomo`, the local proxy core launched by this plugin.
- Source: https://github.com/MetaCubeX/mihomo/tree/v1.19.33

## js-yaml

- Project: nodeca/js-yaml — https://github.com/nodeca/js-yaml
- License: MIT.
- Used for: parsing imported Clash / Mihomo YAML profiles (bundled as `lib/js-yaml.mjs`).

## GeoIP / GeoSite / ASN / MMDB data

- Files: `data/GeoIP.dat`, `data/GeoSite.dat`, `data/ASN.mmdb`, `data/geoip.metadb`.
- Origin: `GeoIP.dat`, `GeoSite.dat` and `ASN.mmdb` are copied from the FlClash source tree's `assets/data/` directory. `geoip.metadb` is the MetaCubeX/meta-rules-dat release build (https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.metadb).
- Upstream data projects include MetaCubeX/meta-rules-dat, Loyalsoldier/v2ray-rules-dat and the MaxMind/ASN data used by those projects; consult their licenses for redistribution terms.

## Full license text

The complete GPL-3.0 text is in `LICENSE` (copied from the FlClash source tree).
