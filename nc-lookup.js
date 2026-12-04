// nc-lookup.js: North Carolina address -> districts, precinct, county, and more.
// Runs in the browser. No API keys, no server, no dependencies.
//
//   import { suggest, lookup } from './nc-lookup.js';
//   const list = await suggest('16 W Jones St Ral');   // [{ text, magicKey }]
//   const info = await lookup(list[0]);               // or lookup('16 W Jones St, Raleigh, NC')
//   info.districts  // { ncHouse: 38, ncSenate: 14, usHouse: 2, congress: '120th' }
//
// Three public services:
//   1. NC OneMap AddressNC geocoder (state address points; CORS-enabled)
//   2. US Census geocoder (districts and other geographies; no CORS, so JSONP)
//   3. NC OneMap voting precincts (NC State Board of Elections data; CORS-enabled)
// See README.md for the details and caveats.

export const ADDRESSNC =
  'https://services.nconemap.gov/secure/rest/services/AddressNC/AddressNC_geocoder/GeocodeServer';
export const PRECINCTS =
  'https://services.nconemap.gov/secure/rest/services/NC1Map_Boundaries/MapServer/0';
export const CENSUS = 'https://geocoding.geo.census.gov/geocoder/geographies';

const CENSUS_OPTS = 'benchmark=Public_AR_Current&vintage=Current_Current&layers=all&format=jsonp';
const ADDR_FIELDS = 'Match_addr,Addr_type,AddNum,StName,City,Subregion,Postal,PostalExt,Score';

// NC OneMap's ArcGIS services fail now and then with HTTP 200 and an {"error": ...}
// body (about 1 in 8 suggest calls in testing). An immediate retry almost always works.
async function getJSON(url, { signal, tries = 3 } = {}) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { signal });
      const d = await r.json();
      if (r.ok && !d.error) return d;
      if (i >= tries) throw new Error('service');
    } catch (e) {
      if (e.name === 'AbortError' || i >= tries) throw e;
    }
    await new Promise((res) => setTimeout(res, 150 * i));
  }
}

// ---- 1. Suggestions as the user types --------------------------------------

/**
 * Address suggestions from NC OneMap. Only suggestions that start with a house
 * number are kept: a bare street name can cross district lines.
 * @returns {Promise<Array<{text: string, magicKey: string}>>}
 */
export async function suggest(text, { max = 5, signal } = {}) {
  const q = (text || '').trim();
  if (q.length < 4 || !/^\d/.test(q)) return [];
  const url = `${ADDRESSNC}/suggest?f=json&maxSuggestions=${max + 3}&text=${encodeURIComponent(q)}`;
  const d = await getJSON(url, { signal });
  const seen = new Set();
  return (d.suggestions || [])
    .filter((s) => !s.isCollection && /^\d/.test(s.text))
    // The same address can come back twice, once ending in its ZIP and once ending in a
    // city name ("..., RALEIGH, NC, Raleigh"). Keep the first; the ZIP version leads.
    .filter((s) => { const k = s.text.replace(/, NC, .*$/, ''); return seen.has(k) ? false : seen.add(k); })
    .slice(0, max)
    .map(({ text, magicKey }) => ({ text, magicKey }));
}

// ---- 2. Address -> one verified point ---------------------------------------

/**
 * Geocode a picked suggestion ({text, magicKey}) or free text against NC OneMap.
 * outSR=4326 matters: the service's native projection is NC State Plane (feet).
 * @returns {Promise<null | {matched, type, number, street, city, county, zip, zip4, score, lon, lat, source}>}
 */
export async function geocode(input, { signal } = {}) {
  const text = typeof input === 'string' ? input : input.text;
  let url = `${ADDRESSNC}/findAddressCandidates?f=json&outSR=4326&maxLocations=1` +
    `&outFields=${ADDR_FIELDS}&SingleLine=${encodeURIComponent(text)}`;
  if (input.magicKey) url += `&magicKey=${encodeURIComponent(input.magicKey)}`;
  const d = await getJSON(url, { signal });
  const c = d.candidates && d.candidates[0];
  if (!c || c.score < 85) return null;
  const a = c.attributes || {};
  return {
    matched: c.address,
    type: a.Addr_type || null,          // PointAddress is a real address point; StreetAddress is interpolated
    number: a.AddNum || null,
    street: a.StName || null,
    city: a.City || null,               // the mailing city, not necessarily city limits (see place)
    county: a.Subregion || null,
    zip: /^\d{5}$/.test(a.Postal || '') ? a.Postal : null,   // street-range matches can put the city here
    zip4: /^\d{4}$/.test(a.PostalExt || '') ? a.PostalExt : null,          // almost always blank: AddressNC doesn't carry ZIP+4
    score: c.score,
    lon: c.location.x,
    lat: c.location.y,
    source: 'NC OneMap AddressNC',
  };
}

// ---- 3. Point -> districts and everything else the Census knows --------------

/** Census geographies for a point. Raw: { 'Counties': [...], '2026 State Legislative Districts - Upper': [...], ... } */
export async function censusAt(lon, lat, { timeout = 12000 } = {}) {
  const d = await jsonp(`${CENSUS}/coordinates?x=${lon}&y=${lat}&${CENSUS_OPTS}`, timeout);
  return (d && d.result && d.result.geographies) || {};
}

/** Fallback geocoder: the Census's own address matcher (street ranges, so less exact). */
export async function censusAddress(text, { timeout = 12000 } = {}) {
  const d = await jsonp(`${CENSUS}/onelineaddress?address=${encodeURIComponent(text)}&${CENSUS_OPTS}`, timeout);
  const m = d && d.result && d.result.addressMatches && d.result.addressMatches[0];
  if (!m) return null;
  const c = m.addressComponents || {};
  return {
    point: {
      matched: m.matchedAddress, type: 'Census address range', number: null, street: null,
      city: c.city || null, county: null, zip: c.zip || null, zip4: null, score: null,
      lon: m.coordinates.x, lat: m.coordinates.y, source: 'US Census geocoder',
    },
    geographies: m.geographies || {},
  };
}

// ---- 4. Point -> voting precinct ---------------------------------------------

/** The NCSBE voting precinct containing a point, from NC OneMap's precinct layer. */
export async function precinctAt(lon, lat, { signal } = {}) {
  const url = `${PRECINCTS}/query?f=json&geometry=${lon},${lat}&geometryType=esriGeometryPoint&inSR=4326` +
    `&spatialRel=esriSpatialRelIntersects&outFields=prec_id,enr_desc,county_nam&returnGeometry=false`;
  const d = await getJSON(url, { signal });
  const f = d.features && d.features[0];
  if (!f) return null;
  const a = f.attributes;
  return { id: a.prec_id, name: (a.enr_desc || '').trim() || a.prec_id, county: a.county_nam };
}

// ---- Everything at once ------------------------------------------------------

/**
 * Full lookup. Pass a suggestion from suggest(), or free text.
 * Throws Error('nomatch') if no geocoder can place the address, Error('notnc') if it's outside NC.
 */
export async function lookup(input) {
  let point = null, geographies = null;
  try { point = await geocode(input); } catch (e) { /* NC OneMap down: fall through to Census */ }
  if (!point) {
    const text = typeof input === 'string' ? input : input.text;
    const c = await censusAddress(text);
    if (!c) throw new Error('nomatch');
    ({ point, geographies } = c);
  }
  const [geo, precinct] = await Promise.all([
    geographies ? Promise.resolve(geographies) : censusAt(point.lon, point.lat),
    precinctAt(point.lon, point.lat).catch(() => null),
  ]);
  return summarize(point, geo, precinct);
}

/** Turn the Census response into named fields. Layer names carry years, so match by pattern. */
export function summarize(point, geo, precinct = null) {
  const first = (re) => {
    const k = Object.keys(geo).find((key) => re.test(key));
    return k && geo[k] && geo[k][0] ? { layer: k, ...geo[k][0] } : null;
  };
  const num = (v) => (v ? parseInt(v.BASENAME, 10) : null);
  const name = (v) => (v ? v.NAME : null);

  const state = first(/^States$/);
  if (state && state.STATE !== '37') throw new Error('notnc');

  const upper = first(/State Legislative Districts - Upper/);
  const lower = first(/State Legislative Districts - Lower/);
  const cd = first(/Congressional Districts/);
  const county = first(/^Counties$/);
  const place = first(/^Incorporated Places$/);
  const tract = first(/^Census Tracts$/);
  const bg = first(/Block Groups$/);
  const block = first(/Census Blocks$/);

  if (point && !point.county && county) point.county = county.BASENAME.toUpperCase();

  return {
    address: point,
    districts: {
      ncHouse: num(lower),
      ncSenate: num(upper),
      usHouse: num(cd),
      congress: cd ? (cd.layer.match(/^(\d+\w\w)/) || [])[1] || null : null,
    },
    precinct,
    local: {
      county: county ? { name: county.NAME, fips: county.GEOID } : null,
      // In city or town limits? The mailing city alone doesn't tell you.
      municipality: place ? { name: place.NAME, geoid: place.GEOID } : null,
      township: name(first(/^County Subdivisions$/)),
      schoolDistrict: name(first(/School Districts/)),
    },
    census: {
      tract: tract ? { name: tract.NAME, geoid: tract.GEOID } : null,
      blockGroup: bg ? bg.GEOID : null,
      block: block ? block.GEOID : null,
      zcta: (first(/ZIP Code Tabulation Areas/) || {}).BASENAME || null,   // the Census's ZIP area, close to but not the same as a ZIP
      metro: name(first(/^Metropolitan Statistical Areas$/)) || name(first(/^Micropolitan Statistical Areas$/)),
      urbanArea: name(first(/^Urban Areas$/)),
      layers: Object.keys(geo),
    },
  };
}

// ---- JSONP (the Census geocoder sends no CORS headers) ------------------------

let jsonpSeq = 0;
export function jsonp(url, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const cb = `__ncLookup${Date.now()}_${jsonpSeq++}`;
    const s = document.createElement('script');
    const timer = setTimeout(() => { done(); reject(new Error('timeout')); }, timeout);
    function done() { clearTimeout(timer); delete window[cb]; s.remove(); }
    window[cb] = (data) => { done(); resolve(data); };
    s.onerror = () => { done(); reject(new Error('network')); };
    s.src = `${url}&callback=${cb}`;
    document.head.appendChild(s);
  });
}
