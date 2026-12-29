# Running it on a home NAS

A private copy for use on your own network. Written for a QNAP TS-251 (Intel, 64-bit) with Container Station 3, but any amd64 machine with Docker Compose will do.

It serves HTTPS because the editor needs it: browsers withhold the functions it uses to add parts, save and log in from plain `http://` pages. There are two ways to get the certificate:

- **One the NAS already has**, for example from an `acme.sh` container using a DuckDNS name that points to the NAS's home address. Every device already trusts it.
- **One the NAS makes itself.** This needs no domain, but each device has to trust it once.

Pages, print QR codes and share links use the NAS's address, the public site's analytics are left out, and the assistant connection (Agent button) is on.

## Set up

1. On the NAS, install **Container Station** from App Center, and turn on SSH under Control Panel > Network & File Services > Telnet / SSH.
2. Copy this folder to the NAS, for example to the `Container` shared folder as `stripboard-nas`. If you have the `images` folder with the ready-made images, keep it inside: the NAS then has nothing to build. Building needs the whole repository and more memory than a small NAS has.
3. Log in over SSH with an administrator account and go to the folder:

   ```
   cd /share/Container/stripboard-nas
   ```

   **With a certificate the NAS already has**, give the name it was issued for, and the acme.sh container that has the certificate folder as `/certs`:

   ```
   sudo sh setup.sh <your-name>.duckdns.org --certs-from acme.sh
   ```

   Instead of a container you can give the folder that holds `fullchain.pem` and `privkey.pem`. It is mounted read-only and nothing in it is changed or copied. The folder is checked every hour and a renewed certificate is loaded without a restart.

   **With a certificate the NAS makes itself**, give the NAS's own name, then trust the certificate as described below:

   ```
   sudo sh setup.sh <nas-name>.local
   ```

   If your computers cannot find `<nas-name>.local`, use the NAS's IP address instead, and reserve that address in your router so it does not change.
4. Open the address it prints, on port 16443 (`--port` changes it), and register an account. Accounts are separate from stripboard-editor.com. To bring a project over, export it there as a project file and import it here.

Do not forward port 16443 on the router: anyone who can reach the site can register.

## Set up without SSH

Container Station's own screens can do it when the NAS already has a certificate:

1. **Images > Import:** import the three files in `images/`, one at a time.
2. **Containers:** open the container that keeps the certificate (such as `acme.sh`), click Inspect, and find the NAS folder mapped to `/certs`. That page can also show secrets such as a DNS token, so copy only the path.
3. In `container-station.yml`, replace `<address>` in three places with the name the certificate is for, and `/share/PATH_FROM_INSPECT` with that folder.
4. In File Station, create the folder `Container/stripboard-nas/data`.
5. **Applications > Create:** name it `stripboard-nas`, paste the file in, click Validate, then Create.

If creating it fails with only "exit status 1", Container Station has still saved the file. Starting it over SSH shows the real error, or simply works:

```
sudo docker compose -p stripboard-nas -f /share/Container/container-station-data/application/stripboard-nas/docker-compose.yml up -d
```

Use this or `setup.sh`, not both: they use the same port. The data is in `Container/stripboard-nas/data`. To update, import the new images and use Recreate on the application.

## Switching from the NAS's own certificate

Put the new files in the same folder and run `setup.sh` with the new name and `--certs-from`, as above. Projects and accounts are kept; you log in again because the address is new. Then:

- Remove "Caddy Local Authority" from the computers that trusted it. It is no longer used.
- Update `STRIPBOARD_MCP_ORIGINS` if you set it.
- Print sheets made earlier have QR codes with the old address.

## Trusting the NAS's own certificate

Only for the second way. Copy `stripboard-root.crt` from the folder to each device:

- **Mac:** open it to add it to Keychain Access, find "Caddy Local Authority", open it, and under Trust choose "Always Trust". Restart the browser.
- **Firefox:** Settings > Privacy & Security > View Certificates > Authorities > Import.
- **iPhone or iPad:** send it to the device and install the profile, then turn it on under Settings > General > About > Certificate Trust Settings.

## Assistant connection

The relay (`src/mcp`) runs on your computer, not on the NAS. Tell it to accept the NAS's address:

```
claude mcp add stripboard -e STRIPBOARD_MCP_ORIGINS=https://<address>:16443 -- node /path/to/stripboard-editor/src/mcp/dist/mcp/src/index.js
```

Use Chrome or Firefox. Safari does not let an HTTPS page reach the relay.

## Looking after it

- **Back up** the whole folder. `data/` holds the projects and accounts, `.env` the secret key, and `caddy-data/` the certificate authority. Keep `.env` and `caddy-data/` private.
- **Update:** replace the `images` folder and run `sudo sh setup.sh` again. Your data and address are kept.
- **Make the images** on a computer with Docker, from a clone of this branch: `sh deploy/nas/build-images.sh`. It writes them to `images/` here, in the older Docker archive layout, because Container Station refuses the one newer Docker versions save.
- **Stop:** `sudo docker compose down` in the folder. The data stays.
- Do not use the repository's `deploy.sh` on a NAS. It removes every Docker image that no container is using, including other apps'.
- Password reset emails are off. To turn them on, add `RESEND_API_KEY` and `DEFAULT_FROM_EMAIL` to `.env`.
