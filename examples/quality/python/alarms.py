from decoder import decode


def overheated(payload, limit=30):
    return decode(payload) >= limit
