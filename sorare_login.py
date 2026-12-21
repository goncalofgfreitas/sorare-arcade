"""One-time Sorare sign-in, run by you in Anaconda Prompt:  python sorare_login.py

It asks for your email and password in the terminal (the password is not shown or saved),
signs in the same way as your Scriptable script, and stores only the resulting session
token in Windows Credential Manager. The pipeline then reads that token to fetch your
cards. Run it again when the token expires.
"""
import getpass
import json
import os
import sys

import bcrypt
import keyring
import requests

from config import SORARE_URL
from step5_sorare_schema import get_key

AUD = "sorare_nba_pipeline"
SERVICE = "sorare_nba_pipeline"

SIGN_IN = """
mutation SignIn($input: signInInput!) {
  signIn(input: $input) {
    currentUser { slug }
    jwtToken(aud: "%s") { token expiredAt }
    otpSessionChallenge
    errors { message }
  }
}""" % AUD


def main():
    key = get_key()
    email = input("Sorare email: ").strip()
    password = getpass.getpass("Sorare password (not shown): ")
    salt = requests.get(f"https://api.sorare.com/api/v1/users/{email}", timeout=30).json()["salt"]
    hashed = bcrypt.hashpw(password.encode(), salt.encode()).decode()
    del password

    headers = {"Content-Type": "application/json", "APIKEY": key or ""}
    r = requests.post(SORARE_URL, headers=headers, timeout=30,
                      json={"query": SIGN_IN, "variables": {"input": {"email": email, "password": hashed}}})
    res = r.json()["data"]["signIn"]

    if not res.get("jwtToken") and res.get("otpSessionChallenge"):
        code = input("Two-factor code from your authenticator app: ").strip()
        r = requests.post(SORARE_URL, headers=headers, timeout=30, json={
            "query": SIGN_IN,
            "variables": {"input": {"otpSessionChallenge": res["otpSessionChallenge"], "otpAttempt": code}}})
        res = r.json()["data"]["signIn"]

    jwt = res.get("jwtToken")
    if not jwt:
        sys.exit("Sign-in failed: " + json.dumps(res.get("errors")))
    keyring.set_password(SERVICE, "jwt", json.dumps({**jwt, "aud": AUD}))
    print(f"Signed in as {res['currentUser']['slug']}. Token saved, valid until {jwt['expiredAt']}.")


if __name__ == "__main__":
    main()
