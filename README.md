# Weather data feed

Every two hours a scheduled job downloads the municipal forecasts published by AEMET OpenData for all of Spain and republishes them as one small JSON file per municipality, served through GitHub Pages.

- `data/<INE code>.json`: forecast for one municipality (next 48 hours by hour, next days by day, sunrise and sunset).
- `data/index.json`: list of `[INE code, latitude, longitude]`.
- `data/status.json`: time of the last successful run.

Fuente: AEMET. Información elaborada por la Agencia Estatal de Meteorología.

## Running it

```
AEMET_API_KEY=... node fetcher/fetch.mjs --out data
```

Needs Node 20 or newer and a free AEMET OpenData key. In GitHub the key is stored as the Actions secret `AEMET_API_KEY`. `fetcher/coords.json` holds municipality coordinates and is rebuilt with `node fetcher/fetch.mjs --coords`.
