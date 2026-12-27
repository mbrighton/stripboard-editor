# Running it on a home NAS

A private copy for use on your own network. Written for a QNAP TS-251 (Intel, 64-bit) with Container Station 3, but any amd64 machine with Docker Compose will do.

It serves HTTPS because the editor needs it: browsers withhold the functions it uses to add parts, save and log in from plain `http://` pages. The NAS makes its own certificate, so there is no domain, no open port on the router and nothing to renew. Each computer has to trust that certificate once.

Pages, print QR codes and share links use the NAS's address, the public site's analytics are left out, and the assistant connection (Agent button) is on.

## Set up

1. On the NAS, install **Container Station** from App Center, and turn on SSH under Control Panel > Network & File Services > Telnet / SSH.
2. Copy this folder to the NAS, for example to the `Container` shared folder as `stripboard-nas`. If you have `images.tar.gz`, keep it in the folder: the NAS then has nothing to build. Building needs the whole repository and more memory than a small NAS has.
3. Log in over SSH with an administrator account and run, with your NAS's own name:

   ```
   cd /share/Container/stripboard-nas
   sudo sh setup.sh <nas-name>.local
   ```

   If your computers cannot find `<nas-name>.local`, use the NAS's IP address instead, and reserve that address in your router so it does not change.
4. Copy `stripboard-root.crt` from the folder to your computer and trust it:
   - **Mac:** open it to add it to Keychain Access, find "Caddy Local Authority", open it, and under Trust choose "Always Trust". Restart the browser.
   - **Firefox:** Settings > Privacy & Security > View Certificates > Authorities > Import.
   - **iPhone or iPad:** send it to the device and install the profile, then turn it on under Settings > General > About > Certificate Trust Settings.
5. Open `https://<nas-name>.local:16443` and register an account. Accounts are separate from stripboard-editor.com. To bring a project over, export it there as a project file and import it here.

Do not forward port 16443 on the router: anyone who can reach the site can register.

## Assistant connection

The relay (`src/mcp`) runs on your computer, not on the NAS. Tell it to accept the NAS's address:

```
claude mcp add stripboard -e STRIPBOARD_MCP_ORIGINS=https://<nas-name>.local:16443 -- node /path/to/stripboard-editor/src/mcp/dist/mcp/src/index.js
```

Use Chrome or Firefox. Safari does not let an HTTPS page reach the relay.

## Looking after it

- **Back up** the whole folder. `data/` holds the projects and accounts, `.env` the secret key, and `caddy-data/` the certificate authority. Keep `.env` and `caddy-data/` private.
- **Update:** put the new `images.tar.gz` in the folder and run `sudo sh setup.sh` again. Your data and address are kept.
- **Make the images** on a computer with Docker, from a clone of this branch: `sh deploy/nas/build-images.sh`. It writes `images.tar.gz` here.
- **Stop:** `sudo docker compose down` in the folder. The data stays.
- Do not use the repository's `deploy.sh` on a NAS. It removes every Docker image that no container is using, including other apps'.
- Password reset emails are off. To turn them on, add `RESEND_API_KEY` and `DEFAULT_FROM_EMAIL` to `.env`.
