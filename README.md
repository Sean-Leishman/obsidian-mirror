# obsidian-mirror

Obsidian in any browser, with every plugin working as on desktop. A stock, unmodified Obsidian runs
headless on your server. The browser shows a live copy of its page as real HTML, not a video stream,
and sends your keys and clicks back. Typing shows at once: the browser guesses plain typing and vim
motions locally, and the server corrects any wrong guess.

This is an unofficial community project. It is not made by, endorsed by or affiliated with
Obsidian (Dynalist Inc.). It does not change or ship Obsidian: you run the official app and accept
[its terms](https://obsidian.md/terms).

## Run it in a container

You need podman or docker with compose.

```sh
git clone <this repo> obsidian-mirror && cd obsidian-mirror
cp .env.example .env    # set MIRROR_TOKEN and VAULT_PATH
podman compose up -d    # or: docker compose up -d
```

Open `http://127.0.0.1:8484/?token=<MIRROR_TOKEN>`. The link sets a cookie, so later visits need
no token.

- **First start:** the container downloads the official Obsidian release (about 130 MB) from
  [obsidianmd/obsidian-releases](https://github.com/obsidianmd/obsidian-releases) into its data
  volume. The image itself contains no Obsidian code, and using Obsidian means you accept
  [its terms](https://obsidian.md/terms). Pin the version with `OBSIDIAN_VERSION`.
- **First open of a vault:** Obsidian asks whether you trust the vault's plugins. Answer it in the
  mirror.
- **Fonts:** Obsidian measures text with the server's fonts, so the browser is sent the same files.
  On each start the container reads the fonts your vault's appearance settings, snippets and
  theme ask for. It downloads any missing Nerd Font from
  [ryanoasis/nerd-fonts](https://github.com/ryanoasis/nerd-fonts) into the data volume, once. For
  any other font it logs `font "…" is not installed`: point `FONTS_PATH` at a folder with its files
  (`~/.local/share/fonts`, say).
- **Settings:** Obsidian stores its settings in the vault's `.obsidian` folder, as on desktop. A
  desktop Obsidian on the same vault shares them. To keep them apart, set Settings → Files and links
  → *Override config folder* in the mirror (to `.obsidian-server`, say).

| Setting | Meaning |
|---|---|
| `MIRROR_TOKEN` | Required. The secret in the link. |
| `VAULT_PATH` | Required. Your vault folder. |
| `FONTS_PATH` | Optional. Fonts the container can't download, mounted read-only. |
| `OBSIDIAN_VERSION` | Obsidian release to download (default `1.15.1`). |
| `OBSIDIAN_URL` | Optional. Where to get that release's `.tar.gz` instead of GitHub: an internal mirror, or `file:///…` for a file mounted into the container. |
| `MIRROR_PROXY_SECRET` | Optional. A reverse proxy that sends it in an `X-Mirror-Proxy` header is let in without the token (for single sign-on). |

### Reaching it from other machines

Compose publishes the mirror on `127.0.0.1` only. The link carries the token in clear text, so put a
reverse proxy with TLS in front (Traefik, Caddy, nginx), or reach the machine over a VPN such as
Tailscale. Over HTTPS, browsers also accept Brotli, which shrinks the stream about ninefold.

### Notes

- **Rootless podman:** `userns_mode: keep-id` runs Obsidian as you, so files it writes stay yours.
  Remove that line for docker.
- **SELinux (Fedora):** `label=disable` lets the container read your folders without relabelling
  them.
- **Updating Obsidian:** change `OBSIDIAN_VERSION` and run `podman compose up -d`. Each version is
  downloaded once.
- **No internet access:** build the image where you have it, then carry it over with
  `podman save localhost/obsidian-mirror | gzip > om.tar.gz` and `podman load < om.tar.gz`.
  Download the official `obsidian-<version>.tar.gz` (`-arm64` on ARM) from
  [obsidianmd/obsidian-releases](https://github.com/obsidianmd/obsidian-releases/releases), mount it
  (`- ./obsidian-1.15.1.tar.gz:/obsidian.tar.gz:ro` under `volumes:`) and set
  `OBSIDIAN_URL=file:///obsidian.tar.gz`. Fonts that can't be downloaded go in `FONTS_PATH`.
- **Logs:** `podman compose logs`. Lines about an X display or GL come from Chromium having no
  screen, and they are harmless.

## Run it without a container

You need Node 22 and an unpacked Obsidian for Linux.

```sh
OBSIDIAN_BIN=/path/to/obsidian ./launch-obsidian.sh /path/to/vault &
MIRROR_TOKEN=... node relay.mjs
```

One Obsidian has one size and one set of open notes, so a phone and a laptop on it get in each other's
way. `front.mjs` gives each device its own, on the same vault and at the same address:

```sh
OBSIDIAN_BIN=/path/to/obsidian VAULT=/path/to/vault MIRROR_TOKEN=... node front.mjs
```

- A device is a browser, remembered by a cookie. Its tabs share one Obsidian. Phones get Obsidian's own
  phone layout.
- Each running Obsidian takes about 500 MB. At most `MAX_DEVICES` (3) run at once, and one stops when its
  device has been gone for `IDLE_MINUTES` (30).
- `PHONE_CONFIG` names a settings folder in the vault for phones, such as `.obsidian-phone` (copy
  `.obsidian` there first, or phones start with default settings). Unset, they share the desktops'.
- An edit reaches the other devices when Obsidian saves it, after about 2 seconds. Typing in the same note
  on two devices at the same moment can lose text.

`systemd/` has a user unit for it.

## License

MIT, see `LICENSE`. `test/vim-gate-cases.tsv` is copied from tether, also under MIT.
