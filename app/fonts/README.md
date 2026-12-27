# Bundled Fonts

Exact SHA-256 hashes, `@font-face` rules, and `THIRD-PARTY-NOTICES.txt` attribution are verified by `test/native/fontPackage.test.ts`.

| File | Upstream provenance |
| --- | --- |
| `InterVariable.woff2` / `Inter-LICENSE.txt` | `rsms/inter` v4.1 commit `e3a3d4c5` (`docs/font-files/InterVariable.woff2`) |
| `RobotoMono-Variable.ttf` / `RobotoMono-LICENSE.txt` | `google/fonts` commit `aa24661a` (`ofl/robotomono/RobotoMono[wght].ttf`) |

The build adds `InterVariable-legacy.woff2` for Tizen 4.0 to 7.0: the same Inter with its optical size axis renamed ([`scripts/lower-font.ts`](../../scripts/lower-font.ts)).

Apple TV draws SF Pro / SF Mono, whose license forbids embedding here, and Samsung TVs ship no monospaced system font.
