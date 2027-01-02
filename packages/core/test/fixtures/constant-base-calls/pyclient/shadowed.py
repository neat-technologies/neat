import requests

BASE = "http://users"


def items(BASE):
    # This BASE is the caller's, known only at runtime: not the module's constant.
    return requests.get(BASE + "/v1/items")
