"""Compare the installed product with every regular file of the release archive."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tarfile


def compare(archive, installed, maintenance=False):
    expected = {}
    size = 0
    with tarfile.open(archive, "r:gz") as package:
        for item in package:
            if item.isdir():
                continue
            name = item.name.removeprefix("package/")
            if (item.name == name or not item.isfile() or Path(name).as_posix() != name
                    or Path(name).is_absolute() or ".." in Path(name).parts or name in expected):
                raise ValueError("unexpected archive member")
            expected[name] = hashlib.file_digest(package.extractfile(item), "sha256").digest()
            size += item.size
    actual = {str(p.relative_to(installed)) for p in installed.rglob("*") if p.is_file() or p.is_symlink()}
    missing = expected.keys() - actual
    extra = actual - expected.keys()
    different = 0
    for name in expected.keys() & actual:
        path = installed / name
        if path.resolve() != path or not path.is_file():
            raise ValueError("unexpected installed link or file type")
        with path.open("rb") as stream:
            different += hashlib.file_digest(stream, "sha256").digest() != expected[name]
    if not expected or missing or different or (extra and not maintenance):
        raise ValueError(f"missing={len(missing)} different={different} extra={len(extra)}")
    stamp = json.loads((installed / "build-info.json").read_text())
    if stamp["commit"] != os.environ["EXPECTED_SHA"] or stamp["dirty"] is not False:
        raise ValueError("wrong build identity")
    if json.loads((installed / "package.json").read_text())["version"] != os.environ["VERSION"]:
        raise ValueError("wrong version")
    return {"files": len(expected), "unpackedBytes": size, "missing": 0, "different": 0}


if __name__ == "__main__":
    print(json.dumps(compare(Path(sys.argv[1]), Path(sys.argv[2]).resolve(), sys.argv[3:] == ["maintenance"])))
