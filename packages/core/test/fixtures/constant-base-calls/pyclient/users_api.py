import requests
import httpx

BASE = "http://users"


def get_user(user_id):
    return requests.get(BASE + "/users/" + user_id)


def delete_user(user_id):
    return requests.delete(f"{BASE}/users/{user_id}")


def health():
    return httpx.get(url=f"{BASE}/users/health")
