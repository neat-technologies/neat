---
name: recon-sign-in
description: Draft. How Recon opens the pages behind an app's sign-in (ADR-350, neat#2761). NEAT signs a made-up person in to a throwaway copy of the app, through the app's own sign-up form when it keeps its own users, or through a stand-in for Clerk. The app's own check stays on, no customer key is asked for or used, and a page counts as opened behind sign-in only when it sent NEAT to sign-in before. Nothing here is built.
governs:
  - "packages/core/src/sandbox/sign-in*.ts"
  - "packages/core/test/sandbox-sign-in*.test.ts"
adr: [ADR-350, ADR-294, ADR-347]
enforcement: [review]
---

# Recon sign-in contract

Draft, for Deniz to decide with [ADR-350](../decisions.md). Nothing here is built. It adds to [`recon-ui.md`](./recon-ui.md) (which pages, and what opened means) and [`sandbox-qa.md`](./sandbox-qa.md) (the containers, the stub and the seeded database), and changes neither.

## 1. What it never does

- It never turns off, skips or edits the app's own check, and never edits the repository's code.
- It never asks for, reads or uses a customer's provider key, account or people. Everything is made up for the run and removed with it.
- It never counts a page as opened when NEAT only saw the sign-in page, or a refusal.
- It never reaches the real provider, and never falls back to it.

## 2. Proof of sign-in

- Each side visits its pages signed out first, in the browser, then signed in.
- **Sign-in worked on a side** when at least one page sent NEAT to sign-in signed out and opens signed in. Landing on a dashboard, a cookie or a 200 isn't proof.
- **A page counts as opened behind sign-in** only when that same page went to sign-in before. One that opens both ways is an ordinary page.
- **A page that breaks signed in** counts as broken only when sign-in was proven on base. On head, the same page must have gone to sign-in signed out and no longer do so.
- No proof on base: every page that went to sign-in stays "redirects to sign-in", and the result says why signing in didn't work (section 8).

## 3. The address

- The browser opens the app at `http://localhost:<port>`, and that name leads to the app's container. At a container name a browser drops cookies marked `secure`, so nobody stays signed in.
- The port is the app's own. The app sees `localhost` as the host and the origin.
- What follows from it:
  - An address the app builds from the request points to `localhost`, which the browser can follow.
  - Any public address the app needs in its settings is set to the same one.
  - A list of allowed origins (CORS) that lacks `localhost` refuses NEAT's browser. That page is not tested.
  - A second service the browser would call on its own name or port isn't reached. That page is not tested.
  - An app that refuses every host but its own is not tested, with that reason. NEAT doesn't pretend to be the real host in the first version.
- The signed-out visit uses the same address, so the two visits differ in the session only.

## 4. The guard

- **Exact hosts.** The run's stand-in serves the exact host names its provider needs, and no pattern. For Clerk: `api.clerk.com` and one host under `.test` that NEAT's own key names.
- **Resolved to the stand-in.** Inside the run's network those names lead to the stand-in only. The network has no route out, so a mistake fails instead of reaching the real host.
- **The browser's proxy** opens a TLS connection to those exact hosts on port 443, and refuses every other one, as today.
- **The certificate** is made for the run and covers those hosts only. Only the run's app and browser trust it. The authority's private key never leaves the stand-in's container.
- **A permanent test** holds a control: a request to a host that isn't on the list is refused and written down, in the same run where one on the list succeeds. Without both halves the test fails.

## 5. Keys and settings

- NEAT's settings replace the repository's for the provider, in the image build as well as at start, because a browser key is built into the app's files.
- Keys and tokens are made per run and side, held in memory, and never written to a verdict, a log or an artifact. The app's log is searched for them before any of it is kept.

## 6. Apps that keep their own users

- NEAT opens the app's sign-up page, fills in the one form that asks for a password, by what each field says it is, and sends it. Names, emails (`@example.test`) and passwords are made up.
- It needs a seeded database ([`sandbox-qa.md`](./sandbox-qa.md)). Without one: not tested.
- A sign-up that wants an emailed code, an invitation, a payment, a captcha or anything NEAT doesn't recognise: not tested, with that reason.

## 7. Clerk

- **Supported versions are a list in data**, each entry one NEAT has run in its own containers. Any other version is not tested, and the result names the version. It is never broken.
- **The stand-in** answers the calls those versions make: the keys, the person, the organization and membership, the browser's session, and the round trip a development key starts.
- **Clerk's browser scripts** (`@clerk/clerk-js` and `@clerk/ui`) are fetched from npm before the run, at a pinned version and checked against a pinned hash. They aren't bundled into a NEAT package. Both are MIT.
- **Whose error it is.** An error from the provider's own script, a call the stand-in has no answer for, or a script that didn't load makes the page not tested, with that reason. An error thrown by the app's own code still counts as broken.

## 8. Broken, and not tested

- **Opened twice.** A signed-in page that breaks is opened again in a fresh browser context before it's called broken. Broken once and fine once is not tested: "it broke once and then opened".
- **The same refusal on both versions** (a 404, a 403 or a redirect) is not tested, with the reason. It's never opened and never helps a pass.
- **What people read** says what wasn't tested, then why, in plain words:
  - "3 pages behind sign-in weren't tested: NEAT couldn't sign up, because the form asks for a code sent by email."
  - "3 pages behind sign-in weren't tested: NEAT doesn't know this version of Clerk yet (8.1.0)."
  - "/workspace/:id wasn't tested: it answered 404 on both versions, so the made-up person may have no workspace."
- A page that breaks signed in is reported and doesn't block, as other declared pages do. Deniz decided this on 2 January 2027, to look at again after more apps (ADR-350).

## 9. Apps with a provider and their own records

A provider signs the person in, and the app keeps its own user, workspace, membership and role. **Nobody has measured this case yet.**

| What such a page needs | First version |
|---|---|
| A user, a workspace and a membership with the right role | Only when the app makes the user on the first signed-in page, and the workspace from one plain form |
| An id in the address | Only ids the app itself shows NEAT: an address it lands on after that form, or a link on a page it opened |
| A particular host or origin | No, beyond `localhost` |
| A particular database login or a verified certificate | No |

- **The plain form:** when a signed-in page shows one text field and one button that creates or continues, NEAT fills it in once per side. NEAT never writes the app's records into its database itself.
- **Records made from the provider's webhook** are not in the first version. The stand-in can sign one with the run's own key and the provider's library accepts it. What's open is which address to send it to, which events the app waits for, and in what order.
- Anything else here is not tested, with its reason.
