"""Generate a small valid MP3 for manual testing:

    python -m tools.make_test_mp3 440 /tmp/tone.mp3
"""

from __future__ import annotations

import math
import struct
import sys

import lameenc


def main(freq: float, out_path: str, seconds: float = 0.8) -> None:
    rate = 24000
    total = int(rate * seconds)
    pcm = b"".join(
        struct.pack(
            "<h",
            int(0.25 * 32767 * math.sin(2 * math.pi * freq * i / rate)),
        )
        for i in range(total)
    )
    enc = lameenc.Encoder()
    enc.set_bit_rate(64)
    enc.set_in_sample_rate(rate)
    enc.set_channels(1)
    enc.set_quality(2)
    with open(out_path, "wb") as fh:
        fh.write(enc.encode(pcm) + enc.flush())
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main(float(sys.argv[1]), sys.argv[2])
