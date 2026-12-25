# Security

## Reporting a problem

Do not put the details of a security problem in a public issue.

1. Open the repository's **Security** tab on GitHub and choose **Report a vulnerability** (private reporting), if it is shown.
2. If it is not shown, open an issue that only says you have a security report and asks for a private way to send it. Do not include the details.

Say which version you ran (`GET /api/ping` shows it), what you did, and what happened.

## Supported versions

Only the latest release gets fixes. At the time of writing that is 1.5.x. Older releases are not patched.

## How Swarm IDE trusts requests

Swarm IDE is a server that runs on your own computer. It can run code, write and delete files in your projects, and open a shell. Treat the port like a remote-control for your user account.

In plain words:

- **By default only this computer can reach it.** The server listens on `127.0.0.1:3000`.
- **A request from this computer needs no sign-in.** The server calls a request "loopback" when the network address it came from is `127.0.0.1` or `::1`. Loopback is trusted. Any program, and any other user, on your computer can call the whole API, including `POST /api/execute` and the terminal. Set `SWARM_REQUIRE_LOGIN=1` to ask for a sign-in on this computer too.
- **A browser page on another site cannot drive it.** The server checks the `Host` header (against DNS rebinding) and the `Origin` header on every request that changes something, and on terminal WebSockets. There is no CORS.
- **Phone access is opt-in.** `BIND_HOST=0.0.0.0` (`npm run dev:lan`) listens on all network interfaces. Then every request from another device must be signed in, accounts can only be created on this computer, and the terminal stays closed unless `SWARM_REMOTE_TERMINAL=1`.
- **The connection is plain HTTP.** There is no TLS. On a network you do not trust, a password or session token can be read in transit. Use phone access only on a network you trust.
- **A reverse proxy on this computer breaks the loopback rule.** The server looks at the socket address, not at `X-Forwarded-For`. If a proxy on the same computer forwards outside traffic to the server, that traffic looks like loopback and needs no sign-in. Do not put one in front.
- **Keys.** Keys saved to a Swarm account are encrypted with that account's password. Keys saved for the machine are plain text in the key file (`.env` or `.nim_keys` in the data folder). Keys are only ever returned masked by the API.

Never expose the port to a network you do not trust, and never to the internet.

The routes and who may call each one are in [docs/api.md](docs/api.md).

## Removed scripts

`swarm-orchestrator.sh` and `setup.sh` were removed. The orchestrator loaded a key file into the shell with `source` (which runs whatever the file holds) and printed the first characters of keys. Nothing in the app called either script. The app reads its key file by itself, so nothing replaces them.

## Dependencies

The direct production dependencies and their licences are in [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES).
