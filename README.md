# NC Address Lookup

Start typing a North Carolina address and it suggests real addresses as you go, down to the house number, including rural addresses that most geocoders miss. Pick one and you get back:

- **Districts:** NC House, NC Senate, and US House
- **Your voting precinct**
- **The verified address:** standardized, with a ZIP code and coordinates
- **Local details:** county, whether it's inside city or town limits, township, and school district
- **Census geography:** tract, block, ZIP area, and metro area

It runs entirely in the browser on three free public services. You don't need an API key, a server, or a build step.

**Demo:** https://bowline.me/nc-address-lookup/

```js
import { suggest, lookup } from './nc-lookup.js';

const options = await suggest('16 W Jones St Ral');  // as the user types
const info = await lookup(options[0]);               // or lookup('16 W Jones St, Raleigh, NC 27601')

info.districts  // { ncHouse: 38, ncSenate: 14, usHouse: 2, congress: '120th' }
info.precinct   // { id: '01-14', name: '01-14', county: 'WAKE' }
info.address    // { matched: '16 WEST JONES STREET, RALEIGH, NC, 27601', zip: '27601', lon, lat, ... }
info.local      // { county, municipality, township, schoolDistrict }
info.census     // { tract, blockGroup, block, zcta, metro, urbanArea }
```

`nc-lookup.js` is one file with no dependencies, about 200 lines. Copy it into your project, or import it straight from this repo over jsDelivr, pinned to v1:

```js
import { suggest, lookup } from 'https://cdn.jsdelivr.net/gh/bowline/nc-address-lookup@1/nc-lookup.js';
```

## How it works

```
 typing ──► NC OneMap suggest ──► pick one ──► NC OneMap findAddressCandidates ──► lon/lat
                                                                                  │
            ┌─────────────────────────────────────────────────────────────────────┤
            ▼                                                                     ▼
  US Census geographies/coordinates (JSONP)                          NC OneMap voting precincts
  districts, county, city limits, school                             (NC State Board of Elections)
  district, tract, block, ...
```

### 1. Suggestions: NC OneMap AddressNC

```
GET https://services.nconemap.gov/secure/rest/services/AddressNC/AddressNC_geocoder/GeocodeServer/suggest
    ?f=json&maxSuggestions=8&text=16 W Jones St Ral
```

AddressNC is the state's geocoder. It's built on NC's address points, which come from county 911 addressing, so it knows rural house numbers that commercial and open geocoders often miss. It's a standard Esri ArcGIS GeocodeServer and sends CORS headers, so a plain `fetch` works.

- **Only house-number suggestions are kept.** A bare street can cross district lines, so `suggest()` waits for a leading digit and drops results that don't start with one.
- **Duplicates.** The same address can come back twice, once ending in its ZIP (`..., RALEIGH, NC, 27601`) and once ending in a city (`..., RALEIGH, NC, Raleigh`). The first one wins.
- **Debounce** keystrokes (the demo uses 180 ms), and throw away responses that arrive after a newer request. The demo does both with `AbortController` and a sequence number.

### 2. Address to a point: findAddressCandidates

```
GET .../GeocodeServer/findAddressCandidates
    ?f=json&outSR=4326&maxLocations=1
    &outFields=Match_addr,Addr_type,AddNum,StName,City,Subregion,Postal,PostalExt,Score
    &SingleLine=16 WEST JONES STREET, RALEIGH, NC, 27601
    &magicKey={from the suggestion}
```

- **`outSR=4326` is required.** The service's native projection is NC State Plane, in feet. Without it you get `x: 2107082`, which the Census can't use.
- **`x` is longitude and `y` is latitude.**
- **Pass the `magicKey`** from the picked suggestion to get that exact match. Free text with no key also works.
- **`Addr_type`:** `PointAddress` is a real address point. `StreetAddress` was placed along a street segment. It's usually fine, but it's less exact near a district line.
- **`Subregion`** is the county. **`City`** is the mailing city, which isn't the same as city limits (see step 3).
- **Don't send an empty `outFields=`.** The service errors on it. Leave the parameter out, or name fields.

### 3. Point to districts: US Census geocoder

```
GET https://geocoding.geo.census.gov/geocoder/geographies/coordinates
    ?x=-78.6389625&y=35.783244
    &benchmark=Public_AR_Current&vintage=Current_Current
    &layers=all&format=jsonp&callback=cb
```

**There's no CORS.** The Census geocoder sends no `Access-Control-Allow-Origin` header, so `fetch` from a browser is blocked. It does support JSONP (`format=jsonp&callback=...`). `jsonp()` in `nc-lookup.js` injects a script tag, resolves when the callback fires, times out after 12 seconds, and cleans up either way. If your site's Content Security Policy rules out JSONP, proxy this one call through a small server or edge function. Nothing else needs a server.

`layers=all` returns about 20 layers, roughly 10 KB:

| Layer key | Example | Used for |
| --- | --- | --- |
| `2026 State Legislative Districts - Lower` | `BASENAME: "38"` | NC House |
| `2026 State Legislative Districts - Upper` | `BASENAME: "14"` | NC Senate |
| `120th Congressional Districts` | `BASENAME: "2"` | US House |
| `Counties` | `Wake County`, `GEOID 37183` | County and FIPS code |
| `Incorporated Places` | `Raleigh city` | Inside city or town limits (missing means unincorporated) |
| `County Subdivisions` | `Raleigh township` | Township |
| `Unified School Districts` | `Wake County Schools` | School district |
| `Census Tracts`, `Census Block Groups`, `2020 Census Blocks` | `37183050100` | Census geography |
| `2020 Census ZIP Code Tabulation Areas` | `27601` | ZIP area (fallback when there's no ZIP) |
| `Metropolitan Statistical Areas`, `Urban Areas` | `Raleigh-Cary, NC Metro Area` | |
| `States` | `STATE: "37"` | Rejecting addresses outside NC |

- **The layer keys carry a year or a Congress number**, and those change. Match keys with a pattern (`/State Legislative Districts - Upper/`), never the literal string. `summarize()` does this.
- **Use `BASENAME`** for district numbers. `SLDU`, `SLDL`, and `CD120` are zero-padded strings.

### 4. Point to precinct: NC OneMap voting precincts

```
GET https://services.nconemap.gov/secure/rest/services/NC1Map_Boundaries/MapServer/0/query
    ?f=json&geometry=-78.6389625,35.783244&geometryType=esriGeometryPoint&inSR=4326
    &spatialRel=esriSpatialRelIntersects&outFields=prec_id,enr_desc,county_nam&returnGeometry=false
```

This is the NC State Board of Elections precinct map (about 2,600 precincts), hosted by NC OneMap with CORS. The layer was last updated in September 2026. It gives you the precinct, not the polling place. For polling places, send people to the [State Board of Elections voter search](https://vt.ncsbe.gov/RegLkup/).

### Fallback

If NC OneMap can't place the address, or is down, `lookup()` tries the Census's own address matcher (`/geographies/onelineaddress`), which returns coordinates and the same geography layers in one call. It's stricter: it wants a full street address with a city or ZIP, and it misses some new construction. That's why it's the fallback.

## Things to know

- **No ZIP+4.** AddressNC has a `PostalExt` field, but it's blank, and the Census doesn't return one. The only free ZIP+4 source is the USPS Addresses API, which needs registered credentials and a server, so it's out of scope here. When AddressNC gives no ZIP (some street-range matches put the city in that field), the demo shows the Census ZIP area instead, labeled as such.
- **NC OneMap fails now and then.** In testing, about 1 in 8 `suggest` calls came back with an `{"error": {"code": 500}}` body. An immediate retry almost always works, so every NC OneMap call goes through `getJSON()`, which retries up to three times.
- **After redistricting, check the vintage.** `vintage=Current_Current` uses the Census's current district layers. As of December 2026 those match the maps used in the 2026 election: the 2023 state legislative maps and the congressional map used for the 120th Congress. After NC redraws a map, the Census layers can lag behind. Test a few known addresses against [ncleg.gov Find Your Legislators](https://www.ncleg.gov/FindYourLegislators) before trusting new results.
- **Near a district line, the point matters.** A `StreetAddress` match, or the Census fallback, can land on the wrong side of a line that runs down a street. Point matches are much safer.
- **Privacy.** Nothing is stored. NC OneMap sees what's typed (debounced) and the picked address. The Census and the precinct service see coordinates, or the typed text on the fallback path.

## Content Security Policy

If the host site sends a CSP, it needs:

| Directive | Origin | Why |
| --- | --- | --- |
| `connect-src` | `https://services.nconemap.gov` | Suggestions, geocoding, and precincts (`fetch`) |
| `script-src` | `https://geocoding.geo.census.gov` | JSONP. Or proxy that call and drop this. |

## Terms and credit

- **NC OneMap** offers its data and services "at no charge" under a "free and unrestricted use policy," with no written agreement required. There's no warranty, and no stated rate limit or uptime. If you're putting this on a high-traffic site, a courtesy note to NC's Center for Geographic Information and Analysis (CGIA) is a good idea. Their suggested citation: *NC OneMap, NC Department of Information Technology, Government Data Analytics Center, Center for Geographic Information and Analysis. www.nconemap.gov.*
- **Precincts:** NC State Board of Elections, via NC OneMap.
- **US Census Bureau geocoder:** public, no key. Only the batch endpoints have limits, and this code doesn't use them.

## Try it by hand

```bash
SVC=https://services.nconemap.gov/secure/rest/services/AddressNC/AddressNC_geocoder/GeocodeServer

curl -s "$SVC/suggest?f=json&maxSuggestions=5&text=16%20W%20Jones%20St%20Ral"

curl -s "$SVC/findAddressCandidates?f=json&outSR=4326&maxLocations=1&SingleLine=16%20W%20Jones%20St%2C%20Raleigh%2C%20NC"

curl -s "https://geocoding.geo.census.gov/geocoder/geographies/coordinates?x=-78.6389625&y=35.783244&benchmark=Public_AR_Current&vintage=Current_Current&layers=all&format=json"

curl -s "https://services.nconemap.gov/secure/rest/services/NC1Map_Boundaries/MapServer/0/query?f=json&geometry=-78.6389625,35.783244&geometryType=esriGeometryPoint&inSR=4326&outFields=prec_id,county_nam&returnGeometry=false"
```

`format=json` works from curl. Only browsers need JSONP.

## Run the demo locally

`index.html` here is the same demo, loading the local `nc-lookup.js`. ES modules need a server, not `file://`:

```bash
python3 -m http.server 8000 --bind 127.0.0.1
# open http://127.0.0.1:8000
```

## License

MIT. See [LICENSE](LICENSE).
