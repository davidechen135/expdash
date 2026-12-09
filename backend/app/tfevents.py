"""Minimal TensorBoard event-file reader (scalars only), no TensorFlow needed.

Event files are TFRecords: [u64 length][u32 crc][data][u32 crc]. `data` is an
`Event` protobuf; scalars live in Event.summary.value[i] as `simple_value`
(torch / tensorboardX / SB3) or as a one-element `tensor` (TF2 writers).
"""
from __future__ import annotations

import struct


def _varint(b: bytes, i: int) -> tuple[int, int]:
    shift = result = 0
    while True:
        byte = b[i]
        i += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, i
        shift += 7


def _fields(b: bytes):
    """Yield (field_number, wire_type, value) for a protobuf message."""
    i, n = 0, len(b)
    while i < n:
        key, i = _varint(b, i)
        field, wt = key >> 3, key & 7
        if wt == 0:
            v, i = _varint(b, i)
        elif wt == 1:
            v, i = b[i : i + 8], i + 8
        elif wt == 2:
            ln, i = _varint(b, i)
            v, i = b[i : i + ln], i + ln
        elif wt == 5:
            v, i = b[i : i + 4], i + 4
        else:  # groups (3/4) are not used by Event
            raise ValueError(f"unsupported wire type {wt}")
        yield field, wt, v


def _tensor_scalar(b: bytes) -> float | None:
    dtype, content = 0, None
    for f, wt, v in _fields(b):
        if f == 1 and wt == 0:
            dtype = v
        elif f == 4 and wt == 2:
            content = v
        elif f == 5:  # float_val
            return struct.unpack("<f", v)[0] if wt == 5 else struct.unpack("<f", v[:4])[0] if v else None
        elif f == 6:  # double_val
            return struct.unpack("<d", v)[0] if wt == 1 else struct.unpack("<d", v[:8])[0] if v else None
        elif f == 7 and wt == 0:  # int_val
            return float(v)
    if content:
        if dtype == 1 and len(content) == 4:
            return struct.unpack("<f", content)[0]
        if dtype == 2 and len(content) == 8:
            return struct.unpack("<d", content)[0]
    return None


def parse_event(data: bytes) -> tuple[float | None, int, list[tuple[str, float]]]:
    wall, step, scalars = None, 0, []
    for f, wt, v in _fields(data):
        if f == 1 and wt == 1:
            wall = struct.unpack("<d", v)[0]
        elif f == 2 and wt == 0:
            step = v
        elif f == 5 and wt == 2:  # summary
            for sf, swt, sv in _fields(v):
                if sf != 1 or swt != 2:
                    continue
                tag, val = None, None
                for vf, vwt, vv in _fields(sv):
                    if vf == 1 and vwt == 2:
                        tag = vv.decode("utf-8", "replace")
                    elif vf == 2 and vwt == 5:
                        val = struct.unpack("<f", vv)[0]
                    elif vf == 8 and vwt == 2 and val is None:
                        val = _tensor_scalar(vv)
                if tag is not None and val is not None:
                    scalars.append((tag, val))
    return wall, step, scalars


def read_records(buf: bytes) -> tuple[list[bytes], int]:
    """Split complete records; returns (records, bytes consumed). A trailing
    partial record (file still being written) is left for the next read."""
    out, i, n = [], 0, len(buf)
    while i + 12 <= n:
        (length,) = struct.unpack("<Q", buf[i : i + 8])
        end = i + 12 + length + 4
        if end > n:
            break
        out.append(buf[i + 12 : i + 12 + length])
        i = end
    return out, i


def parse_scalars(buf: bytes) -> tuple[dict[str, list[tuple[int, float, float | None]]], int]:
    """-> ({tag: [(step, value, wall_time)]}, consumed bytes)"""
    series: dict[str, list[tuple[int, float, float | None]]] = {}
    recs, used = read_records(buf)
    for rec in recs:
        try:
            wall, step, scalars = parse_event(rec)
        except (IndexError, ValueError, struct.error):
            continue  # skip a corrupt record rather than failing the whole file
        for tag, val in scalars:
            series.setdefault(tag, []).append((step, val, wall))
    return series, used
