"""Decode a single sensor message, with an optional JSON accelerator."""
from math import isfinite

try:
    import ujson as parser
except ImportError:
    import json as parser


def decode(payload):
    value = parser.loads(payload)["celsius"]
    if type(value) not in (float, int) or not isfinite(value):
        raise ValueError("expected a finite temperature in Celsius")
    return value
