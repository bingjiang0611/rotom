"""Audit a full single-branch release clone in bounded partitions, including tags."""
from pathlib import Path

from audit_history_rules import audit_identities, audit_objects, git, history_objects, load_audited_archives
from audit_rules import Audit


def main():
    root = Path.cwd()
    if git(root, "rev-parse", "--is-shallow-repository").strip() != b"false":
        raise ValueError("full history required")
    commits = git(root, "log", "--all", "--format=%H%x09%ae%x09%ce").decode().splitlines()
    if not commits:
        raise ValueError("no commits")
    objects = history_objects(root, ["--all"])
    for row in commits:
        objects[row.split("\t")[0]] = "commit-message"
    identity = Audit([])
    audit_identities(commits, identity)
    if identity.findings:
        raise ValueError("non-public identity")
    # Split at the previously audited 0.5.4 baseline. Every object from --all
    # belongs to exactly one group. Each pass retains the auditor's size limits.
    base = history_objects(root, ["dedffaf0292e144589daf9e92407fdfe72025cc4"])
    ledger = load_audited_archives()
    checked = 0
    for earlier in (True, False):
        group = {oid: name for oid, name in objects.items() if (oid in base) == earlier}
        audit = Audit([])
        audit_objects(root, audit, group, ledger)
        if audit.findings:
            raise ValueError(f"history blocked: {len(audit.findings)} findings")
        checked += len(group)
        print(f"history: objects={len(group)} bytes={audit.expanded} reviewed={audit.skipped_audited_archives}")
    if checked != len(objects):
        raise ValueError("incomplete history")
    print(f"history passed: {len(commits)} commits, {checked} objects")


if __name__ == "__main__":
    main()
