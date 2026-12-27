"""Scanning rules and limits for the release audit: what counts as a finding, and what is a
reviewed public example. Kept apart from the history walk so each file stays reviewable."""
import hashlib
import io
import ipaddress
import json
from pathlib import Path, PurePosixPath
import re
import tarfile
from urllib.parse import urlsplit

MAX_FILE = 32 * 1024 * 1024
# The product embeds Pi's CLI + SDK dependency closure (about 51 MiB tgz),
# while public history retains multiple reviewed releases. Increase only archive
# input/aggregate coverage; ordinary members and nesting stay bounded.
MAX_ARCHIVE = 64 * 1024 * 1024
# Public history retains successive integrity-pinned fork archives. Keep their
# aggregate scan bounded without relaxing the per-file or archive-member caps;
# The tool-efficiency archive generation exceeded the public 1088 MiB cap.
# On 2026-10-09 the maintainer approved one 64 MiB increment. The Pi 1.1.0
# fork archives (about 1169 MiB tree+history) needed a second approved 64 MiB
# increment. The codemode nested-call cap rebuild (about 1249 MiB) needed a
# third approved 64 MiB increment on 2026-10-11. For the 0.5.1 release,
# the maintainer approved 1408 MiB after measuring about 1354 MiB of coverage.
# For the 0.5.4 release, the maintainer approved one more 64 MiB increment to
# 1472 MiB after measuring 1,526,744,806 bytes (~1456 MiB) with all 434
# history fork archives registered. Further growth requires a new budget
# review. Per-file, archive, nesting and detection limits are unchanged.
MAX_EXPANDED = 1472 * 1024 * 1024
# Each fork rebuild leaves another ~32 MiB archive set in history. A history
# blob is skipped only if its exact oid is in this ledger, which only a full
# PASS run with --record-audited-archives writes. A new or replaced archive is
# always scanned. If the detection rules change, empty the ledger and rescan.
AUDITED_ARCHIVES = Path(__file__).with_name("audited-history-archives.json")
AUDITED_ARCHIVE_SHARDS = Path(__file__).with_name("audited-history-archives.d")
LEDGER_ARCHIVE = re.compile(r"^rotom/runtime/pi/vendor/[^/]+\.tgz$")
CREDENTIAL = re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{25,}|AKIA[A-Z0-9]{16}|LTAI[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{20,})\b")
PRIVATE_KEY = re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[A-Za-z0-9+/=\s]{64,}-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")
HOME_PATH = re.compile(r"(?:/Users/|/home/|[A-Z]:\\Users\\)([A-Za-z0-9_.-]+)")
EXAMPLE_USERS = {"name", "user", "me", "example", "test", "username", "your-user", "your-username", "..."}
# Exact public examples verified against upstream tags, not broad path skips.
# Keep integrity-pinned dependencies unchanged. Credential examples have a
# separate exact allowlist only for AWS's documented non-secret example key.
ROUTEROS_PUBLIC_PATHS = ("/highlight.js/es/languages/routeros.js", "/highlight.js/lib/languages/routeros.js")
PUBLIC_EXAMPLE_LINES = {
    # Pi v1.12.0 (145f6b3a): pi-env's public proxy fixtures and example paths for user ada.
    # Each source file was byte-checked against the release. Match only these exact lines.
    '6447015f424e85baeff3797ca83cc71fa1ee9c98e408b5a17c8d9a59cf0aa07c': ('packages/rotom-pi/packages/env/README.md',),
    'fca756e59501ffa8eb24aa947053fd6e9e91fb56acb6f362a70ef3a1404bfa1e': ('packages/rotom-pi/packages/env/daemon/src/http/proxy.rs',),
    '7eb4a3f62cda91f2ad41bbcda7a469d00f516c1295ef6e2e342cfef42c365440': ('packages/rotom-pi/packages/env/daemon/src/http/proxy.rs',),
    '094c9c1231edfadae0161a741c0153ab36ea91ed8317c32dc2f81a9a5d7e812b': ('packages/rotom-pi/packages/env/daemon/src/http/proxy.rs',),
    '4f0b9fcc6c7b22aff6f6dfa9d32036aa7202e07f940ec5d9d358b0d2fb5cd4e3': ('packages/rotom-pi/packages/env/daemon/src/http/proxy.rs',),
    '7a2ec66ff741b7b62e3841d32e36149c8a8b99f7e0cdab4662269d7f7686f17e': ('packages/rotom-pi/packages/env/daemon/src/http/proxy.rs',),
    '7b785299c89110d37bf93be8a8be1754a0a82556f741251b880b499726d0e19f': ('packages/rotom-pi/packages/env/daemon/src/http/proxy.rs',),
    'ba0847884086bc1d26788df80f7a83a82c8dc08c420ec0083f4b0dce0b046ddb': ('packages/rotom-pi/packages/env/daemon/src/http/tests.rs',),
    '64ab519da7ac1e0a73871d9fa63375ee9f9d0d0bf457480bfce5e472f732c451': ('packages/rotom-pi/packages/env/daemon/src/http/url.rs',),
    'f3e3b0322ded1643b2a349753a98875bd0508127f66bb97cf46c45a0431b7d53': ('packages/rotom-pi/packages/env/daemon/src/http/url.rs',),
    '0fc1182450286d0fa01a9d90b01a009dacb9bdaa3c1fc69b055db710f76d0ce7': ('packages/rotom-pi/packages/env/daemon/src/http/url.rs',),
    'af7dacae435ed95615dd7d5b6cb158f18925907163c31571692fd13b0c2d27c9': ('packages/rotom-pi/packages/env/daemon/src/http/url.rs',),
    'dee206f2224ccdd43f8f4377e2e2bd0f502638c7d78cf376ca6978c31e5d5a15': ('packages/rotom-pi/packages/env/daemon/src/http/url.rs',),
    '76a2c406e27e99d12d2b07b9f0981a2e8f0388754ae7fa3f90f9a1f6d6bb63dd': ('packages/rotom-pi/packages/env/docs/http.md',),
    'ed3ec976249d24ce7cf4fc9f294cb28020fccc20fa933ccda3518fba798a5f23': ('packages/rotom-pi/packages/env/docs/http.md',),
    '571dec385a5562f1dd321d8c5a43fb96f47486f0df7fdc380d733d812bcb2aea': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '4da0d5196d5628ba8915361d5e21a77fdabc705850de3f386701167a12f686a2': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '9f2e1950db3b880062c994433ff5ec76bf8844f684d2515676ec8c7d072e3761': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '6b4df6cd52849f3beb99a3c96df7269e552c5a95276794e8c0a189ba4cf3eb13': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '3517b0a49abe786165c3cea09fff62105ca389a20892fb98e0de6580bbbe99f5': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '183d9669de68b14f03802242d3a1763c06b14beef955e5d8c2b3a660c2d569c9': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    'c986f6a917c968cc36be397ab0e23b506326243e0108de835d173b98e514350f': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '46730a288a15b3b4b34e19ed5dbd0670f18f92e5677ece4c9c4eae1236742cb8': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    'a809f9567d9857b3dc223638ee7ca6b590d42af4c191dce4d483b6e2258f98a7': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '9f78230ce3c4f40c83b2c1894a2251d552d070f91008a4c7dea8a4689271c637': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '50658284dd35c31771fbae0c1d4efc6717eb02689ac96f96a86a81dc232d6b5e': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    'b2f5a06d3815fd2560017c1fda89b2d01ee0ed2c0272e455cae482eec4284fd9': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    'c95c9b0c696a7e2fab845aa88b4eb01481a172f560e7afc91acc5798b3733496': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    'ba3d0ff7cb2bdf587a27db58464af00eab19d47dee0b01d4acda54c481168204': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '0644ba0cdb5b520953de99051b42ce4dd82242b25490af1e74873c5f4a4db4a6': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '393ac9155d87ab86e9d5996cfa4357e174853d325778ffeb9b04d3955fd627a1': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    'd86b137eab60268191b01928c8a726994bba829a7d148e6d3f308b12119aaf00': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    'e43609664caa6bae0a9db3797ba3db0c546136f1fa9b90b8e61063ffcc68f32a': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    'b3a539edb6288d599953d1d266356fa0fd44f18c9670d5485708233b71d41646': ('packages/rotom-pi/packages/env/docs/platform-paths.json',),
    '33d9d216f0bf7a19e42928c68c5cbea678e81f41baf436af1ecd8be3158b5563': ('packages/rotom-pi/packages/env/test/paths.test.ts',),
    '4e123873dd5be3edc60d35535a71dba0cf03fdc0c9a6b6e1d105b0289785e22e': ('packages/rotom-pi/packages/env/test/paths.test.ts',),
    'a148fd409f740c90997470566e097cc2830c47e51a6f04b36c81363d82647090': ('packages/rotom-pi/packages/env/test/paths.test.ts',),
    # Synthetic test paths in blob cc500bd12bdfb05521eb3eb01662a39c907d174a;
    # current fixtures were corrected by 69e47f03. No current-tree exception.
    'd1d3cb40254fdfb86c06ce64a26b7af29a5e5dab7c0e796fadff1767b3ee17e8': ('history:cc500bd12bdf::rotom/evals/test/loop-records.test.ts',),
    '4e7f9bdee5c8a4e5116a97d57e3a8bccf72cb32b7c5c3b9db6a5bf28ae65ca52': ('history:cc500bd12bdf::rotom/evals/test/loop-records.test.ts',),
    # pi-subagents v0.52.1, docs/configuration.md
    "779a0301e59aa5687dd4285b7825a67db5c03dc7d2c71907f817a43dca3845dd": ("::package/docs/configuration.md", "/pi-subagents/docs/configuration.md", "packages/rotom-subagents/docs/configuration.md"),
    # Pi da840b6216578c2a571d0374ac6a2091a83f9d91: exact public docs/test/build examples.
    '37e0fefc8c656caea60a2f8af312b00b07f916f84038eca7ff4b4c438f0f520a': ('packages/rotom-pi/packages/coding-agent/CHANGELOG.md', '::package/CHANGELOG.md', '/node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md'),
    'b0d8b8db94e94e91faa9c9543496353b1e63047789f2bed961997a8538b39709': ('packages/rotom-pi/packages/coding-agent/docs/containerization.md', '::package/docs/containerization.md', '/node_modules/@earendil-works/pi-coding-agent/docs/containerization.md'),
    'a3306e3593a4c88ada448ce349eda0dbf01f610722835b59966547c6d657f4b0': ('packages/rotom-pi/packages/coding-agent/examples/extensions/doom-overlay/doom/build/doom.js', '::package/examples/extensions/doom-overlay/doom/build/doom.js', '/node_modules/@earendil-works/pi-coding-agent/examples/extensions/doom-overlay/doom/build/doom.js'),
    '688c3a36296727b52e735886ffd0e8a3b19ea623adc485cf67cce1ae6725efdc': ('packages/rotom-pi/packages/coding-agent/examples/extensions/overlay-qa-tests.ts', '::package/examples/extensions/overlay-qa-tests.ts', '/node_modules/@earendil-works/pi-coding-agent/examples/extensions/overlay-qa-tests.ts'),
    '2f205688f7b2b94909400bc843d6933f8bc7e07b6c732dfd8b30180193073cdb': ('packages/rotom-pi/packages/coding-agent/examples/extensions/overlay-qa-tests.ts', '::package/examples/extensions/overlay-qa-tests.ts', '/node_modules/@earendil-works/pi-coding-agent/examples/extensions/overlay-qa-tests.ts'),
    'a2c465a3a23c33b16a1c93cb8fcf2f6990fad31bb5d7acfbfd0978ef77936808': ('packages/rotom-pi/packages/coding-agent/test/footer-width.test.ts',),
    '113bfc3e5f654d1e18c52fe455c0824161396c55b41ff6cd0665c65bb6a6b9a8': ('packages/rotom-pi/packages/tui/test/terminal.test.ts',),
    '3547aa874fa468dcf24a7a330d1525f6ccbe4e47c647135f61e56e31b4c20ea2': ('packages/rotom-pi/test.sh',),
    '2a4e41bc55351125f9dd0e7e2628b607d3e2a6b779853bf37e9602445b5086de': ('packages/rotom-pi/test.sh',),
    # highlight.js 11.12.0, src/languages/routeros.js
    "fbb6ac264a5eb158e5e8b293c95fc236c9dfbccd50297bbe012e4f8cde6d6514": ROUTEROS_PUBLIC_PATHS,
    "baedd93454523f52e6564baf2c2c0831858aa23008718399536b7894688a1969": ROUTEROS_PUBLIC_PATHS,
    "5bbbf02a9a3751025094c466dbfe5b4cd7348de1bf73442120c8939d735e33c8": ROUTEROS_PUBLIC_PATHS,
}


PI_PUBLIC_EXAMPLES = json.loads(Path(__file__).with_name('pi-public-examples.json').read_text())
PUBLIC_EXAMPLE_LINES.update({key: tuple(paths) for key, paths in PI_PUBLIC_EXAMPLES['examples'].items()})


def is_public_example(path, line):
    return path.endswith(PUBLIC_EXAMPLE_LINES.get(hashlib.sha256(line.encode()).hexdigest(), ()))
URL = re.compile(r"https?://[^\s\"'<>`]+")
IPV4 = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
PRIVATE_NETWORKS = [ipaddress.ip_network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")]


class Audit:
    def __init__(self, deny_terms=()):
        self.deny_terms = tuple(term for term in deny_terms if term)
        self.findings = []
        self.files = 0
        self.expanded = 0
        self.public_examples = 0
        self.commits = 0
        self.skipped_audited_archives = 0
        self.ledger_archives = {}

    def add(self, path, rule, value="", line=None):
        self.findings.append({"path": path, "rule": rule, "line": line,
                              "digest": hashlib.sha256(value.encode()).hexdigest()[:12] if value else None})

    def scan(self, path, data, depth=0):
        self.files += 1
        self.expanded += len(data)
        archive_input = path.endswith((".tgz", ".tar.gz"))
        if len(data) > (MAX_ARCHIVE if archive_input else MAX_FILE) or self.expanded > MAX_EXPANDED:
            raise ValueError("audit size budget exceeded; coverage incomplete")
        parts = PurePosixPath(path.split("::")[-1]).parts
        if any(part in {".git", ".pi", ".eval", ".DS_Store"} for part in parts):
            self.add(path, "private-state-path")
        basename = parts[-1] if parts else ""
        if basename in {"auth.json", "credentials.json", ".npmrc", ".env"} or (basename.startswith(".env.") and basename != ".env.example") or basename.endswith((".jsonl", ".log")):
            self.add(path, "private-data-file")
        if archive_input:
            if depth >= 3:
                raise ValueError("archive nesting budget exceeded; coverage incomplete")
            with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
                for member in archive:
                    name = PurePosixPath(member.name)
                    if name.is_absolute() or ".." in name.parts or not (member.isfile() or member.isdir()):
                        self.add(path, "unsafe-archive-entry")
                        continue
                    if member.isfile():
                        if member.size > MAX_FILE:
                            raise ValueError("archive member exceeds audit budget")
                        self.scan(path + "::" + member.name, archive.extractfile(member).read(MAX_FILE + 1), depth + 1)
            return
        try:
            text = data.decode("utf8")
        except UnicodeDecodeError:
            return  # Binary inventory is checked, but this is not OCR/binary secret detection.
        for rule, pattern in (("credential-shape", CREDENTIAL), ("private-key-block", PRIVATE_KEY)):
            for match in pattern.finditer(text):
                number = text.count("\n", 0, match.start()) + 1
                line = text.splitlines()[number - 1]
                paths = PI_PUBLIC_EXAMPLES['credentialExamples'].get(hashlib.sha256(line.encode()).hexdigest(), [])
                if rule == 'credential-shape' and path.endswith(tuple(paths)):
                    self.public_examples += 1
                else:
                    self.add(path, rule, match[0], number)
        for match in HOME_PATH.finditer(text):
            number = text.count("\n", 0, match.start()) + 1
            line = text.splitlines()[number - 1]
            if is_public_example(path, line):
                self.public_examples += 1
            elif match[1].lower() not in EXAMPLE_USERS:
                self.add(path, "personal-home-path", match[0], number)
        for number, line in enumerate(text.splitlines(), 1):
            for term in self.deny_terms:
                if term.casefold() in line.casefold():
                    self.add(path, "private-marker", term, number)
            for match in URL.finditer(line):
                try:
                    url = urlsplit(match[0]); host = url.hostname or ""
                except ValueError:
                    continue
                if re.search(r"\.(?:corp|internal|intranet|local)$", host, re.I):
                    if is_public_example(path, line):
                        self.public_examples += 1
                    else:
                        self.add(path, "internal-host", host, number)
                if url.username or url.password:
                    if host not in {"example.com", "example.invalid", "example.test"}:
                        if is_public_example(path, line):
                            self.public_examples += 1
                        else:
                            self.add(path, "url-credentials", match[0], number)
            for match in IPV4.finditer(line):
                try:
                    address = ipaddress.ip_address(match[0])
                except ValueError:
                    continue
                if not any(address in network for network in PRIVATE_NETWORKS):
                    continue
                if is_public_example(path, line):
                    self.public_examples += 1
                    continue
                # RFC1918 range declarations are public notation, not host data.
                if any(line[match.start():].startswith(str(network)) for network in PRIVATE_NETWORKS):
                    continue
                self.add(path, "private-network-address", match[0], number)
