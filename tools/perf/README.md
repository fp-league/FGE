# Measuring the site

Two scripts, run together:

    node tools/perf/serve.cjs &      # serves the repo the way Pages does
    node tools/perf/measure.cjs      # drives it as a throttled phone

`serve.cjs` exists because `http-server` sends CSS and JS uncompressed.
GitHub Pages gzips them, so without it the numbers count 131k of stylesheet
that no real visitor ever downloads — and any "optimisation" aimed at that
figure is aimed at nothing. It gzips text, leaves images alone.

`measure.cjs` emulates an iPhone 13 on 1.6 Mbps with a 4x CPU slowdown —
a mid-range phone on a bad connection, which is most of the grid — and
stubs the JSONBin feed so the figures are the site's own, not the API's.
It reports first paint, largest paint, and transferred bytes by type.

## Baseline — 24 Dec 2026

Taken before the V4 work, on the commit that added these scripts.

    first paint        336ms
    largest paint     1580ms
    DOM ready          987ms
    total transferred  142k   (image 39k, script 47k, css 30k, doc 10k, feed 17k)

The run before this one measured 212k, with 109k of it images. The whole
difference was the hero car: its `sizes` told the browser the honest layout
figure, 118vw, so a 3x phone pulled the full 1440w file at 69k for an image
painted at 14% opacity behind the headline. It was both the largest paint on
the page and the least visible thing on it. Mobile now claims 240px, which
lands every phone on the 720w file the intro already fetched.

Largest paint moves less than the byte count suggests here, because the loopback
connection is faster than the throttle implies. On a real 1.6 Mbps link 70k is
about a third of a second.
