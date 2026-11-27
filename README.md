# YTS Stremio addon

Small, dependency-free Stremio addon: a searchable YTS movie catalog (sort, genre,
language, year; partial-title search from an in-memory index) and YTS torrent streams.

- Run: `docker compose up -d --build yts-addon` (from `../self-hosted`), listens on :7000.
- Add `http://<LAN-IP>:7000/manifest.json` in Webtor → Profile → Catalog sources
  (Webtor refuses `localhost`; private addresses need `STREMIO_ADDON_ALLOW_PRIVATE_NETWORK=true`).
- API base is `YTS_API` (default `https://movies-api.accel.li/api/v2`).
