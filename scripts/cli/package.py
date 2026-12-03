#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
"""Packs the built program into a release archive the same way every time.

    python3 scripts/cli/package.py <program> <archive.tar.gz|archive.zip>
    python3 scripts/cli/package.py --extract <archive> <program>

Times, owners and order are fixed, so an archive changes only when the program does.
SOURCE_DATE_EPOCH sets the file time (git log -1 --format=%ct); it defaults to 1 January 1980.
Comparing a rebuild is best done on the programs themselves (--extract): compression libraries
can differ between machines even when the program inside is identical.
"""
import gzip
import io
import os
import sys
import tarfile
import time
import zipfile


def pack(program: str, archive: str) -> None:
    data = open(program, "rb").read()
    name = os.path.basename(program)
    epoch = int(os.environ.get("SOURCE_DATE_EPOCH", "315532800"))
    if archive.endswith(".tar.gz"):
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as tar:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o755
            info.mtime = epoch
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            tar.addfile(info, io.BytesIO(data))
        with open(archive, "wb") as out:
            # No file name and a zero time in the gzip header.
            with gzip.GzipFile(filename="", mode="wb", fileobj=out, mtime=0, compresslevel=9) as gz:
                gz.write(raw.getvalue())
    elif archive.endswith(".zip"):
        info = zipfile.ZipInfo(name, date_time=time.gmtime(max(epoch, 315532800))[:6])
        info.compress_type = zipfile.ZIP_DEFLATED
        info.create_system = 0
        info.external_attr = 0
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr(info, data, compresslevel=9)
    else:
        sys.exit(f"unknown archive type: {archive}")


def extract(archive: str, program: str) -> None:
    if archive.endswith(".tar.gz"):
        with tarfile.open(archive, "r:gz") as tar:
            member = tar.getmember("buraq")
            data = tar.extractfile(member).read()
    else:
        with zipfile.ZipFile(archive) as zf:
            data = zf.read("buraq.exe")
    open(program, "wb").write(data)


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--extract":
        extract(sys.argv[2], sys.argv[3])
    elif len(sys.argv) == 3:
        pack(sys.argv[1], sys.argv[2])
    else:
        sys.exit(__doc__)
