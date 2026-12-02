"""Build the Transparenta.eu directory upload using only its public package files."""

from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "plugins" / "transparenta-eu"
OUTPUT = ROOT / "dist" / "transparenta-eu.zip"
FILES = ("plugin.json", "mcp.json", "assets/logo.png")


def main():
    members = {name: (SOURCE / name).read_bytes() for name in FILES}
    OUTPUT.parent.mkdir(exist_ok=True)
    with ZipFile(OUTPUT, "w") as archive:
        for name, content in members.items():
            # ZipInfo defaults to the ZIP epoch, independent of checkout timestamps.
            entry = ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, content, compress_type=ZIP_DEFLATED)
    print(OUTPUT)


if __name__ == "__main__":
    main()
