# Third-party notices

rotom 的根产品许可证尚未确定（当前 `UNLICENSED`）；此状态不改变下列第三方各自的许可证。公开发布前仍需完成全量传递依赖与分发通知审查。

## Direct runtime dependencies

| Package | Version | Declared license | Distribution |
|---|---|---|---|
| `@earendil-works/pi-coding-agent`, `pi-agent-core`, `pi-ai`, `pi-tui`, `pi-telemetry`, `pi-codemode`, `pi-mcp`, `pi-schema` (all under `@earendil-works`; `pi-schema` carries its own `THIRD_PARTY_NOTICES/` for the TypeBox-derived parts) | `1.12.0-rotom.1` | MIT | In-repository Pi fork (`packages/rotom-pi/`), built into integrity-pinned archives and installed under `runtime/pi/node_modules/` |
| `@injaneity/pi-computer-use` | `0.5.1-rotom.21` | MIT | Independently maintained fork (`packages/rotom-computer-use/`), included from its integrity-pinned vendor archive |
| `@juicesharp/rpiv-ask-user-question` | `2.15.0` | MIT | Included under `extensions/third-party/node_modules/` |
| `@narumitw/pi-goal` | `0.54.4-rotom.14` | MIT | Independently maintained fork (`packages/rotom-goal/`), included from its integrity-pinned vendor archive |
| `pi-background` (Copyright (c) 2026 Thomas van Dongen) | `0.4.8-rotom.5` | MIT | Maintained import (`packages/rotom-background/`), included from its integrity-pinned vendor archive |
| `pi-context-view` | `0.8.3` | MIT | Included unmodified under `extensions/third-party/node_modules/` |
| `pi-subagents` | `0.52.1-rotom.17` | MIT | Independently maintained Subagent source, included from its integrity-pinned vendor archive |
| `sol-pi` (SoL-Pi, Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES) | `0.1.1-rotom.11` | MIT | Maintained import (`packages/rotom-sol-pi/`), included from its integrity-pinned vendor archive |

Each included extension retains its original `LICENSE` and package metadata; transitive dependency notices remain in their installed package directories. The modified Subagent, Computer Use, Goal, SoL-Pi and Background archives' origin and scope are documented in `extensions/third-party/vendor/README.md` and each fork's `package/UPSTREAM.md`. Shipping the complete dependency does not enable its unselected tools, templates, or skills.

## Qoder authentication and legacy inference reference

`extensions/qoder/catalog-auth.mjs` adapts the COSY header construction described in [9router PR #2952](https://github.com/decolua/9router/pull/2952), revision `d2fd11b11698795a2c4479ef6906304f22162475`, `open-sse/protocol/qoder/cosy.js` and its public server key. This is an unmerged third-party interoperability reference, not official Qoder support. `extensions/qoder/legacy.mjs` additionally adapts the body/encoding protocol in that revision's `body.js`, `chat.js` and `encoding.js` for the explicitly allowlisted legacy inference routes. Sonus's observed opaque state is preserved rather than discarded; completion is never inferred from EOF alone. It performs single model-generation requests, not a hosted agent loop or automatic fallback. No installed CLI or WASM is included.

```text
MIT License

Copyright (c) 2024-2026 decolua and contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Pi license

Source: [Pi repository LICENSE](https://github.com/earendil-works/pi/blob/abe508e1b89912adde45528136c3221eb69acdd7/LICENSE). All seven fork archives retain this LICENSE and upstream metadata. `runtime/pi/fork-build.json` records the upstream revision, maintained source/builder digests and archive integrities. The fork retains Rotom's model picker, UI, Qoder integration and product update behavior. Built-in MCP activates only user-configured servers. This is not an official Pi release. Source provenance and maintenance instructions are in `packages/rotom-pi/FORK.json` and `ROTOM-FORK.md` in the source repository.

```text
MIT License

Copyright (c) 2025 Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
